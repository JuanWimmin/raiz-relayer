/**
 * Las raíces de Google en las que acaba toda atestación de Android de verdad.
 *
 * Están fijadas en el repositorio, en `config/attestation-roots/`: el archivo es
 * la copia exacta de lo que publica Google en
 * https://android.googleapis.com/attestation/root, con la fecha en que se bajó
 * en el nombre. No se descargan al verificar: quien pudiera cambiar esa
 * respuesta podría firmar atestaciones de cualquier teléfono.
 *
 * Cuando Google publique otras:
 *  1. Se baja el archivo con la fecha de hoy, sin pasar por un editor:
 *     `curl -o config/attestation-roots/google-<fecha>.json https://android.googleapis.com/attestation/root`,
 *     y se borra el anterior.
 *  2. Se ponen aquí su nombre y su SHA-256.
 *  3. Cada raíz nueva se añade a `KNOWN_ROOTS`, después de comprobarla con las de
 *     https://developer.android.com/privacy-and-security/security-key-attestation#root_certificate.
 */
import { type KeyObject, X509Certificate, createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const ROOTS_VERSION = "google-2026-12-26";
export const ROOTS_SHA256 = "9079fbb8e8a3505150cc8650627f9a484fa522f25b018bb55eb4512c6fcd4145";

export interface AttestationRoot {
  /** Cómo se llama en la salida del verificador. */
  readonly id: string;
  readonly publicKey: KeyObject;
  /**
   * SHA-256 de su clave pública. Una raíz se reconoce por la clave y no por el
   * certificado: Google ha emitido el de la RSA varias veces, y los teléfonos
   * traen el que había cuando se fabricaron.
   */
  readonly keySha256: string;
  /**
   * Si de ella cuelgan las llaves de fábrica que Google pide seguir aceptando
   * después de su fecha: solo la RSA
   * (https://developer.android.com/privacy-and-security/security-key-attestation#expired_factory_keys).
   */
  readonly expiredFactoryKeys: boolean;
}

const KNOWN_ROOTS: ReadonlyMap<string, Pick<AttestationRoot, "id" | "expiredFactoryKeys">> = new Map([
  ["feb2ea7551ee316ed4bb443c8293b884dbfdea40b603ee3e4f4a897e4580fbae", { id: "google-rsa-4096", expiredFactoryKeys: true }],
  ["3ee44512a1af2beb39c889490c60ea3f82e43f5d5a5532f5ab9419f676cd07ec", { id: "google-ec-p384", expiredFactoryKeys: false }],
  ["448683040b314116a2de8d318812da1d14ee2102a661859d8a8750ab1e4234c1", { id: "google-ml-dsa-87", expiredFactoryKeys: false }],
]);

/** SHA-256 de una clave pública (su `SubjectPublicKeyInfo` en DER), en hexadecimal. */
export function keySha256(key: KeyObject): string {
  return createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex");
}

/** Lee el archivo de raíces. Lanza si no es exactamente el que espera esta versión. */
export function parseRoots(bytes: Uint8Array): AttestationRoot[] {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== ROOTS_SHA256) {
    throw new Error(
      `config/attestation-roots/${ROOTS_VERSION}.json no es el archivo de raíces que espera esta versión: su SHA-256 es ${sha256} ` +
        `y tiene que ser ${ROOTS_SHA256}. Para cambiarlo, sigue los pasos de src/attest/roots.ts.`,
    );
  }
  const certificates = JSON.parse(Buffer.from(bytes).toString("utf8")) as string[];
  return certificates.map((pem) => {
    const { publicKey } = new X509Certificate(pem);
    const hash = keySha256(publicKey);
    const known = KNOWN_ROOTS.get(hash);
    if (known === undefined) throw new Error(`Una raíz de ${ROOTS_VERSION} no está en KNOWN_ROOTS: su clave es ${hash}.`);
    return { ...known, publicKey, keySha256: hash };
  });
}

let loaded: readonly AttestationRoot[] | undefined;

/** Las raíces fijadas, leídas y comprobadas una vez por proceso. */
export function pinnedRoots(): readonly AttestationRoot[] {
  loaded ??= parseRoots(readFileSync(new URL(`../../config/attestation-roots/${ROOTS_VERSION}.json`, import.meta.url)));
  return loaded;
}
