/**
 * La cadena de certificados de una atestación: si la firmó el hardware de un
 * teléfono con las llaves de Google, y qué dice el certificado de la llave.
 *
 * Una cadena viene como la da `KeyStore.getCertificateChain`, de la llave a la
 * raíz, y tiene una de estas dos formas:
 *
 *   de fábrica   llave ← atestación ← intermedio (con `serialNumber`) ← raíz
 *   renovable    llave ← atestación ← servidor ← intermedio ("Droid CA2") ← raíz
 *
 * Las reglas son las de la documentación de Google y las de su verificador
 * (https://github.com/android/keyattestation, `KeyAttestationCertPathValidator`).
 * Todo lo que falla lanza `AttestationError`.
 *
 * El número de certificados importa tanto como las firmas. Quien puede firmar
 * con la llave de un certificado auténtico puede colgar de él otro inventado,
 * con la extensión que quiera, y todas las firmas de esa cadena serían buenas.
 * Lo que un certificado dice de sí mismo no basta para evitarlo: en algunos
 * teléfonos el de la atestación no consta como autoridad (CA) y firma igual.
 */
import { type KeyObject, X509Certificate } from "node:crypto";
import { DerError, type DerElement, explicit, octetString, oid, readOne, sequence } from "./der.js";
import { AttestationError } from "./errors.js";
import { KEY_DESCRIPTION_OID } from "./keyDescription.js";
import type { RevocationList } from "./revocation.js";
import { type AttestationRoot, keySha256 } from "./roots.js";

/** Cómo recibió el teléfono la llave con la que atestigua: de fábrica, o de Google por internet. */
export type Provisioning = "factory" | "remote";

export interface VerifiedChain {
  /** La clave pública de la llave atestiguada. */
  readonly publicKey: KeyObject;
  /** El contenido de su extensión de atestación, en DER. */
  readonly attestation: Buffer;
  readonly provisioning: Provisioning;
  readonly root: AttestationRoot;
  /** Si algún certificado ha vencido. Solo se admite en una cadena de fábrica. */
  readonly expired: boolean;
}

export interface ChainOptions {
  readonly roots: readonly AttestationRoot[];
  readonly revoked: RevocationList;
  /** La fecha con la que se miran los certificados. */
  readonly now: Date;
}

/** Más de los que tiene cualquier cadena de verdad. Evita leer una lista sin fin. */
const MAX_CERTIFICATES = 10;

const reject = (code: AttestationError["code"], message: string, cause?: unknown): never => {
  throw new AttestationError(code, message, { cause });
};

/** Cómo se nombra el certificado `index` en los mensajes. El 0 es el de la llave. */
const nth = (index: number): string => `el certificado ${index}`;

function parse(der: Uint8Array, index: number): X509Certificate {
  let certificate: X509Certificate;
  try {
    certificate = new X509Certificate(der);
    // Se lee ya: con un algoritmo que Node no conoce, falla aquí y no más adelante.
    void certificate.publicKey;
  } catch (e) {
    return reject("malformed_certificate", `No se puede leer ${nth(index)}.`, e);
  }
  // Node admite también PEM, y bytes de más detrás: aquí solo vale el DER exacto.
  if (!certificate.raw.equals(der)) return reject("malformed_certificate", `${nth(index)} no es un certificado en DER y nada más.`);
  return certificate;
}

/** El contenido de cada extensión de la atestación que trae un certificado. */
function attestationsIn(certificate: X509Certificate, index: number): Buffer[] {
  try {
    const [body] = sequence(readOne(certificate.raw)) as [DerElement];
    // Las extensiones van en la etiqueta de contexto 3 del cuerpo del certificado. Que cada una tenga
    // su OID delante y su valor al final (en medio puede decir si es crítica) ya lo miró `parse`.
    return sequence(body)
      .filter((field) => field.class === "context" && field.tag === 3)
      .flatMap((list) => sequence(explicit(list)))
      .map((extension) => sequence(extension) as [DerElement, ...DerElement[]])
      .filter(([id]) => oid(id) === KEY_DESCRIPTION_OID)
      .map((parts) => octetString(parts.at(-1) as DerElement));
  } catch (e) {
    if (!(e instanceof DerError)) throw e;
    return reject("malformed_certificate", `No se pueden leer las extensiones de ${nth(index)}: ${e.message}.`, e);
  }
}

/** Qué forma tiene la cadena, por el certificado que firmó la raíz. */
function provisioningOf(certificates: readonly X509Certificate[]): Provisioning {
  const names = certificates.at(-2)?.subject.split("\n") ?? [];
  if (certificates.length === 4 && names.some((name) => name.startsWith("serialNumber="))) return "factory";
  if (certificates.length === 5 && names.includes("CN=Droid CA2") && names.includes("O=Google LLC")) return "remote";
  return reject(
    "unexpected_chain",
    `La cadena no es como las que da Android: trae ${certificates.length} certificados y de la raíz cuelga "${names.join(", ")}".`,
  );
}

/** Comprueba la cadena de una llave, de su certificado (el primero) a la raíz (el último). */
export function verifyChain(chain: readonly Uint8Array[], { roots, revoked, now }: ChainOptions): VerifiedChain {
  if (chain.length === 0 || chain.length > MAX_CERTIFICATES) reject("unexpected_chain", `La cadena trae ${chain.length} certificados.`);
  const certificates = chain.map(parse);

  const top = certificates.at(-1) as X509Certificate;
  const topKey = keySha256(top.publicKey);
  const root = roots.find(({ keySha256: known }) => known === topKey);
  if (root === undefined || !top.verify(root.publicKey)) return reject("untrusted_root", "La cadena no acaba en una raíz de Google.");

  // Antes que las firmas: de la llave se puede colgar cualquier certificado, y los hay muy caros de comprobar.
  const provisioning = provisioningOf(certificates);

  // De la raíz a la llave: nada de lo que dice un certificado vale hasta saber quién lo firmó.
  for (let index = certificates.length - 2; index >= 0; index--) {
    const [certificate, issuer] = [certificates[index], certificates[index + 1]] as [X509Certificate, X509Certificate];
    if (certificate.issuer !== issuer.subject || !certificate.verify(issuer.publicKey)) {
      reject("broken_chain", `${nth(index)} no está firmado por el siguiente.`);
    }
  }

  let expired = false;
  for (const [index, certificate] of certificates.entries()) {
    // Escrito al revés para que una fecha que no se puede leer cuente como fuera de plazo.
    if (!(now >= certificate.validFromDate)) reject("not_yet_valid_certificate", `${nth(index)} no vale hasta el ${certificate.validFrom}.`);
    if (!(now <= certificate.validToDate)) {
      if (provisioning !== "factory" || !root.expiredFactoryKeys) reject("expired_certificate", `${nth(index)} venció el ${certificate.validTo}.`);
      expired = true;
    }
    if (revoked.has(certificate.serialNumber)) reject("revoked_certificate", `${nth(index)} está revocado: su número de serie es ${certificate.serialNumber}.`);
  }

  const [own, ...others] = certificates.map(attestationsIn) as [Buffer[], ...Buffer[][]];
  const [attestation] = own;
  if (own.length > 1 || others.some((found) => found.length > 0)) {
    return reject("misplaced_attestation", "La extensión de la atestación tiene que estar una sola vez, en el certificado de la llave.");
  }
  if (attestation === undefined) return reject("missing_attestation", "El certificado de la llave no trae la extensión de la atestación.");

  return { publicKey: (certificates[0] as X509Certificate).publicKey, attestation, provisioning, root, expired };
}
