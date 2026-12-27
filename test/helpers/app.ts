/**
 * Lo que necesitan los tests que levantan la app HTTP: configuración con un
 * admin de un solo uso, un servicio falso y un logger que guarda lo que escribe.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { onTestFinished, vi } from "vitest";
import { type AppDeps, buildApp } from "../../src/app.js";
import { type Config, loadConfig } from "../../src/config.js";
import { RelayerError } from "../../src/errors.js";
import { type Logger, createLogger } from "../../src/logger.js";
import type { FaucetResult, HealthSnapshot, ServiceHooks, StellarService, SubmitResult } from "../../src/types.js";

const admin = Keypair.random();
const signer = Keypair.random();
/** La clave con la que firma el relayer de los tests (la de `RELAYER_SIGNER_SECRET`). */
export const testSigner = signer;

const baseDeployments = JSON.parse(
  readFileSync(new URL("../../config/deployments.testnet.json", import.meta.url), "utf8"),
) as Record<string, unknown>;
const deploymentsDir = mkdtempSync(join(tmpdir(), "raiz-relayer-deployments-"));
const deploymentsFile = join(deploymentsDir, "deployments.json");
writeFileSync(deploymentsFile, JSON.stringify({ ...baseDeployments, admin: admin.publicKey() }));
process.once("exit", () => rmSync(deploymentsDir, { recursive: true, force: true }));

/**
 * Variables de entorno de test. Como en el despliegue en Fly, un proxy de
 * confianza —loopback, que es de donde llegan las peticiones de `inject`—
 * escribe la IP del cliente en `Fly-Client-IP`.
 *
 * La bóveda (`/v1/vault/*`) está apagada por defecto desde la 0.5.0, pero aquí
 * se enciende: muchos tests usan un depósito como la operación de ejemplo, la
 * que no depende de cuál sea. El valor por defecto lo fijan `test/routes.test.ts`
 * y `test/health.test.ts`, que la quitan con `withoutVaultFlag`.
 */
export function testEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    NETWORK: "testnet",
    RELAYER_SIGNER_SECRET: signer.secret(),
    DEPLOYMENTS_FILE: deploymentsFile,
    RATE_PER_IP_PER_MINUTE: "100000",
    CLIENT_IP_SOURCE: "header",
    CLIENT_IP_HEADER: "fly-client-ip",
    TRUSTED_PROXY_CIDRS: "127.0.0.1/32",
    VAULT_ENDPOINTS_ENABLED: "true",
    ...extra,
  };
}

/** El mismo entorno sin `VAULT_ENDPOINTS_ENABLED`: el de quien no la declara. */
export function withoutVaultFlag(env: Record<string, string>): Record<string, string> {
  const { VAULT_ENDPOINTS_ENABLED: _flag, ...rest } = env;
  return rest;
}

export function testConfig(extra: Record<string, string> = {}): Config {
  return loadConfig(testEnv(extra)).config;
}

export const TX: SubmitResult = { txHash: "ab".repeat(32), ledger: 4_365_434 };
export const FAUCET_TX: FaucetResult = {
  ...TX,
  amountStroops: "200000000",
  asset: `USDC:${baseDeployments["usdc_issuer"] as string}`,
  method: "payment",
};

/** Implementación "todo bien" que llama a `afterPreflight` como hace el servicio real. */
export function okWith<T>(value: T) {
  return async (_input: unknown, hooks?: ServiceHooks): Promise<T> => {
    hooks?.afterPreflight?.();
    return value;
  };
}

export function fakeService(overrides: Partial<StellarService> = {}): StellarService {
  const health: HealthSnapshot = { protocolVersion: 28, latestLedger: 100, signerAssetStroops: "3412750000", signerAuthorized: true };
  return {
    registerMerchant: vi.fn(okWith(TX)),
    registerMerchantV2: vi.fn(okWith(TX)),
    deregisterMerchant: vi.fn(okWith(TX)),
    registerTerritory: vi.fn(okWith(TX)),
    mintResident: vi.fn(okWith(TX)),
    issueCredential: vi.fn(okWith(TX)),
    credentialOf: vi.fn(async () => undefined),
    revokeCredential: vi.fn(okWith(TX)),
    faucet: vi.fn(okWith(FAUCET_TX)),
    vaultDeposit: vi.fn(okWith(TX)),
    vaultRedeem: vi.fn(okWith(TX)),
    pocketStatus: vi.fn(async () => Promise.reject(new RelayerError("POCKET_NOT_FOUND", "No hay ningún bolsillo con ese identificador."))),
    redeemEnvelope: vi.fn(okWith(TX)),
    health: vi.fn(async () => health),
    queuePending: vi.fn(() => 0),
    ...overrides,
  };
}

/** Construye la app y la cierra al terminar el test. */
export async function makeApp(deps: Partial<AppDeps> & { env?: Record<string, string> } = {}): Promise<FastifyInstance> {
  const { env, ...rest } = deps;
  const app = await buildApp({
    config: testConfig(env),
    service: fakeService(),
    logger: createLogger("silent"),
    ...rest,
  });
  onTestFinished(() => app.close());
  return app;
}

/** Logger real, al nivel más detallado, que guarda en memoria todo lo que escribe. */
export function captureLogs(level = "trace"): { logger: Logger; text: () => string; lines: () => Record<string, unknown>[] } {
  const chunks: string[] = [];
  const logger = createLogger(level, false, { write: (chunk: string) => void chunks.push(chunk) });
  return {
    logger,
    text: () => chunks.join(""),
    lines: () =>
      chunks
        .join("")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

export const BARRIO = "11".repeat(32);
export const freshAddr = (): string => Keypair.random().publicKey();
/** Cabecera que escribe el proxy de confianza con la IP del cliente. */
export const fromIp = (ip: string): Record<string, string> => ({ "fly-client-ip": ip });

export const MERCHANT_NAME = "Cafe Don Aurelio";
export const MERCHANT_LAT_E6 = 10421500;
export const MERCHANT_LNG_E6 = -75547800;
export const merchantBody = (address: string = freshAddr()) => ({
  address,
  name: MERCHANT_NAME,
  barrioId: BARRIO,
  latE6: MERCHANT_LAT_E6,
  lngE6: MERCHANT_LNG_E6,
  category: "cafe",
});

export function post(
  app: FastifyInstance,
  url: string,
  payload: unknown,
  headers: Record<string, string> = {},
  remoteAddress = "127.0.0.1",
) {
  return app.inject({ method: "POST", url, headers, payload: payload as Record<string, unknown>, remoteAddress });
}
