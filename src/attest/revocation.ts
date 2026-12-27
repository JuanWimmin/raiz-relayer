/**
 * La lista de certificados revocados que publica Google.
 *
 * Se descarga en cada verificación. Si no se puede descargar o leer, no hay
 * verificación: una llave filtrada pasaría por buena. Por eso aquí no hay copia
 * de respaldo ni se guarda la de la vez anterior.
 *
 * Formato: https://developer.android.com/privacy-and-security/security-key-attestation#certificate_status.
 */
import { createHash } from "node:crypto";
import { AttestationError } from "./errors.js";

export const REVOCATION_LIST_URL = "https://android.googleapis.com/attestation/status";

const TIMEOUT_MS = 10_000;
/** La de diciembre de 2026 mide 187 KB. */
const MAX_BYTES = 16 * 1024 * 1024;

export interface RevocationList {
  /** SHA-256 del archivo, en hexadecimal: con cuál se verificó. */
  readonly sha256: string;
  /** Cuántos certificados trae. */
  readonly size: number;
  /** Si está el número de serie de un certificado, tal como lo da `X509Certificate`. */
  has(serialNumber: string): boolean;
}

function unavailable(why: string, cause?: unknown): AttestationError {
  return new AttestationError("revocation_list_unavailable", `No hay lista de revocación de Google: ${why}.`, { cause });
}

/**
 * Un número de serie como los escribe la lista: en hexadecimal, en minúsculas y
 * sin ceros delante. Node los da en mayúsculas y con un número par de cifras:
 * sin este paso, uno revocado que empiece por cero no se encontraría.
 */
function normalized(serial: string): string | undefined {
  if (!/^[0-9a-f]+$/i.test(serial)) return undefined;
  return serial.toLowerCase().replace(/^0+(?=.)/, "");
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Lee la lista. Está revocado todo lo que aparece, sea `REVOKED` o `SUSPENDED`.
 * Una entrada que no se entiende invalida la lista entera: podría ser la que
 * se está buscando.
 */
export function parseRevocationList(bytes: Uint8Array): RevocationList {
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch (e) {
    throw unavailable("no es JSON", e);
  }
  if (!isObject(json) || !isObject(json.entries)) throw unavailable("no trae `entries`");
  const serials = new Set<string>();
  for (const [key, entry] of Object.entries(json.entries)) {
    const serial = normalized(key);
    if (serial === undefined || !isObject(entry) || typeof entry.status !== "string") throw unavailable(`la entrada "${key}" no se entiende`);
    serials.add(serial);
  }
  // La de verdad trae más de mil: una vacía es un fallo, y daría por buena cualquier llave.
  if (serials.size === 0) throw unavailable("está vacía");
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: serials.size,
    has: (serialNumber) => {
      const serial = normalized(serialNumber);
      // Un número de serie que no se puede buscar (uno negativo) no se da por bueno.
      return serial === undefined || serials.has(serial);
    },
  };
}

/** Descarga la lista. Lanza `AttestationError` si no lo consigue. */
export async function fetchRevocationList(options: { fetch?: typeof fetch | undefined } = {}): Promise<RevocationList> {
  const doFetch = options.fetch ?? fetch;
  const chunks: Uint8Array[] = [];
  try {
    const response = await doFetch(REVOCATION_LIST_URL, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.status !== 200 || response.body === null) throw new Error(`respondió ${response.status}`);
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > MAX_BYTES) throw new Error(`mide más de ${MAX_BYTES} bytes`);
      chunks.push(chunk);
    }
  } catch (e) {
    throw unavailable(`no se pudo descargar de ${REVOCATION_LIST_URL} (${(e as Error).message})`, e);
  }
  return parseRevocationList(Buffer.concat(chunks));
}
