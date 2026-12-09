/**
 * Autenticación de las peticiones del operador.
 *
 * El operador firma cada petición con una clave de Stellar según SEP-53
 * (mensaje firmado, con su prefijo de dominio: la firma no sirve como firma de
 * una transacción). El relayer solo tiene la clave pública (src/operator/keys.ts).
 *
 * Cabeceras:
 *   x-raiz-key-id      id de la llave, como está en OPERATOR_KEYS
 *   x-raiz-timestamp   segundos Unix
 *   x-raiz-nonce       16 bytes al azar en base64url, sin relleno (22 caracteres)
 *   x-raiz-signature   la firma (64 bytes) en base64
 *
 * Mensaje firmado: siete líneas separadas por un salto de línea (`\n`), sin
 * salto al final:
 *   raiz-relayer-operator-v1
 *   <audiencia>                 `<red>:<cuenta firmante>`, la que publica /v1/health
 *   <método>                    en mayúsculas
 *   <ruta con su query>         tal como viaja en la petición
 *   <timestamp>
 *   <nonce>
 *   <SHA-256 en hex del cuerpo exacto>   el de cero bytes si no hay cuerpo
 *
 * La audiencia impide reusar una petición en otro despliegue; el método, la
 * ruta y el hash del cuerpo, reusar la firma para otra cosa; el timestamp y el
 * nonce, repetirla.
 *
 * La firma vale para los bytes del cuerpo que el relayer leyó. Una petición que
 * trae un cuerpo que no se leyó (un GET con cuerpo: Fastify no lo lee) se
 * rechaza como cualquier firma que no cubre lo que llega, en vez de darla por
 * buena contra el cuerpo vacío.
 *
 * Se verifica en este orden: llave conocida y activa, timestamp a menos de 120
 * segundos, firma válida, nonce no visto. El nonce se guarda solo DESPUÉS de
 * verificar la firma: una petición sin autenticar no puede llenar la tabla.
 * Hacia fuera todos los fallos son el mismo 401; el motivo queda en el log y,
 * si la llave existe, en la auditoría.
 *
 * Vector de referencia: anexo B del plan (test/operator/auth.test.ts).
 */
import { createHash, randomBytes } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { OPERATOR_KEY_ID_RE, type OperatorKeys } from "./keys.js";

export const OPERATOR_AUTH_SCHEME = "raiz-relayer-operator-v1";
/** Desfase máximo, hacia atrás o hacia delante, entre el timestamp firmado y el reloj del relayer. */
export const OPERATOR_TIMESTAMP_WINDOW_SECONDS = 120;
/**
 * Cuánto se conserva un nonce. Una petición vale mientras su timestamp esté en
 * la ventana, es decir, como mucho 240 s después de aceptarse por primera vez;
 * pasado eso ya la rechaza el timestamp y el nonce sobra.
 */
export const OPERATOR_NONCE_RETENTION_MS = 10 * 60_000;

export const OPERATOR_HEADERS = {
  keyId: "x-raiz-key-id",
  timestamp: "x-raiz-timestamp",
  nonce: "x-raiz-nonce",
  signature: "x-raiz-signature",
} as const;

const TIMESTAMP_RE = /^\d{1,12}$/;
/** 16 bytes en base64url sin relleno. */
const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
/** 64 bytes en base64 con su relleno. */
const SIGNATURE_RE = /^[A-Za-z0-9+/]{86}==$/;

/** La audiencia de un despliegue: su red y la cuenta por la que firma el relayer. */
export function operatorAudience(network: string, signerAccount: string): string {
  return `${network}:${signerAccount}`;
}

export interface OperatorMessageParts {
  audience: string;
  method: string;
  /** La ruta con su query, tal como viaja (`/v1/operator/invites?status=issued`). */
  path: string;
  /** Segundos Unix. */
  timestamp: number | string;
  nonce: string;
  /** El cuerpo exacto de la petición. Vacío si no lleva. */
  body: Uint8Array;
}

/** El texto que se firma. */
export function operatorMessage(p: OperatorMessageParts): string {
  const bodyHash = createHash("sha256").update(p.body).digest("hex");
  return [OPERATOR_AUTH_SCHEME, p.audience, p.method.toUpperCase(), p.path, String(p.timestamp), p.nonce, bodyHash].join("\n");
}

/**
 * Las cuatro cabeceras de una petición firmada. Lo usa el CLI del operador (y
 * los tests): corre en la máquina del operador, que es la única que tiene la
 * clave secreta.
 */
export function signOperatorRequest(
  keypair: Keypair,
  p: Omit<OperatorMessageParts, "timestamp" | "nonce"> & {
    keyId: string;
    /** Milisegundos Unix. Por defecto, ahora. */
    now?: number | undefined;
    /** Por defecto, 16 bytes al azar. */
    nonce?: string | undefined;
  },
): Record<string, string> {
  const timestamp = Math.floor((p.now ?? Date.now()) / 1000);
  const nonce = p.nonce ?? randomBytes(16).toString("base64url");
  const signature = keypair.signMessage(operatorMessage({ ...p, timestamp, nonce }));
  return {
    [OPERATOR_HEADERS.keyId]: p.keyId,
    [OPERATOR_HEADERS.timestamp]: String(timestamp),
    [OPERATOR_HEADERS.nonce]: nonce,
    [OPERATOR_HEADERS.signature]: Buffer.from(signature).toString("base64"),
  };
}

export type OperatorAuthFailure =
  | "missing_headers"
  | "malformed"
  | "unknown_key"
  | "retired_key"
  | "wrong_purpose"
  | "stale_timestamp"
  | "bad_signature"
  | "replayed_nonce";

export type OperatorAuthResult =
  | { ok: true; keyId: string }
  | {
      ok: false;
      reason: OperatorAuthFailure;
      /** El id de la llave, solo si es una que consta: es lo único que se audita. */
      keyId: string | null;
    };

export interface OperatorRequest {
  method: string;
  path: string;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  /**
   * Los bytes del cuerpo tal como llegaron; vacío si la petición no trae cuerpo.
   * `null` si trae uno que no se leyó: ninguna firma lo cubre y se rechaza.
   */
  body: Uint8Array | null;
}

export class OperatorAuth {
  private readonly keys: OperatorKeys;
  private readonly audience: string;
  private readonly now: () => number;

  constructor(opts: { keys: OperatorKeys; audience: string; now?: (() => number) | undefined }) {
    this.keys = opts.keys;
    this.audience = opts.audience;
    this.now = opts.now ?? Date.now;
  }

  /** ¿La petición viene firmada por una llave activa con ese propósito, para este despliegue, y no es una repetición? */
  verify(req: OperatorRequest, purpose: string): OperatorAuthResult {
    const one = (name: string): string | undefined => {
      const value = req.headers[name];
      return typeof value === "string" ? value : undefined;
    };
    const keyId = one(OPERATOR_HEADERS.keyId);
    const timestampText = one(OPERATOR_HEADERS.timestamp);
    const nonce = one(OPERATOR_HEADERS.nonce);
    const signatureText = one(OPERATOR_HEADERS.signature);
    const present = [OPERATOR_HEADERS.keyId, OPERATOR_HEADERS.timestamp, OPERATOR_HEADERS.nonce, OPERATOR_HEADERS.signature].filter(
      (name) => req.headers[name] !== undefined,
    );
    if (present.length === 0) return { ok: false, reason: "missing_headers", keyId: null };
    if (keyId === undefined || timestampText === undefined || nonce === undefined || signatureText === undefined) {
      // Falta alguna, o alguna vino repetida.
      return { ok: false, reason: present.length < 4 ? "missing_headers" : "malformed", keyId: null };
    }
    if (!OPERATOR_KEY_ID_RE.test(keyId)) return { ok: false, reason: "malformed", keyId: null };

    // 1. Llave conocida y activa.
    const key = this.keys.get(keyId);
    if (key === undefined) return { ok: false, reason: "unknown_key", keyId: null };
    const fail = (reason: OperatorAuthFailure): OperatorAuthResult => ({ ok: false, reason, keyId: key.id });
    if (key.status !== "active") return fail("retired_key");
    if (key.purpose !== purpose) return fail("wrong_purpose");
    if (!TIMESTAMP_RE.test(timestampText) || !NONCE_RE.test(nonce) || !SIGNATURE_RE.test(signatureText)) return fail("malformed");

    // 2. Timestamp dentro de la ventana.
    const now = this.now();
    const timestamp = Number(timestampText);
    if (Math.abs(Math.floor(now / 1000) - timestamp) > OPERATOR_TIMESTAMP_WINDOW_SECONDS) return fail("stale_timestamp");

    // 3. Firma, sobre los bytes que se leyeron. Un cuerpo que llegó y no se leyó no lo cubre ninguna.
    if (req.body === null) return fail("bad_signature");
    const message = operatorMessage({ audience: this.audience, method: req.method, path: req.path, timestamp: timestampText, nonce, body: req.body });
    let valid = false;
    try {
      valid = Keypair.fromPublicKey(key.publicKey).verifyMessage(message, Buffer.from(signatureText, "base64"));
    } catch {
      valid = false;
    }
    if (!valid) return fail("bad_signature");

    // 4. Nonce no visto.
    if (!this.keys.rememberNonce(key.id, nonce, now)) return fail("replayed_nonce");
    return { ok: true, keyId: key.id };
  }
}
