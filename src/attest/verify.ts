/**
 * El verificador de atestaciones: de un paquete de certificados, al nivel de
 * cada llave. Es la librería que usan la CLI (`raiz-relayer attest verify`) y la
 * ruta de los recibos.
 *
 * El informe es estable y lo pueden leer otros programas (docs/attestation.md).
 * No falla: lo que no se puede comprobar sale rechazado, con su motivo.
 */
import { type KeyObject, createHash } from "node:crypto";
import { readBundle } from "./bundle.js";
import { type Provisioning, verifyChain } from "./chain.js";
import { AttestationError, type Reason } from "./errors.js";
import { type SecurityLevel, parseKeyDescription } from "./keyDescription.js";
import { type AppIdentity, type Expected, type Level, levelOf } from "./policy.js";
import { type RevocationList, fetchRevocationList } from "./revocation.js";
import { type AttestationRoot, ROOTS_VERSION, pinnedRoots } from "./roots.js";

/** Algo que hay que saber y no impide aceptar la llave. */
export interface Warning {
  readonly code: "expired_factory_certificate";
  readonly message: string;
}

export interface KeyReport {
  readonly index: number;
  readonly result: Level | "rejected";
  /** Vacío si la llave tiene nivel. */
  readonly reasons: readonly Reason[];
  readonly warnings: readonly Warning[];
  /** La clave pública atestiguada: 65 bytes sin comprimir, en hexadecimal. `null` si no se llegó a comprobar. */
  readonly publicKey: string | null;
  readonly securityLevel: SecurityLevel | null;
  /** De dónde sacó el teléfono la llave con la que atestigua. */
  readonly provisioning: Provisioning | null;
  /** La raíz de Google en la que acaba la cadena. */
  readonly root: string | null;
}

export interface AttestationReport {
  readonly format: "raiz-attest/1";
  /** Si todas las llaves tienen nivel. Si una se rechaza, el bolsillo no recibe ningún recibo. */
  readonly accepted: boolean;
  /** Por qué se rechaza el paquete entero, si no se llegó a mirar cada llave. */
  readonly reasons: readonly Reason[];
  readonly keys: readonly KeyReport[];
  /** Tiene que ser el `attestation_hash` del bolsillo. */
  readonly bundleSha256: string;
  readonly challenge: string;
  readonly app: AppIdentity;
  /** La fecha con la que se miraron los certificados. */
  readonly date: string;
  /** Qué versión de las raíces de Google. */
  readonly roots: string;
  /** Con qué lista de revocación. `null` si no se pudo descargar. */
  readonly revocationList: { readonly sha256: string; readonly size: number } | null;
}

export interface VerifyOptions {
  /** La fecha de la verificación. */
  readonly now: Date;
  /** Por defecto, se descarga de Google. */
  readonly revocationList?: RevocationList | undefined;
  readonly fetch?: typeof fetch | undefined;
  /** Las raíces en las que se confía. Solo para los tests: por defecto, las de Google. */
  readonly roots?: readonly AttestationRoot[] | undefined;
}

/** El punto de una clave P-256 sin comprimir, en hexadecimal. `undefined` si la clave es de otro tipo. */
function p256Point(key: KeyObject): string | undefined {
  if (key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return undefined;
  const { x, y } = key.export({ format: "jwk" }) as { x: string; y: string };
  return Buffer.concat([Buffer.from([4]), Buffer.from(x, "base64url"), Buffer.from(y, "base64url")]).toString("hex");
}

const reasonOf = (e: unknown): Reason => {
  if (!(e instanceof AttestationError)) throw e;
  return { code: e.code, message: e.message };
};

function verifyKey(chain: readonly Uint8Array[], index: number, expected: Expected, roots: readonly AttestationRoot[], revoked: RevocationList, now: Date): KeyReport {
  const rejected: KeyReport = { index, result: "rejected", reasons: [], warnings: [], publicKey: null, securityLevel: null, provisioning: null, root: null };
  try {
    const { publicKey, attestation, provisioning, root, expired } = verifyChain(chain, { roots, revoked, now });
    const description = parseKeyDescription(attestation);
    const point = p256Point(publicKey);
    const verdict = levelOf(description, expected);
    const reasons = "reasons" in verdict ? verdict.reasons : [];
    if (point === undefined) reasons.push({ code: "wrong_key_type", message: "La clave pública no es P-256." });
    return {
      index,
      result: "level" in verdict && point !== undefined ? verdict.level : "rejected",
      reasons,
      warnings: expired
        ? [{ code: "expired_factory_certificate", message: "Ha vencido un certificado de la cadena. La llave con la que atestigua el teléfono es de fábrica, y Google pide seguir aceptándola." }]
        : [],
      publicKey: point ?? null,
      securityLevel: description.attestationSecurityLevel,
      provisioning,
      root: root.id,
    };
  } catch (e) {
    return { ...rejected, reasons: [reasonOf(e)] };
  }
}

/** Comprueba la atestación de todas las llaves de un bolsillo. */
export async function verifyAttestation(bundle: Uint8Array, expected: Expected, options: VerifyOptions): Promise<AttestationReport> {
  const { now, roots = pinnedRoots() } = options;
  let revoked: RevocationList | undefined;
  let keys: KeyReport[] = [];
  let reasons: Reason[] = [];
  try {
    const chains = readBundle(bundle);
    const list = options.revocationList ?? (await fetchRevocationList({ fetch: options.fetch }));
    revoked = list;
    keys = chains.map((chain, index) => verifyKey(chain, index, expected, roots, list, now));
  } catch (e) {
    reasons = [reasonOf(e)];
  }
  return {
    format: "raiz-attest/1",
    accepted: keys.length > 0 && keys.every(({ result }) => result !== "rejected"),
    reasons,
    keys,
    bundleSha256: createHash("sha256").update(bundle).digest("hex"),
    challenge: Buffer.from(expected.challenge).toString("hex"),
    app: expected.app,
    date: now.toISOString(),
    roots: ROOTS_VERSION,
    revocationList: revoked === undefined ? null : { sha256: revoked.sha256, size: revoked.size },
  };
}
