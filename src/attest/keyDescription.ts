/**
 * La extensión con la que Android dice cómo se creó una llave: `KeyDescription`,
 * en el certificado de la propia llave.
 *
 * El esquema está en
 * https://source.android.com/docs/security/features/keystore/attestation#schema.
 * Entre versiones solo cambian las etiquetas de sus dos listas, así que se leen
 * todas igual. De cada lista se interpreta lo que hace falta para decidir un
 * nivel; de lo demás solo se comprueba la forma.
 *
 * Aquí no se decide nada: si el contenido es de fiar lo dice la cadena
 * (src/attest/chain.ts), que se comprueba antes.
 */
import { type DerElement, DerError, boolean, enumerated, explicit, integer, is, octetString, readOne, sequence, setOf } from "./der.js";
import { AttestationError } from "./errors.js";

export const KEY_DESCRIPTION_OID = "1.3.6.1.4.1.11129.2.1.17";

const SECURITY_LEVELS = ["Software", "TrustedEnvironment", "StrongBox"] as const;
export type SecurityLevel = (typeof SECURITY_LEVELS)[number];

const BOOT_STATES = ["Verified", "SelfSigned", "Unverified", "Failed"] as const;
export type VerifiedBootState = (typeof BOOT_STATES)[number];

/** Las etiquetas que se interpretan. */
const TAG = {
  purpose: 1,
  usageCountLimit: 405,
  origin: 702,
  rootOfTrust: 704,
  attestationApplicationId: 709,
} as const;

export interface RootOfTrust {
  /** Si el cargador (bootloader) está bloqueado. */
  readonly deviceLocked: boolean;
  readonly verifiedBootState: VerifiedBootState;
}

/** La app que pidió la llave, según el sistema. */
export interface AttestedApp {
  /** Más de uno si varias apps comparten identificador de usuario. */
  readonly packages: readonly string[];
  /** SHA-256 de los certificados con los que está firmada, en hexadecimal. */
  readonly signingDigests: readonly string[];
}

/** Una lista de propiedades de la llave. Lo que no trae queda `undefined`. */
export interface AuthorizationList {
  readonly purpose: readonly number[] | undefined;
  readonly usageCountLimit: number | undefined;
  readonly origin: number | undefined;
  readonly rootOfTrust: RootOfTrust | undefined;
  readonly app: AttestedApp | undefined;
}

export interface KeyDescription {
  readonly attestationVersion: number;
  readonly attestationSecurityLevel: SecurityLevel;
  readonly keyMintVersion: number;
  readonly keyMintSecurityLevel: SecurityLevel;
  /** El reto que se pidió al crear la llave. */
  readonly challenge: Buffer;
  /** Lo que impone el sistema operativo. */
  readonly softwareEnforced: AuthorizationList;
  /** Lo que impone el hardware seguro. */
  readonly hardwareEnforced: AuthorizationList;
}

/** Los `count` elementos de una secuencia. */
function fieldsOf(element: DerElement, count: number, what: string): DerElement[] {
  const fields = sequence(element);
  if (fields.length !== count) throw new DerError(`${what} trae ${fields.length} campos y se esperaban ${count}`);
  return fields;
}

function named<T extends string>(element: DerElement, names: readonly T[], what: string): T {
  const value = enumerated(element);
  const name = names[value];
  if (name === undefined) throw new DerError(`${what} vale ${value}, que no existe`);
  return name;
}

function utf8(bytes: Buffer): string {
  try {
    // Con `ignoreBOM` no se quita la marca de orden del principio: un nombre que la lleve es otro nombre.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new DerError("un nombre de paquete no es UTF-8");
  }
}

function rootOfTrust(element: DerElement): RootOfTrust {
  // El cuarto campo, `verifiedBootHash`, existe desde la versión 3 de la extensión.
  const fields = sequence(element);
  if (fields.length !== 3 && fields.length !== 4) throw new DerError(`rootOfTrust trae ${fields.length} campos`);
  const [, locked, state] = fields as [DerElement, DerElement, DerElement];
  return { deviceLocked: boolean(locked), verifiedBootState: named(state, BOOT_STATES, "verifiedBootState") };
}

/** Viene como un `OCTET STRING` que lleva dentro otra estructura en DER. */
function attestedApp(element: DerElement): AttestedApp {
  const [packages, digests] = fieldsOf(readOne(octetString(element)), 2, "attestationApplicationId") as [DerElement, DerElement];
  return {
    packages: setOf(packages).map((info) => {
      const [name, version] = fieldsOf(info, 2, "un paquete") as [DerElement, DerElement];
      if (!is(version, "integer")) throw new DerError("la versión de un paquete no es un entero");
      return utf8(octetString(name));
    }),
    signingDigests: setOf(digests).map((digest) => octetString(digest).toString("hex")),
  };
}

function authorizationList(element: DerElement): AuthorizationList {
  const byTag = new Map<number, DerElement>();
  // No se exige que vengan en orden, como tampoco lo exige Google. Repetida, sí
  // que no vale: no se sabría cuál de las dos mirar.
  for (const entry of sequence(element)) {
    const value = explicit(entry);
    if (byTag.has(entry.tag)) throw new DerError(`la etiqueta ${entry.tag} está repetida`);
    byTag.set(entry.tag, value);
  }
  const read = <T>(tag: number, as: (value: DerElement) => T): T | undefined => {
    const value = byTag.get(tag);
    return value === undefined ? undefined : as(value);
  };
  return {
    purpose: read(TAG.purpose, (value) => setOf(value).map(integer)),
    usageCountLimit: read(TAG.usageCountLimit, integer),
    origin: read(TAG.origin, integer),
    rootOfTrust: read(TAG.rootOfTrust, rootOfTrust),
    app: read(TAG.attestationApplicationId, attestedApp),
  };
}

/** Lee el contenido de la extensión. Lanza `AttestationError` si no tiene la forma del esquema. */
export function parseKeyDescription(extension: Buffer): KeyDescription {
  try {
    const [version, level, keyMintVersion, keyMintLevel, challenge, uniqueId, software, hardware] = fieldsOf(
      readOne(extension),
      8,
      "la extensión",
    ) as [DerElement, DerElement, DerElement, DerElement, DerElement, DerElement, DerElement, DerElement];
    // `uniqueId` identifica al teléfono y solo lo piden apps del sistema: ni se usa ni sale de aquí.
    octetString(uniqueId);
    return {
      attestationVersion: integer(version),
      attestationSecurityLevel: named(level, SECURITY_LEVELS, "attestationSecurityLevel"),
      keyMintVersion: integer(keyMintVersion),
      keyMintSecurityLevel: named(keyMintLevel, SECURITY_LEVELS, "keyMintSecurityLevel"),
      challenge: octetString(challenge),
      softwareEnforced: authorizationList(software),
      hardwareEnforced: authorizationList(hardware),
    };
  } catch (e) {
    if (!(e instanceof DerError)) throw e;
    throw new AttestationError("malformed_attestation", `La extensión de la atestación no tiene la forma esperada: ${e.message}.`, { cause: e });
  }
}
