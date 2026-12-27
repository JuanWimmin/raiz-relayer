/**
 * Proceso auxiliar de los tests: un relayer que atiende faucets sin parar.
 *
 * Abre la base, levanta la app REAL (con un servicio que nunca toca la red) y
 * pide el faucet una vez tras otra: cada vez para una dirección nueva, siempre
 * desde la misma IP. Después de cada 200 le dice al padre cuántas lleva. No
 * termina nunca por su cuenta: el padre lo mata con SIGKILL en mitad del tráfico.
 *
 *   node --import tsx test/helpers/quotaWorker.ts <base>
 *
 * La configuración llega por el entorno, como al relayer. `TEST_NOW` fija el
 * reloj de los cupos (milisegundos Unix).
 */
import { Keypair } from "@stellar/stellar-sdk";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { migrate } from "../../src/db/migrate.js";
import { openDatabase } from "../../src/db/open.js";
import { createLogger } from "../../src/logger.js";
import { sqliteState } from "../../src/state.js";
import type { ServiceHooks, StellarService, SubmitResult } from "../../src/types.js";

const [path] = process.argv.slice(2);
if (path === undefined) throw new Error("falta la ruta de la base");
const now = Number(process.env["TEST_NOW"]);
if (!Number.isFinite(now)) throw new Error("falta TEST_NOW");

const { config } = loadConfig(process.env);
const db = openDatabase(path);
migrate(db);

const TX: SubmitResult = { txHash: "ab".repeat(32), ledger: 1 };
/** Como el servicio real: primero `afterPreflight` (ahí se consumen los cupos), luego el resultado. */
async function accepted<T>(value: T, hooks?: ServiceHooks): Promise<T> {
  hooks?.afterPreflight?.();
  return value;
}
const service: StellarService = {
  registerMerchant: (_input, hooks) => accepted(TX, hooks),
  registerMerchantV2: (_input, hooks) => accepted(TX, hooks),
  deregisterMerchant: (_input, hooks) => accepted(TX, hooks),
  registerTerritory: (_input, hooks) => accepted(TX, hooks),
  mintResident: (_input, hooks) => accepted(TX, hooks),
  issueCredential: (_input, hooks) => accepted(TX, hooks),
  credentialOf: async () => undefined,
  revokeCredential: (_credential, hooks) => accepted(TX, hooks),
  faucet: (_input, hooks) => accepted({ ...TX, amountStroops: "200000000", asset: "USDC:G", method: "payment" as const }, hooks),
  vaultDeposit: (_input, hooks) => accepted(TX, hooks),
  vaultRedeem: (_input, hooks) => accepted(TX, hooks),
  pocketStatus: async () => Promise.reject(new Error("esta prueba no lee bolsillos")),
  redeemEnvelope: (_input, hooks) => accepted(TX, hooks),
  health: async () => ({ protocolVersion: 28, latestLedger: 1, signerAssetStroops: "0", signerAuthorized: true }),
  queuePending: () => 0,
};

const app = await buildApp({ config, service, logger: createLogger("silent"), state: sqliteState(db), now: () => now });
// Si el padre desaparece, este proceso no se queda huérfano.
process.on("disconnect", () => process.exit(0));

for (let served = 1; ; served += 1) {
  const res = await app.inject({
    method: "POST",
    url: "/v1/faucet",
    headers: { "fly-client-ip": "203.0.113.10" },
    payload: { address: Keypair.random().publicKey() },
  });
  if (res.statusCode !== 200) throw new Error(`el faucet respondió ${res.statusCode}: ${res.body}`);
  // El 200 ya salió: los tres cupos de esta petición están confirmados en disco.
  process.send?.(served);
  // Deja correr el bucle de eventos para que el aviso salga antes de la siguiente.
  await new Promise((resolve) => setImmediate(resolve));
}
