/**
 * El canje de extremo a extremo contra testnet (workflow `testnet-e2e`): el
 * despliegue de referencia, con el firmante REAL de la demo, emite una
 * credencial de residente a cambio de un código de invitación.
 *
 * Dos pasos, con `docker compose up -d` en medio:
 *
 *   prepare   crea una llave de operador para esta pasada y escribe el `.env`
 *             de Compose con RELAYER_ADMIN_SECRET, que llega por el entorno.
 *   run       el operador emite un código; se canjea para una cuenta nueva; se
 *             lee la transacción de la red, sin pasar por el relayer, y se
 *             comprueba que es `Governance.mint_resident` para esa cuenta y ese
 *             territorio; el mismo código con otra dirección da 409. Deja la
 *             evidencia en `e1-redeem.json`.
 *
 * Cada pasada emite UNA credencial de verdad en el territorio de la demo, y su
 * comisión la paga la cuenta de la demo. La cuenta que la recibe es un par de
 * claves nuevo del que solo se usa la parte pública. Los cupos de la demo no se
 * tocan: los de esta pasada se cuentan en su propia base.
 *
 * RELAYER_ADMIN_SECRET no se imprime ni se guarda en la evidencia: va de la
 * variable de entorno al `.env`, que solo lee su dueño.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Address, Keypair, StrKey, TransactionBuilder, rpc as sdkRpc, type xdr } from "@stellar/stellar-sdk";
import {
  CheckFailed,
  Checklist,
  type OperatorAccess,
  at,
  createOperatorKey,
  dockerOk,
  http,
  type HttpReply,
  imageDigest,
  isRecord,
  issueInvites,
  listBatch,
  packageVersion,
  relayerEnvFile,
  sleep,
  waitFor,
  writeNewFile,
} from "./common.js";

/** Barrio «Centro Histórico» de la demo en testnet. */
export const E2E_TERRITORY = "ce47120000000000000000000000000000000000000000000000000000000001";
export const E2E_OPERATOR_KEY_ID = "op-e2e";
export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

export interface E2eSettings {
  /** Carpeta de trabajo, fuera del repositorio (E2E_DIR). */
  dir: string;
  /** El `.env` de Compose (E2E_ENV_FILE; por defecto, `.env` aquí). */
  envFile: string;
  url: string;
  image: string;
  rpcUrl: string;
  territoryId: string;
  /** Dónde queda la evidencia (E2E_OUT; por defecto, e1-redeem.json en la carpeta de trabajo). */
  out: string;
  useDocker: boolean;
  commit: string | undefined;
  ref: string | undefined;
  runUrl: string | undefined;
}

export function e2eSettings(env: NodeJS.ProcessEnv, cwd: string = process.cwd()): E2eSettings {
  const dir = env.E2E_DIR;
  if (dir === undefined || dir === "") throw new Error("Falta E2E_DIR: la carpeta de trabajo del canje, fuera del repositorio.");
  const image = env.RELAYER_IMAGE;
  if (image === undefined || image === "") throw new Error("Falta RELAYER_IMAGE: la imagen que se va a probar.");
  const territoryId = env.E2E_TERRITORY || E2E_TERRITORY;
  if (!/^[0-9a-f]{64}$/.test(territoryId)) throw new Error("E2E_TERRITORY debe ser el id del territorio: 64 caracteres hex en minúsculas.");
  const server = env.GITHUB_SERVER_URL;
  const repository = env.GITHUB_REPOSITORY;
  return {
    dir: resolve(dir),
    envFile: resolve(cwd, env.E2E_ENV_FILE || ".env"),
    url: (env.E2E_URL || "http://127.0.0.1:8080").replace(/\/$/, ""),
    image,
    rpcUrl: env.RPC_URL || "https://soroban-testnet.stellar.org",
    territoryId,
    out: resolve(env.E2E_OUT || join(dir, "e1-redeem.json")),
    useDocker: env.E2E_DOCKER !== "0",
    commit: env.GITHUB_SHA || undefined,
    ref: env.GITHUB_REF_NAME || undefined,
    runUrl: server && repository && env.GITHUB_RUN_ID ? `${server}/${repository}/actions/runs/${env.GITHUB_RUN_ID}` : undefined,
  };
}

interface E2eState {
  admin: string;
  signer: string;
  operator: { keyId: string; publicKey: string; secretFile: string };
  audience: string;
  preparedAt: string;
}

const statePath = (settings: E2eSettings): string => join(settings.dir, "state.json");

/* ── prepare ───────────────────────────────────────────────────────────────── */

export async function prepare(settings: E2eSettings, env: NodeJS.ProcessEnv, checks: Checklist): Promise<void> {
  const secret = (env.RELAYER_ADMIN_SECRET ?? "").trim();
  if (secret === "") {
    throw new CheckFailed(
      "RELAYER_ADMIN_SECRET",
      "no llegó. En GitHub es un secreto del entorno `testnet`: tiene que existir ahí, y quien llama a este workflow tiene que pasarlo.",
    );
  }
  /* Ningún mensaje repite lo que llegó. */
  if (!StrKey.isValidEd25519SecretSeed(secret)) {
    throw new CheckFailed("RELAYER_ADMIN_SECRET", "no es una clave secreta de Stellar (S…, 56 caracteres).");
  }
  const signer = Keypair.fromSecret(secret).publicKey();
  const deployments = JSON.parse(readFileSync(new URL("../../config/deployments.testnet.json", import.meta.url), "utf8")) as { admin: string };
  checks.expect("firmante", true, `${signer}, para la cuenta ${deployments.admin}`);

  mkdirSync(settings.dir, { recursive: true });
  const secretFile = join(settings.dir, "operator.key");
  const operator = await createOperatorKey(secretFile, E2E_OPERATOR_KEY_ID);
  checks.expect("llave de operador", true, `${E2E_OPERATOR_KEY_ID} (${operator.publicKey}), creada en esta pasada`);

  writeNewFile(
    settings.envFile,
    relayerEnvFile({
      NETWORK: "testnet",
      RELAYER_ADMIN_SECRET: secret,
      OPERATOR_KEYS: `[${operator.entry}]`,
      RELAYER_IMAGE: settings.image,
    }),
    0o600,
  );
  checks.expect("archivo .env de Compose", true, `${settings.envFile}: NETWORK, RELAYER_ADMIN_SECRET, OPERATOR_KEYS y RELAYER_IMAGE`);

  const state: E2eState = {
    admin: deployments.admin,
    signer,
    operator: { keyId: E2E_OPERATOR_KEY_ID, publicKey: operator.publicKey, secretFile },
    audience: `testnet:${deployments.admin}`,
    preparedAt: new Date().toISOString(),
  };
  writeFileSync(statePath(settings), `${JSON.stringify(state, null, 2)}\n`);
}

/* ── la transacción, leída de la red ───────────────────────────────────────── */

export interface ChainTransaction {
  /** SUCCESS o FAILED, como lo dice el RPC. */
  status: string;
  ledger: number;
  /** La cuenta origen. */
  source: string;
  /** La llamada al contrato de su primera operación, si lo es. */
  call: { contractId: string; functionName: string; resident: string | null; territoryId: string | null } | null;
}

/** La cuenta origen y la llamada que lleva un sobre: `mint_resident(admin, residente, territorio)`. */
export function describeEnvelope(envelope: xdr.TransactionEnvelope | string, passphrase: string): Pick<ChainTransaction, "source" | "call"> {
  const parsed = TransactionBuilder.fromXdr(envelope, passphrase);
  const tx = "innerTransaction" in parsed ? parsed.innerTransaction : parsed;
  const op = tx.operations[0];
  if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") return { source: tx.source, call: null };
  const call = op.func.invokeContract;
  const [, resident, territory] = call.args;
  return {
    source: tx.source,
    call: {
      contractId: Address.fromScAddress(call.contractAddress).toString(),
      functionName: call.functionName.toString(),
      resident: resident?.type === "scvAddress" ? Address.fromScVal(resident).toString() : null,
      territoryId: territory?.type === "scvBytes" ? Buffer.from(territory.bytes.toBytes()).toString("hex") : null,
    },
  };
}

export type TransactionReader = (hash: string) => Promise<ChainTransaction | undefined>;

/** Lee una transacción del RPC de Stellar. `undefined` mientras el RPC no la conozca. */
export function rpcTransactionReader(rpcUrl: string, passphrase: string = TESTNET_PASSPHRASE): TransactionReader {
  const server = new sdkRpc.Server(rpcUrl, { timeout: 15_000 });
  return async (hash) => {
    const got = await server.getTransaction(hash);
    if (got.status === sdkRpc.Api.GetTransactionStatus.NOT_FOUND) return undefined;
    return { status: got.status, ledger: got.ledger, ...describeEnvelope(got.envelopeXdr, passphrase) };
  };
}

/* ── run ───────────────────────────────────────────────────────────────────── */

export interface RedeemDeps {
  readTransaction: TransactionReader;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** La cuenta nueva que recibe la credencial. Por defecto, un par de claves recién creado. */
  newAddress?: () => string;
}

const expertTx = (hash: string): string => `https://stellar.expert/explorer/testnet/tx/${hash}`;
const errorCode = (reply: HttpReply): string => String(at(reply.body, "error.code") ?? "(sin código)");

/** El digest de la imagen del contenedor que está corriendo. Sin Docker, solo el que traiga la referencia. */
function runningImage(settings: E2eSettings): { digest: string | null; fromRegistry: boolean } {
  if (!settings.useDocker) return imageDigest(settings.image, {});
  const container = dockerOk(["compose", "ps", "-q", "relayer"]).trim();
  const imageId = dockerOk(["inspect", "--format", "{{.Image}}", container]).trim();
  const inspected = (JSON.parse(dockerOk(["image", "inspect", imageId])) as unknown[])[0];
  return imageDigest(settings.image, isRecord(inspected) ? inspected : {});
}

/**
 * `values` se va llenando según se sabe cada cosa: si la pasada falla a medias,
 * la evidencia dice igualmente qué transacción hubo.
 */
export async function run(settings: E2eSettings, checks: Checklist, deps: RedeemDeps, values: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const state = JSON.parse(readFileSync(statePath(settings), "utf8")) as E2eState;
  const fetchImpl = deps.fetch ?? fetch;
  const pause = deps.sleep ?? sleep;
  const access: OperatorAccess = { url: settings.url, keyId: state.operator.keyId, audience: state.audience, secretFile: state.operator.secretFile };
  const post = (path: string, body: unknown, timeoutMs: number): Promise<HttpReply> => http("POST", `${settings.url}${path}`, { body, timeoutMs, fetch: fetchImpl });

  const health = await waitFor(
    "GET /v1/health con ok: true",
    async () => {
      const reply = await http("GET", `${settings.url}/v1/health`, { timeoutMs: 12_000, fetch: fetchImpl });
      return reply.status === 200 && isRecord(reply.body) && reply.body.ok === true ? reply.body : undefined;
    },
    { timeoutMs: 240_000, everyMs: 5_000, sleep: pause },
  );
  checks.expect("/v1/health: cuenta", health.admin === state.admin, `admin: ${String(health.admin)}`);
  checks.expect(
    "/v1/health: firmante autorizado",
    health.signer === state.signer && health.signerAuthorized === true,
    `signer: ${String(health.signer)}, signerAuthorized: ${String(health.signerAuthorized)}`,
  );
  checks.expect("/v1/health: versión", health.version === packageVersion(), `version: ${String(health.version)} (package.json: ${packageVersion()})`);
  checks.expect(
    "/v1/health: invitaciones",
    at(health, "invites.enabled") === true && at(health, "invites.audience") === state.audience,
    `invites.enabled: ${String(at(health, "invites.enabled"))}, invites.audience: ${String(at(health, "invites.audience"))}`,
  );
  const governance = at(health, "contracts.governance");
  checks.expect("/v1/health: contrato de gobernanza", typeof governance === "string" && StrKey.isValidContract(governance), `contracts.governance: ${String(governance)}`);
  Object.assign(values, {
    contract: governance,
    function: "mint_resident",
    territoryId: settings.territoryId,
    admin: state.admin,
    signer: state.signer,
    version: health.version,
    image: settings.image,
  });

  const batch = await issueInvites(access, settings.territoryId, 1, fetchImpl);
  const code = batch.codes[0] as string;
  checks.expect("operador: emite un código", true, `lote ${batch.batchId}, un código para el territorio ${settings.territoryId}`);

  const resident = (deps.newAddress ?? (() => Keypair.random().publicKey()))();

  /* El par (código, dirección) es su propia llave de idempotencia: si la
   * respuesta se pierde o el relayer contesta 5xx, se repite lo mismo y no se
   * emite dos veces. */
  let redeemed: HttpReply | undefined;
  let lastFailure = "";
  for (let attempt = 1; attempt <= 4 && redeemed === undefined; attempt += 1) {
    try {
      const reply = await post("/v1/invites/redeem", { code, address: resident }, 150_000);
      if (reply.status < 500) redeemed = reply;
      else lastFailure = `HTTP ${reply.status} ${errorCode(reply)}`;
    } catch (e) {
      lastFailure = e instanceof Error ? e.message : String(e);
    }
    if (redeemed === undefined) await pause(10_000);
  }
  if (redeemed === undefined) throw new CheckFailed("canje", `el relayer no dio una respuesta definitiva en 4 intentos (lo último: ${lastFailure})`);
  const txHash = at(redeemed.body, "txHash");
  const ledger = at(redeemed.body, "ledger");
  checks.expect(
    "canje: 200 con su transacción",
    redeemed.status === 200 && typeof txHash === "string" && /^[0-9a-f]{64}$/.test(txHash) && typeof ledger === "number" && at(redeemed.body, "territoryId") === settings.territoryId,
    redeemed.status === 200 ? `txHash ${String(txHash)}, ledger ${String(ledger)}` : `HTTP ${redeemed.status} ${errorCode(redeemed)}`,
  );
  const hash = txHash as string;
  Object.assign(values, { txHash: hash, ledger, expert: expertTx(hash), resident });

  const tx = await waitFor("la red conoce la transacción", () => deps.readTransaction(hash), { timeoutMs: 90_000, everyMs: 5_000, sleep: pause });
  checks.expect("transacción: aplicada", tx.status === "SUCCESS" && tx.ledger === ledger, `${tx.status} en el ledger ${tx.ledger}`);
  checks.expect("transacción: la firma la cuenta de la demo", tx.source === state.admin, `cuenta origen ${tx.source}`);
  checks.expect(
    "transacción: es Governance.mint_resident para esa cuenta y ese territorio",
    tx.call !== null &&
      tx.call.contractId === governance &&
      tx.call.functionName === "mint_resident" &&
      tx.call.resident === resident &&
      tx.call.territoryId === settings.territoryId,
    tx.call === null ? "su primera operación no es una llamada a un contrato" : `${tx.call.contractId}.${tx.call.functionName}(…, ${String(tx.call.resident)}, ${String(tx.call.territoryId)})`,
  );

  const again = await post("/v1/invites/redeem", { code, address: resident }, 60_000);
  checks.expect(
    "el mismo código y la misma dirección: el mismo resultado, sin otra transacción",
    again.status === 200 && at(again.body, "txHash") === hash && at(again.body, "ledger") === ledger,
    again.status === 200 ? `txHash ${String(at(again.body, "txHash"))}` : `HTTP ${again.status} ${errorCode(again)}`,
  );

  const other = (deps.newAddress ?? (() => Keypair.random().publicKey()))();
  const second = await post("/v1/invites/redeem", { code, address: other }, 60_000);
  checks.expect(
    "segundo canje del mismo código, para otra dirección: 409",
    second.status === 409 && errorCode(second) === "INVITE_ALREADY_REDEEMED",
    `HTTP ${second.status} ${errorCode(second)}`,
  );

  const listed = await listBatch(access, batch.batchId, fetchImpl);
  const invite = listed[0];
  checks.expect(
    "operador: la invitación consta como canjeada, con esa transacción",
    listed.length === 1 && invite?.status === "redeemed" && invite.txHash === hash && invite.residentAddress === resident,
    `estado ${String(invite?.status)}, txHash ${String(invite?.txHash)}`,
  );

  const image = runningImage(settings);
  if (!image.fromRegistry) checks.warn("la imagen se construyó en esta pasada: el digest es su id local, no el de un registro");
  return Object.assign(values, { digest: image.digest, digestFromRegistry: image.fromRegistry });
}

/** Escribe `e1-redeem.json`. También cuando la pasada falla: dice hasta dónde llegó. */
export function writeEvidence(settings: E2eSettings, checks: Checklist, values: Record<string, unknown>): void {
  const evidence = {
    what: "Canje de un código de invitación en testnet: una credencial de residente emitida por el despliegue de referencia de raiz-relayer",
    ok: checks.results.length > 0 && checks.results.every((r) => r.ok),
    ranAt: new Date().toISOString(),
    network: "testnet",
    ...values,
    commit: settings.commit ?? null,
    ref: settings.ref ?? null,
    run: settings.runUrl ?? null,
    checks: checks.results,
    warnings: checks.warnings,
  };
  writeFileSync(settings.out, `${JSON.stringify(evidence, null, 2)}\n`);
}

/** Corre un paso. Devuelve el código de salida. */
export async function runStep(step: "prepare" | "run", settings: E2eSettings, env: NodeJS.ProcessEnv): Promise<number> {
  const checks = new Checklist();
  const values: Record<string, unknown> = {};
  let code = 0;
  try {
    console.log(`testnet-e2e ${step}`);
    if (step === "prepare") await prepare(settings, env, checks);
    else await run(settings, checks, { readTransaction: rpcTransactionReader(settings.rpcUrl) }, values);
    console.log(`testnet-e2e ${step}: ${checks.results.length} comprobaciones, todas bien`);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!checks.results.some((r) => !r.ok)) checks.results.push({ name: step, ok: false, detail: message });
    console.error(`testnet-e2e ${step}: FALLO. ${message}`);
    code = 1;
  }
  if (step === "run") {
    writeEvidence(settings, checks, values);
    console.log(`evidencia escrita en ${settings.out}`);
  }
  return code;
}
