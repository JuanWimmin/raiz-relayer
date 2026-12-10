/**
 * Lo que necesitan los tests de la autoridad del operador y de las
 * invitaciones: la llave de prueba del anexo B del plan, una base con el
 * registro de llaves montado, peticiones firmadas y códigos recién emitidos.
 */
import { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { AuditLog } from "../../src/audit/log.js";
import type { Db } from "../../src/db/open.js";
import { generateInviteCode, hashInviteCode } from "../../src/invites/code.js";
import { OperatorAuth, signOperatorRequest } from "../../src/operator/auth.js";
import { type OperatorKeyConfig, OperatorKeys } from "../../src/operator/keys.js";
import type { RelayerState } from "../../src/state.js";
import { BARRIO } from "./app.js";
import { fakeClock, freshDatabase } from "./db.js";

/** Clave SOLO de prueba (anexo B): semilla de 32 bytes, de 0x01 a 0x20. */
export const VECTOR_KEYPAIR = Keypair.fromRawEd25519Seed(Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)));

/** El vector del anexo B, tal cual. */
export const VECTOR = {
  publicKey: "GB43KVROR7TFJ6KAPCYRF2FJROTZAH4FHLTJLPWX4DRZCC5NASLGITR6",
  audience: "testnet:GBLS7PL5Y65DHQIPMJO6HVQLX4FXEEHQDWHGSBUTGT4V6ZV2IOACYC2P",
  method: "POST",
  path: "/v1/operator/invites",
  timestamp: 1_796_688_000,
  nonce: "AAECAwQFBgcICQoLDA0ODw",
  body: '{"territoryId":"ce47120000000000000000000000000000000000000000000000000000000001","expiresAt":1798761600,"codeHashes":["209fcfc30859fb2b9fb3d7b153151e0095b1d37e1fe94ab3774a8bb4a4a91758"]}',
  bodySha256: "eafe898a3eb3b4b88539a8ca883f944bf29672275c3263ab28c7df4972b3862c",
  message: [
    "raiz-relayer-operator-v1",
    "testnet:GBLS7PL5Y65DHQIPMJO6HVQLX4FXEEHQDWHGSBUTGT4V6ZV2IOACYC2P",
    "POST",
    "/v1/operator/invites",
    "1796688000",
    "AAECAwQFBgcICQoLDA0ODw",
    "eafe898a3eb3b4b88539a8ca883f944bf29672275c3263ab28c7df4972b3862c",
  ].join("\n"),
  signature: "3MkpoTjYNE1iDFA9MAOLRrr1DK8CDnKjYw6Dtb4MytwCMbW5vU3mhc0P6KpZJ84uLuSBpM0dxguglzACFcJNAA==",
} as const;

export const KEY_ID = "op-2026-12";

export const operatorKey = (over: Partial<OperatorKeyConfig> = {}): OperatorKeyConfig => ({
  id: KEY_ID,
  publicKey: VECTOR_KEYPAIR.publicKey(),
  purpose: "invites",
  status: "active",
  ...over,
});

/** `OPERATOR_KEYS` con la llave de prueba activa: para `testEnv` y `testConfig`. */
export const OPERATOR_ENV: Record<string, string> = { OPERATOR_KEYS: JSON.stringify([operatorKey()]) };

/** Una tupla de `N` elementos cuando `N` es un número literal; un arreglo cualquiera si no. */
type Tuple<T, N extends number, R extends T[] = []> = number extends N ? T[] : R["length"] extends N ? R : Tuple<T, N, [...R, T]>;

export interface IssuedCodes<N extends number = number> {
  /** Los códigos en claro, normalizados. Solo los tiene el test: el relayer recibe sus hashes. */
  codes: Tuple<string, N>;
  /** El id de la invitación de cada código, en el mismo orden. */
  ids: Tuple<number, N>;
  batchId: string;
}

/**
 * Emite `count` códigos nuevos directamente en el almacén, como haría la ruta
 * del operador después de verificar la firma. La llave emisora debe constar.
 * Con un `count` literal, `codes` e `ids` salen como tuplas de ese tamaño.
 */
export function issueCodes<N extends number = 1>(
  state: RelayerState,
  count: N = 1 as N,
  opts: { territoryId?: string; expiresInMs?: number; issuerKeyId?: string } = {},
): IssuedCodes<N> {
  const codes = Array.from({ length: count }, () => generateInviteCode());
  const { batchId } = state.invites.issue({
    issuerKeyId: opts.issuerKeyId ?? KEY_ID,
    territoryId: opts.territoryId ?? BARRIO,
    expiresAt: Date.now() + (opts.expiresInMs ?? 86_400_000),
    codeHashes: codes.map((code) => hashInviteCode(code)),
  });
  const ids = codes.map((code) => state.invites.findByHash(hashInviteCode(code))?.id ?? -1);
  return { codes, ids, batchId } as unknown as IssuedCodes<N>;
}

export interface SignedRequestOptions {
  /** `<red>:<cuenta firmante>` del relayer al que va la petición (el admin en v1, el operador en v2). */
  audience: string;
  keypair?: Keypair;
  keyId?: string;
  /** Milisegundos Unix del timestamp firmado. Por defecto, ahora. */
  now?: number;
  nonce?: string;
  /** Cabeceras que se añaden o pisan DESPUÉS de firmar. */
  headers?: Record<string, string>;
  /** Cabeceras que se quitan DESPUÉS de firmar. */
  omit?: readonly string[];
  /** Lo que se firma, si no es lo que se envía: para probar una firma de otra ruta o de otro cuerpo. */
  signed?: { method?: string; path?: string; body?: string };
}

/**
 * Una petición del operador, firmada. El cuerpo viaja byte a byte como se
 * firmó: `body` se serializa una sola vez (o va tal cual si ya es texto).
 */
export function operatorRequest(
  app: FastifyInstance,
  method: "GET" | "POST",
  url: string,
  body: unknown,
  opts: SignedRequestOptions,
): Promise<LightMyRequestResponse> {
  const raw = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  const signed = signOperatorRequest(opts.keypair ?? VECTOR_KEYPAIR, {
    keyId: opts.keyId ?? KEY_ID,
    audience: opts.audience,
    method: opts.signed?.method ?? method,
    path: opts.signed?.path ?? url,
    body: Buffer.from(opts.signed?.body ?? raw, "utf8"),
    now: opts.now,
    nonce: opts.nonce,
  });
  const headers: Record<string, string> = { ...(raw === "" ? {} : { "content-type": "application/json" }), ...signed, ...opts.headers };
  for (const name of opts.omit ?? []) delete headers[name];
  return app.inject(raw === "" ? { method, url, headers } : { method, url, headers, payload: raw });
}

export interface OperatorFixture {
  db: Db;
  clock: ReturnType<typeof fakeClock>;
  audit: AuditLog;
  keys: OperatorKeys;
  auth: OperatorAuth;
}

/** Base nueva con la llave del vector activa y el reloj en el instante del vector. */
export function operatorFixture(configured: readonly OperatorKeyConfig[] = [operatorKey()]): OperatorFixture {
  const db = freshDatabase();
  const clock = fakeClock(VECTOR.timestamp * 1000);
  const audit = new AuditLog(db, { now: clock.now });
  const keys = new OperatorKeys(db, { audit, now: clock.now });
  keys.sync(configured);
  const auth = new OperatorAuth({ keys, audience: VECTOR.audience, now: clock.now });
  return { db, clock, audit, keys, auth };
}
