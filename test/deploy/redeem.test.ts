/**
 * El canje de extremo a extremo (scripts/deploy/redeem.ts), que en GitHub solo
 * corre con el firmante real y en un entorno protegido. Aquí corre el mismo
 * código contra la app y el servicio REALES sobre una red de mentira
 * (helpers/chain.ts): el operador emite por su API firmada, con el CLI, y la
 * transacción se lee del sobre que el relayer firmó de verdad.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { CheckFailed, Checklist } from "../../scripts/deploy/common.js";
import {
  E2E_OPERATOR_KEY_ID,
  E2E_TERRITORY,
  type ChainTransaction,
  type E2eSettings,
  type TransactionReader,
  describeEnvelope,
  e2eSettings,
  prepare,
  run,
  writeEvidence,
} from "../../scripts/deploy/redeem.js";
import { testConfig } from "../helpers/app.js";
import type { FakeChain } from "../helpers/chain.js";
import { CLIENT, type Relayer, bootRelayer, drive, fakeNetwork } from "../helpers/relayer.js";
import { tmpDir } from "../helpers/tmp.js";

const IMAGE = `ghcr.io/alguien/raiz-relayer@sha256:${"ab".repeat(32)}`;
/** Otro contrato del mismo despliegue, que no es el de gobernanza: el Pool. */
const OTHER_CONTRACT = testConfig().contracts.pool;
const quiet = (): Checklist => new Checklist(() => undefined);

/** `fetch` contra la app en memoria, como si llegara por el proxy de confianza. Guarda lo que se envió. */
function injectFetch(app: FastifyInstance): { fetch: typeof fetch; sent: Array<{ path: string; body: string }> } {
  const sent: Array<{ path: string; body: string }> = [];
  const fake = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = { ...CLIENT };
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const body = init?.body == null ? undefined : typeof init.body === "string" ? init.body : Buffer.from(init.body as Uint8Array).toString("utf8");
    sent.push({ path: url.pathname, body: body ?? "" });
    const res = await app.inject({
      method: init?.method === "POST" ? "POST" : "GET",
      url: `${url.pathname}${url.search}`,
      headers,
      ...(body === undefined ? {} : { payload: body }),
    });
    return new Response(res.body, { status: res.statusCode, headers: { "content-type": String(res.headers["content-type"] ?? "application/json") } });
  }) as typeof fetch;
  return { fetch: fake, sent };
}

type Reply = { status: number; body: Record<string, unknown> };

/**
 * Deja pasar cada petición al relayer y, para la enésima a `path`, cambia lo
 * que vuelve: `change` recibe la respuesta de verdad y devuelve la que verá el
 * script, o lanza, como cuando la respuesta se pierde por el camino.
 */
function tamper(inner: typeof fetch, path: string, nth: number, change: (real: Reply) => Reply): typeof fetch {
  let seen = 0;
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const res = await inner(input, init);
    if (new URL(String(input)).pathname !== path) return res;
    seen += 1;
    if (seen !== nth) return res;
    const changed = change({ status: res.status, body: (await res.json()) as Record<string, unknown> });
    return new Response(JSON.stringify(changed.body), { status: changed.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

interface Scene {
  chain: FakeChain;
  relayer: Relayer;
  settings: E2eSettings;
  /** Lee la transacción como la leería el RPC: su estado en la red y el sobre que se firmó. */
  readTransaction: TransactionReader;
  admin: string;
  signer: string;
  governance: string;
}

/**
 * Un relayer con la llave de operador de la pasada activa, y la carpeta de
 * trabajo como la deja `prepare`. Con `authorized: false`, la cuenta no trae al
 * firmante entre los suyos.
 */
async function scene(opts: { authorized?: boolean } = {}): Promise<Scene> {
  const chain = fakeNetwork();
  const operator = Keypair.random();
  const config = testConfig({
    OPERATOR_KEYS: JSON.stringify([{ id: E2E_OPERATOR_KEY_ID, publicKey: operator.publicKey(), purpose: "invites", status: "active" }]),
  });
  /* Como en la cuenta de la demo: la clave con la que firma el relayer figura
   * entre sus firmantes, con peso suficiente. La red de mentira no lo trae. */
  const loadAccount = chain.horizon.loadAccount;
  chain.horizon.loadAccount = async (account) => {
    const record: { balances: unknown[] } & Record<string, unknown> = {
      ...(await loadAccount(account)),
      signers: opts.authorized === false ? [] : [{ key: config.signerPublicKey, weight: 1 }],
      thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
    };
    return record;
  };
  const relayer = await bootRelayer(join(tmpDir(), "relayer.db"), chain, { config });

  const dir = tmpDir();
  const secretFile = join(dir, "operator.key");
  writeFileSync(secretFile, `${operator.secret()}\n`);
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      admin: config.adminPublicKey,
      signer: config.signerPublicKey,
      operator: { keyId: E2E_OPERATOR_KEY_ID, publicKey: operator.publicKey(), secretFile },
      audience: `testnet:${config.adminPublicKey}`,
      preparedAt: new Date().toISOString(),
    }),
  );
  const settings: E2eSettings = {
    ...e2eSettings({ E2E_DIR: dir, RELAYER_IMAGE: IMAGE, E2E_DOCKER: "0", GITHUB_SHA: "c".repeat(40), GITHUB_REF_NAME: "v0.4.0-rc.1" }),
    url: "http://127.0.0.1:8080",
  };

  const readTransaction: TransactionReader = async (hash) => {
    const seen = chain.get(hash);
    if (seen === undefined || seen.ledger === undefined) return undefined;
    const attempt = relayer
      .jobs()
      .flatMap((job) => relayer.journal.attempts(job.id))
      .find((a) => a.txHash === hash);
    if (attempt === undefined) return undefined;
    return { status: seen.state === "applied_ok" ? "SUCCESS" : "FAILED", ledger: seen.ledger, ...describeEnvelope(attempt.envelopeXdr, config.networkPassphrase) };
  };
  return { chain, relayer, settings, readTransaction, admin: config.adminPublicKey, signer: config.signerPublicKey, governance: config.contracts.governance };
}

describe("canje de extremo a extremo: la pasada", () => {
  it("emite un código, lo canjea para una cuenta nueva, comprueba la transacción y el segundo canje da 409: una sola emisión", async () => {
    const { chain, relayer, settings, readTransaction, admin, signer, governance } = await scene();
    const { fetch, sent } = injectFetch(relayer.app);
    const checks = quiet();
    const resident = Keypair.random().publicKey();
    const other = Keypair.random().publicKey();
    const addresses = [resident, other];

    const values = await drive(run(settings, checks, { readTransaction, fetch, newAddress: () => addresses.shift() as string }));

    // Una sola credencial, para la cuenta nueva y en el territorio pedido.
    expect(chain.minted).toEqual([{ address: resident, territoryId: E2E_TERRITORY, hash: expect.any(String) as string }]);
    const hash = chain.minted[0]?.hash as string;
    expect(values).toEqual({
      txHash: hash,
      ledger: chain.get(hash)?.ledger,
      expert: `https://stellar.expert/explorer/testnet/tx/${hash}`,
      contract: governance,
      function: "mint_resident",
      territoryId: E2E_TERRITORY,
      resident,
      admin,
      signer,
      version: (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version,
      image: IMAGE,
      digest: `sha256:${"ab".repeat(32)}`,
      digestFromRegistry: true,
    });
    expect(checks.results.every((r) => r.ok)).toBe(true);
    expect(checks.results.map((r) => r.name)).toEqual([
      "/v1/health: cuenta",
      "/v1/health: firmante autorizado",
      "/v1/health: versión",
      "/v1/health: invitaciones",
      "/v1/health: contrato de gobernanza",
      "operador: emite un código",
      "canje: 200 con su transacción",
      "transacción: aplicada",
      "transacción: la firma la cuenta de la demo",
      "transacción: es Governance.mint_resident para esa cuenta y ese territorio",
      "el mismo código y la misma dirección: el mismo resultado, sin otra transacción",
      "segundo canje del mismo código, para otra dirección: 409",
      "operador: la invitación consta como canjeada, con esa transacción",
    ]);

    // Tres canjes por HTTP: el primero, su repetición y el de la otra dirección.
    const redeems = sent.filter((request) => request.path === "/v1/invites/redeem").map((request) => JSON.parse(request.body) as { code: string; address: string });
    expect(redeems.map((body) => body.address)).toEqual([resident, resident, other]);
    const code = redeems[0]?.code as string;
    expect(new Set(redeems.map((body) => body.code)).size).toBe(1);

    // La evidencia: lo que pide el plan, y ni el código ni ninguna clave secreta.
    writeEvidence(settings, checks, values);
    const text = readFileSync(settings.out, "utf8");
    const evidence = JSON.parse(text) as Record<string, unknown>;
    expect(evidence).toMatchObject({ ok: true, network: "testnet", txHash: hash, contract: governance, territoryId: E2E_TERRITORY, digest: `sha256:${"ab".repeat(32)}`, commit: "c".repeat(40), ref: "v0.4.0-rc.1" });
    expect(text).not.toContain(code);
    expect(text).not.toContain(code.replace(/-/g, ""));
    expect(text).not.toMatch(/\bS[A-Z2-7]{55}\b/);
  });

  it("si la red dice que la transacción falló, la pasada falla; la evidencia lo dice y conserva el hash", async () => {
    const { relayer, settings, readTransaction } = await scene();
    const { fetch } = injectFetch(relayer.app);
    const checks = quiet();
    const values: Record<string, unknown> = {};
    const failed: TransactionReader = async (hash) => {
      const tx = await readTransaction(hash);
      return tx === undefined ? undefined : { ...tx, status: "FAILED" };
    };

    await expect(drive(run(settings, checks, { readTransaction: failed, fetch }, values))).rejects.toThrow(/transacción: aplicada: FAILED en el ledger/);

    writeEvidence(settings, checks, values);
    const evidence = JSON.parse(readFileSync(settings.out, "utf8")) as { ok: boolean; txHash: string; checks: Array<{ name: string; ok: boolean }> };
    expect(evidence.ok).toBe(false);
    expect(evidence.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(evidence.checks[evidence.checks.length - 1]).toMatchObject({ name: "transacción: aplicada", ok: false });
  });

  /* Lo que el relayer dice que pasó no basta: lo que cuenta es la transacción
   * que está en la red. Si no es exactamente esa llamada, no vale como prueba. */
  it.each<[string, (tx: ChainTransaction) => ChainTransaction, RegExp]>([
    ["es para otra cuenta", (tx) => ({ ...tx, call: tx.call && { ...tx.call, resident: Keypair.random().publicKey() } }), /transacción: es Governance\.mint_resident para esa cuenta y ese territorio/],
    ["es para otro territorio", (tx) => ({ ...tx, call: tx.call && { ...tx.call, territoryId: "ab".repeat(32) } }), /transacción: es Governance\.mint_resident para esa cuenta y ese territorio/],
    ["llama a otro contrato", (tx) => ({ ...tx, call: tx.call && { ...tx.call, contractId: OTHER_CONTRACT } }), /transacción: es Governance\.mint_resident para esa cuenta y ese territorio/],
    ["llama a otra función", (tx) => ({ ...tx, call: tx.call && { ...tx.call, functionName: "set_admin" } }), /transacción: es Governance\.mint_resident para esa cuenta y ese territorio/],
    ["no llama a ningún contrato", (tx) => ({ ...tx, call: null }), /su primera operación no es una llamada a un contrato/],
    ["la firma otra cuenta", (tx) => ({ ...tx, source: Keypair.random().publicKey() }), /transacción: la firma la cuenta de la demo/],
    ["entró en otro ledger que el que dijo el relayer", (tx) => ({ ...tx, ledger: tx.ledger + 1 }), /transacción: aplicada: SUCCESS en el ledger/],
  ])("si la transacción de la red %s, no vale como prueba", async (_what, change, failure) => {
    const { relayer, settings, readTransaction } = await scene();
    const { fetch } = injectFetch(relayer.app);
    const changed: TransactionReader = async (hash) => {
      const tx = await readTransaction(hash);
      return tx === undefined ? undefined : change(tx);
    };
    await expect(drive(run(settings, quiet(), { readTransaction: changed, fetch }))).rejects.toThrow(failure);
  });

  it("espera a que la red conozca la transacción: mientras el RPC no la tenga, pregunta otra vez", async () => {
    const { chain, relayer, settings, readTransaction } = await scene();
    const { fetch } = injectFetch(relayer.app);
    let asked = 0;
    const late: TransactionReader = async (hash) => {
      asked += 1;
      if (asked === 1) return undefined;
      if (asked === 2) throw new Error("ETIMEDOUT");
      return readTransaction(hash);
    };
    const values = await drive(run(settings, quiet(), { readTransaction: late, fetch }));
    expect(asked).toBe(3);
    expect(values.txHash).toBe(chain.minted[0]?.hash);
  });

  it("si la cuenta no autoriza al firmante, se detiene antes de emitir nada", async () => {
    const { chain, relayer, settings, readTransaction } = await scene({ authorized: false });
    const { fetch, sent } = injectFetch(relayer.app);
    await expect(drive(run(settings, quiet(), { readTransaction, fetch }))).rejects.toThrow(/\/v1\/health: firmante autorizado: .*signerAuthorized: (false|null)/);
    expect(sent.some((request) => request.path.startsWith("/v1/operator") || request.path === "/v1/invites/redeem")).toBe(false);
    expect(chain.minted).toEqual([]);
  });

  it("si la respuesta del canje se pierde, repite el mismo par y no se emite dos veces", async () => {
    const { chain, relayer, settings, readTransaction } = await scene();
    const { fetch, sent } = injectFetch(relayer.app);
    const lost = tamper(fetch, "/v1/invites/redeem", 1, () => {
      throw new Error("la conexión se cortó");
    });
    const checks = quiet();

    const values = await drive(run(settings, checks, { readTransaction, fetch: lost }));

    expect(chain.minted).toHaveLength(1);
    expect(values.txHash).toBe(chain.minted[0]?.hash);
    expect(checks.results.every((r) => r.ok)).toBe(true);
    // Cuatro canjes por HTTP: el que se perdió, su repetición, la comprobación de idempotencia y el de la otra dirección.
    const redeems = sent.filter((request) => request.path === "/v1/invites/redeem").map((request) => JSON.parse(request.body) as { code: string; address: string });
    expect(redeems).toHaveLength(4);
    expect(redeems[1]).toEqual(redeems[0]);
  });

  it("si el relayer contesta 5xx una y otra vez, se rinde y lo dice", async () => {
    const { relayer, settings, readTransaction } = await scene();
    const { fetch } = injectFetch(relayer.app);
    let n = 0;
    const down = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (new URL(String(input)).pathname !== "/v1/invites/redeem") return fetch(input, init);
      n += 1;
      return new Response(JSON.stringify({ ok: false, error: { code: "RPC_UNAVAILABLE", message: "x" } }), { status: 503 });
    }) as typeof fetch;
    await expect(drive(run(settings, quiet(), { readTransaction, fetch: down }))).rejects.toThrow(
      "canje: el relayer no dio una respuesta definitiva en 4 intentos (lo último: HTTP 503 RPC_UNAVAILABLE)",
    );
    expect(n).toBe(4);
  });

  /* Un relayer que hiciera algo distinto de lo que promete: cada comprobación
   * tiene que notarlo. La petición llega al relayer de verdad; lo que se cambia
   * es lo que el script ve de vuelta. */
  it.each<[string, string, number, (real: Reply) => Reply, RegExp]>([
    [
      "el canje responde con otro territorio",
      "/v1/invites/redeem",
      1,
      (real) => ({ ...real, body: { ...real.body, territoryId: "ab".repeat(32) } }),
      /canje: 200 con su transacción/,
    ],
    [
      "el canje responde 200 sin transacción",
      "/v1/invites/redeem",
      1,
      (real) => ({ ...real, body: { ok: true, territoryId: real.body.territoryId } }),
      /canje: 200 con su transacción/,
    ],
    [
      "repetir el mismo par da otra transacción",
      "/v1/invites/redeem",
      2,
      (real) => ({ ...real, body: { ...real.body, txHash: "cd".repeat(32) } }),
      /el mismo código y la misma dirección/,
    ],
    ["el segundo canje, para otra dirección, se acepta", "/v1/invites/redeem", 3, () => ({ status: 200, body: { ok: true, txHash: "ef".repeat(32), ledger: 1 } }), /segundo canje del mismo código, para otra dirección: 409: HTTP 200/],
    [
      "el segundo canje falla, pero por otro motivo",
      "/v1/invites/redeem",
      3,
      () => ({ status: 409, body: { ok: false, error: { code: "INVITE_EXPIRED", message: "x" } } }),
      /segundo canje del mismo código, para otra dirección: 409: HTTP 409 INVITE_EXPIRED/,
    ],
  ])("si %s, la pasada falla", async (_what, path, nth, change, failure) => {
    const { relayer, settings, readTransaction } = await scene();
    const { fetch } = injectFetch(relayer.app);
    await expect(drive(run(settings, quiet(), { readTransaction, fetch: tamper(fetch, path, nth, change) }))).rejects.toThrow(failure);
  });

  it.each<[string, Record<string, unknown>]>([
    ["con otra transacción", { txHash: "cd".repeat(32) }],
    ["como emitida", { status: "issued" }],
    ["para otra dirección", { residentAddress: Keypair.random().publicKey() }],
  ])("si la lista del operador da la invitación %s, la pasada falla", async (_what, change) => {
    const { relayer, settings, readTransaction } = await scene();
    const { fetch } = injectFetch(relayer.app);
    // La primera petición a esa ruta es la que emite el código; la segunda, la que lista el lote.
    const changed = tamper(fetch, "/v1/operator/invites", 2, (real) => ({
      ...real,
      body: { ...real.body, invites: (real.body.invites as Array<Record<string, unknown>>).map((invite) => ({ ...invite, ...change })) },
    }));
    await expect(drive(run(settings, quiet(), { readTransaction, fetch: changed }))).rejects.toThrow(
      /operador: la invitación consta como canjeada, con esa transacción/,
    );
  });

  /* Lo que el relayer dice de sí mismo tiene que ser lo que la pasada preparó:
   * la cuenta del archivo de despliegue y la clave que llegó por el entorno. */
  it.each<[string, "admin" | "signer", RegExp]>([
    ["trabaja para otra cuenta que la del despliegue", "admin", /\/v1\/health: cuenta: admin: G/],
    ["no firma con la clave de la pasada", "signer", /\/v1\/health: firmante autorizado/],
  ])("si el relayer %s, se detiene antes de emitir nada", async (_what, field, failure) => {
    const { chain, relayer, settings, readTransaction } = await scene();
    const { fetch, sent } = injectFetch(relayer.app);
    const state = JSON.parse(readFileSync(join(settings.dir, "state.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(settings.dir, "state.json"), JSON.stringify({ ...state, [field]: Keypair.random().publicKey() }));

    await expect(drive(run(settings, quiet(), { readTransaction, fetch }))).rejects.toThrow(failure);
    expect(sent.some((request) => request.path.startsWith("/v1/operator") || request.path === "/v1/invites/redeem")).toBe(false);
    expect(chain.minted).toEqual([]);
  });
});

describe("canje de extremo a extremo: prepare", () => {
  const settingsIn = (dir: string): E2eSettings => e2eSettings({ E2E_DIR: dir, RELAYER_IMAGE: IMAGE, E2E_ENV_FILE: join(dir, ".env"), E2E_DOCKER: "0" });

  it("sin el secreto dice de dónde tiene que venir", async () => {
    const dir = tmpDir();
    await expect(prepare(settingsIn(dir), {}, quiet())).rejects.toThrow(/RELAYER_ADMIN_SECRET: no llegó\. En GitHub es un secreto del entorno `testnet`/);
    await expect(prepare(settingsIn(dir), { RELAYER_ADMIN_SECRET: "  " }, quiet())).rejects.toThrow(CheckFailed);
  });

  it("con algo que no es una clave secreta se niega, sin repetir lo que llegó", async () => {
    const dir = tmpDir();
    const wrong = Keypair.random().publicKey(); // una G…, no una S…
    const failure = await prepare(settingsIn(dir), { RELAYER_ADMIN_SECRET: wrong }, quiet()).catch((e: unknown) => e as Error);
    expect(failure).toBeInstanceOf(CheckFailed);
    expect((failure as Error).message).toContain("no es una clave secreta de Stellar");
    expect((failure as Error).message).not.toContain(wrong);
  });

  it("escribe el .env de Compose con el firmante y una llave de operador nueva; lo que guarda entre pasos no lleva ninguna clave secreta", async () => {
    const dir = tmpDir();
    const signer = Keypair.random();
    const settings = settingsIn(dir);
    const checks = quiet();
    await prepare(settings, { RELAYER_ADMIN_SECRET: `${signer.secret()}\n` }, checks);

    const env = Object.fromEntries(
      readFileSync(settings.envFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    expect(Object.keys(env)).toEqual(["NETWORK", "RELAYER_ADMIN_SECRET", "OPERATOR_KEYS", "RELAYER_IMAGE"]);
    expect(env.NETWORK).toBe("testnet");
    expect(env.RELAYER_ADMIN_SECRET).toBe(signer.secret());
    expect(env.RELAYER_IMAGE).toBe(IMAGE);
    const keys = JSON.parse(env.OPERATOR_KEYS as string) as Array<{ id: string; publicKey: string; purpose: string; status: string }>;
    expect(keys).toEqual([{ id: E2E_OPERATOR_KEY_ID, publicKey: expect.stringMatching(/^G[A-Z2-7]{55}$/) as string, purpose: "invites", status: "active" }]);
    // La secreta del operador está en su archivo, y es la pareja de la pública declarada.
    expect(Keypair.fromSecret(readFileSync(join(dir, "operator.key"), "utf8").trim()).publicKey()).toBe(keys[0]?.publicKey);

    const state = readFileSync(join(dir, "state.json"), "utf8");
    expect(JSON.parse(state)).toMatchObject({ signer: signer.publicKey(), audience: expect.stringMatching(/^testnet:G[A-Z2-7]{55}$/) as string });
    expect(state).not.toMatch(/\bS[A-Z2-7]{55}\b/);
    // Ninguna línea de las comprobaciones repite la clave.
    expect(JSON.stringify(checks.results)).not.toContain(signer.secret());

    // Una segunda vez no pisa nada: ni la llave del operador ni el .env.
    await expect(prepare(settings, { RELAYER_ADMIN_SECRET: signer.secret() }, quiet())).rejects.toThrow();
    expect(readFileSync(settings.envFile, "utf8")).toContain(signer.secret());
  });

  it("un territorio que no tiene la forma de un id no pasa", () => {
    expect(() => e2eSettings({ E2E_DIR: "/tmp/x", RELAYER_IMAGE: IMAGE, E2E_TERRITORY: "CENTRO" })).toThrow(/E2E_TERRITORY/);
    expect(() => e2eSettings({ RELAYER_IMAGE: IMAGE })).toThrow(/Falta E2E_DIR/);
    expect(() => e2eSettings({ E2E_DIR: "/tmp/x" })).toThrow(/Falta RELAYER_IMAGE/);
  });
});
