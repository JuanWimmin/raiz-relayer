/**
 * `raiz-relayer redeem`: cobra un sobre del pago diferido desde una terminal, con
 * cualquier cuenta de testnet que tenga XLM. No pasa por ningún relayer: hace las
 * mismas comprobaciones que `POST /v1/envelopes` y envía ella la transacción.
 *
 * La firma la CLI de Stellar (`stellar tx sign`) con la identidad de `--source`.
 * La clave no pasa por este proceso.
 *
 * Por la salida estándar va el resultado en JSON, con la forma de la respuesta de
 * la pasarela; por la de errores, el resumen para personas.
 *
 * Códigos de salida (REDEEM_EXIT): 0 el sobre está pagado, 1 no se puede cobrar, 2
 * uso incorrecto, 3 se puede volver a intentar, 4 cualquier otro fallo: no se pudo
 * leer el sobre o la configuración, o la CLI de Stellar no pudo firmar (entonces la
 * salida estándar queda vacía).
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Keypair, type Transaction, TransactionBuilder, rpc as sdkRpc } from "@stellar/stellar-sdk";
import type { z } from "zod";
import { type Config, loadConfig } from "../config.js";
import { REBUILDABLE_TX_CODES, RelayerError, isRelayerError, txResultCodeName } from "../errors.js";
import { envelopeFromQr } from "../pockets/container.js";
import { envelopeDigest } from "../pockets/envelope.js";
import { PAID_ELSEWHERE, settle } from "../pockets/settle.js";
import { envelopeBody, parseBody } from "../schemas.js";
import { createClients } from "../stellar/client.js";
import { redeemToScVals } from "../stellar/encode.js";
import { prepareRedeem, readPocket } from "../stellar/reads.js";
import type { RpcLike } from "../stellar/submit.js";
import type { SubmitResult } from "../types.js";
import { CliUsageError } from "./invites.js";
import type { CliIo } from "./run.js";

export const REDEEM_EXIT = { paid: 0, final: 1, retry: 3, unreadable: 4 } as const;

export interface RedeemFlags {
  envelope?: string;
  source?: string;
}

/** Corre un programa con esos argumentos y esa entrada, y devuelve lo que escribe. */
export type RunProgram = (args: readonly string[], input?: string) => Promise<string>;

export const program =
  (command: string, env: NodeJS.ProcessEnv): RunProgram =>
  (args, input = "") =>
    new Promise((resolve, reject) => {
      const child = execFile(command, args, { env }, (error, stdout, stderr) => {
        if (error === null) resolve(stdout.trim());
        else reject(new Error(error.code === "ENOENT" ? `no se encontró el programa \`${command}\`` : `${command}: ${stderr.trim() || error.message}`));
      });
      child.stdin?.on("error", () => undefined); // Si el programa acaba sin leer la entrada, lo que cuenta es cómo acabó.
      child.stdin?.end(input);
    });

/** El nombre de una identidad de la CLI de Stellar. Nunca una clave, que quedaría en el historial de la terminal. */
const IDENTITY_RE = /^(?!S[A-Z2-7]{55}$)[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** Con estos errores no sirve de nada volver a intentarlo. */
const FINAL: ReadonlySet<string> = new Set(["ENVELOPE_REJECTED", "ENVELOPE_CONFLICT", "ENVELOPE_EXPIRED"]);
/** Cuánto se espera a que un nodo del RPC cuente lo que pasó, pasada la hora en la que la transacción caduca. */
const GRACE_MS = 15_000;

const GetTxStatus = sdkRpc.Api.GetTransactionStatus;

const hashOf = (tx: Pick<Transaction, "hash">): string => Buffer.from(tx.hash()).toString("hex");

/** El sobre de un archivo: el JSON que recibe la pasarela, o el texto de su código QR. */
function readEnvelope(file: string): z.infer<typeof envelopeBody> {
  try {
    const text = readFileSync(file, "utf8").trim();
    return parseBody(envelopeBody, envelopeFromQr(text) ?? JSON.parse(text));
  } catch (e) {
    // El error de JSON.parse cita el texto, y el archivo podría ser otro: el de una clave, por ejemplo.
    if (e instanceof SyntaxError) throw new Error(`${file} no es un sobre: ni el JSON de POST /v1/envelopes ni el texto de su código QR.`);
    throw new Error(`no se pudo leer el sobre: ${(e as Error).message}`);
  }
}

/** La configuración del despliegue. La clave que exige es de usar y tirar: aquí no firma nada. */
function configOf(env: NodeJS.ProcessEnv): Config {
  const bundled = (name: string): string => fileURLToPath(new URL(`../../config/${name}`, import.meta.url));
  return loadConfig({
    NETWORK: "testnet",
    RPC_URL: env.RPC_URL,
    DEPLOYMENTS_FILE: env.DEPLOYMENTS_FILE || bundled("deployments.v2.testnet.json"),
    POCKET_DEPLOYMENT_FILE: env.POCKET_DEPLOYMENT_FILE || bundled("deployments.pocket.testnet.json"),
    RELAYER_SIGNER_SECRET: Keypair.random().secret(),
  }).config;
}

/** Envía la transacción y espera a que la red diga qué pasó con ella. */
async function submit(rpc: RpcLike, tx: Transaction, { now = Date.now, sleep = delay }: Pick<CliIo, "now" | "sleep">): Promise<SubmitResult> {
  const txHash = hashOf(tx);
  const maxTime = Number(tx.timeBounds?.maxTime);
  // Se envía una vez. Un corte de red no dice si llegó, así que se pregunta por ella igual.
  const sent = await rpc.sendTransaction(tx).catch(() => undefined);
  const answer = sent?.errorResult === undefined ? (sent?.status ?? "sin respuesta") : txResultCodeName(sent.errorResult);
  // Tampoco lo dicen los de REBUILDABLE_TX_CODES ni TRY_AGAIN_LATER: es lo que se contesta a una segunda
  // entrega, y la primera pudo entrar (TM-DUR-05, en src/stellar/submit.ts).
  if (sent?.status === "ERROR" && !REBUILDABLE_TX_CODES.has(answer)) {
    throw new RelayerError("TX_FAILED", `La red no aceptó la transacción (${answer}).`, { txHash, txResult: answer });
  }
  for (;;) {
    const got = await rpc.getTransaction(txHash).catch(() => undefined);
    if (got?.status === GetTxStatus.SUCCESS) return { txHash, ledger: got.ledger };
    if (got?.status === GetTxStatus.FAILED) throw new RelayerError("TX_FAILED", "La transacción falló en la cadena.", { txHash, ledger: got.ledger });
    // Con un ledger cerrado fuera de su plazo, ya no puede entrar.
    if (got?.status === GetTxStatus.NOT_FOUND && Number(got.latestLedgerCloseTime) > maxTime) {
      throw new RelayerError("TX_EXPIRED", `La red no incluyó la transacción a tiempo (${answer}).`, { txHash });
    }
    if (now() >= maxTime * 1_000 + GRACE_MS) throw new RelayerError("TX_TIMEOUT", "La red no dice qué pasó con la transacción.", { txHash });
    await sleep(2_000);
  }
}

/** Corre la orden y devuelve el código de salida. Lanza `CliUsageError` si el uso es incorrecto. */
export async function runRedeem(extra: string | undefined, _args: readonly string[], flags: RedeemFlags, io: CliIo): Promise<number> {
  if (extra !== undefined) throw new CliUsageError("redeem no recibe argumentos: el sobre va en --envelope.");
  const { envelope: file, source: identity } = flags;
  if (file === undefined || identity === undefined) throw new CliUsageError("redeem necesita --envelope y --source.");
  if (!IDENTITY_RE.test(identity)) {
    throw new CliUsageError("--source es el nombre de una identidad de la CLI de Stellar. Nunca una clave.");
  }

  const stellar = io.stellar ?? program("stellar", io.env);
  try {
    const { contract: signedFor, pocketId, ...envelope } = readEnvelope(file);
    const config: Config = { ...configOf(io.env), signerAccount: await stellar(["keys", "public-key", identity]) };
    const contract = config.contracts.pocket as string;
    const { networkPassphrase } = config;
    const rpc = io.rpc ?? createClients(config).rpc;
    const ref = { networkPassphrase, contract, pocketId: Buffer.from(pocketId, "hex") };
    const digest = envelopeDigest(ref, envelope);
    if (signedFor !== contract) {
      throw new RelayerError("POCKET_NOT_FOUND", `El sobre es de otro contrato, y aquí se cobran los de ${contract}. Di cuál es el suyo en POCKET_DEPLOYMENT_FILE.`);
    }
    const paid = await settle({
      ref,
      envelope,
      digest,
      read: () => readPocket(rpc, config, contract, pocketId),
      pay: async (isPaid) => {
        if (isPaid()) return PAID_ELSEWHERE;
        const unsigned = await prepareRedeem(rpc, config, contract, redeemToScVals({ pocketId, ...envelope }));
        const xdr = await stellar(["tx", "sign", "--sign-with-key", identity, "--network-passphrase", networkPassphrase], unsigned.toXDR());
        const signed = TransactionBuilder.fromXDR(xdr, networkPassphrase) as Transaction;
        if (hashOf(signed) !== hashOf(unsigned)) throw new Error("la CLI de Stellar devolvió otra transacción. No se envió.");
        return submit(rpc, signed, io);
      },
    });
    io.out(JSON.stringify({ ok: true, digest, ...paid }, null, 2));
    io.err(paid.txHash === null ? "El sobre ya está pagado, con otra transacción." : `Cobrado: https://stellar.expert/explorer/testnet/tx/${paid.txHash}`);
    return REDEEM_EXIT.paid;
  } catch (e) {
    if (!isRelayerError(e)) {
      io.err(`Error: ${(e as Error).message}`);
      return REDEEM_EXIT.unreadable;
    }
    io.out(JSON.stringify(e.toBody(), null, 2));
    io.err(e.message);
    if (FINAL.has(e.code)) return REDEEM_EXIT.final;
    if (e.details?.["stage"] === "getAccount") io.err(`¿Existe en testnet la cuenta de ${identity}? Necesita XLM para la comisión.`);
    io.err("Se puede volver a intentar, con esta cuenta o con otra: un sobre se paga una sola vez.");
    return REDEEM_EXIT.retry;
  }
}
