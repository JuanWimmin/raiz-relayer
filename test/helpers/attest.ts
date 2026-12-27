/**
 * Atestaciones fabricadas con una raíz de prueba, para los casos que ningún
 * teléfono da. Son certificados X.509 de verdad, firmados con claves que se
 * crean al momento: solo la raíz es inventada.
 */
import { type KeyObject, generateKeyPairSync, sign } from "node:crypto";
import type { Provisioning } from "../../src/attest/chain.js";
import { KEY_DESCRIPTION_OID } from "../../src/attest/keyDescription.js";
import { type RevocationList, parseRevocationList } from "../../src/attest/revocation.js";
import { type AttestationRoot, keySha256 } from "../../src/attest/roots.js";

// ── Escribir DER ────────────────────────────────────────────────────────────

/** Un número en base 128, con el bit alto en todos los bytes menos el último. */
function base128(value: number): number[] {
  const bytes = [value & 0x7f];
  for (let rest = Math.floor(value / 128); rest > 0; rest = Math.floor(rest / 128)) bytes.unshift((rest & 0x7f) | 0x80);
  return bytes;
}

export function tlv(identifier: readonly number[], ...content: Uint8Array[]): Buffer {
  const body = Buffer.concat(content);
  const n = body.length;
  const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([...identifier, ...length]), body]);
}

export const seq = (...fields: Uint8Array[]): Buffer => tlv([0x30], ...fields);
export const set = (...items: Uint8Array[]): Buffer => tlv([0x31], ...items);
export const octets = (value: Uint8Array | string): Buffer => tlv([0x04], Buffer.from(value as Uint8Array));
export const enumerated = (value: number): Buffer => tlv([0x0a], Buffer.from([value]));
export const bool = (value: boolean): Buffer => tlv([0x01], Buffer.from([value ? 0xff : 0]));
export const oidOf = (text: string): Buffer => {
  const [a = 0, b = 0, ...rest] = text.split(".").map(Number);
  return tlv([0x06], Buffer.from([a * 40 + b, ...rest].flatMap(base128)));
};
/** Un entero sin signo, a partir de su valor o de sus bytes en hexadecimal. */
export const int = (value: number | string): Buffer => {
  const hex = typeof value === "string" ? value : value.toString(16);
  const bytes = Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, "hex");
  return tlv([0x02], (bytes[0] ?? 0) >= 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
};
/** Una etiqueta de contexto EXPLICIT. */
export const tagged = (tag: number, value: Uint8Array): Buffer => tlv(tag < 0x1f ? [0xa0 | tag] : [0xbf, ...base128(tag)], value);

// ── La extensión de la atestación ───────────────────────────────────────────

/** Las propiedades de una lista: etiqueta y valor, en el orden en que se escriben. */
export type Properties = readonly (readonly [tag: number, value: Buffer])[];

export const TEST_APP = { package: "com.raiz.app", digest: "ab".repeat(32) };
export const TEST_CHALLENGE = Buffer.alloc(32, 7);

export const appId = (packages: readonly string[], digests: readonly string[]): Buffer =>
  octets(seq(set(...packages.map((name) => seq(octets(name), int(1)))), set(...digests.map((digest) => octets(Buffer.from(digest, "hex"))))));

export const rootOfTrust = (locked: boolean, state: number): Buffer =>
  seq(octets(Buffer.alloc(32, 1)), bool(locked), enumerated(state), octets(Buffer.alloc(32, 2)));

/** Lo que dice de una llave un teléfono en regla, sin el límite de usos. */
export const HARDWARE: Properties = [
  [1, set(int(2))],
  [2, int(3)],
  [3, int(256)],
  [5, set(int(4))],
  [10, int(1)],
  [503, tlv([0x05])],
  [702, int(0)],
  [704, rootOfTrust(true, 0)],
  [705, int(140000)],
];
export const SOFTWARE: Properties = [
  [701, int(1_798_000_000_000)],
  [709, appId([TEST_APP.package], [TEST_APP.digest])],
];
export const LIMIT: Properties = [[405, int(1)]];

export interface AttestationSpec {
  hardware?: Properties;
  software?: Properties;
  challenge?: Buffer;
  /** 0 software, 1 TEE, 2 StrongBox. */
  level?: number;
  keyMintLevel?: number;
}

const listOf = (properties: Properties): Buffer => seq(...properties.map(([tag, value]) => tagged(tag, value)));

/** La extensión de un teléfono en regla, con lo que cambie `spec`. Sin nada, el límite lo impone el hardware. */
export function keyDescription(spec: AttestationSpec = {}): Buffer {
  const level = spec.level ?? 1;
  return seq(
    int(200),
    enumerated(level),
    int(200),
    enumerated(spec.keyMintLevel ?? level),
    octets(spec.challenge ?? TEST_CHALLENGE),
    octets(""),
    listOf(spec.software ?? SOFTWARE),
    listOf(spec.hardware ?? [...HARDWARE, ...LIMIT]),
  );
}

// ── Certificados y cadenas ──────────────────────────────────────────────────

const NAME_OIDS = { CN: "2.5.4.3", O: "2.5.4.10", serialNumber: "2.5.4.5" } as const;
export type Name = readonly (readonly [keyof typeof NAME_OIDS, string])[];

/** Un certificado por fabricar. Todo se puede cambiar antes de firmarlo. */
export interface Link {
  subject: Name;
  /** Por defecto, el nombre del siguiente. */
  issuer?: Name;
  key: { publicKey: KeyObject; privateKey: KeyObject };
  /** La clave pública que pone, ya escrita. Por defecto, la de `key`. */
  spki?: Buffer;
  /** Quién lo firma. Por defecto, la llave del siguiente. */
  signer?: KeyObject;
  /** Número de serie, en hexadecimal. */
  serial: string;
  from: Date;
  to: Date;
  /** Contenido de cada extensión de la atestación que lleva. */
  attestations: Buffer[];
  /** Otras extensiones, ya escritas enteras. */
  extensions?: Buffer[];
}

export const newKey = (namedCurve = "prime256v1"): Link["key"] => generateKeyPairSync("ec", { namedCurve });

const nameOf = (name: Name): Buffer => seq(...name.map(([type, value]) => set(seq(oidOf(NAME_OIDS[type]), tlv([0x0c], Buffer.from(value))))));

function time(date: Date): Buffer {
  const text = `${date.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`;
  const year = date.getUTCFullYear();
  // Hasta 2049, `UTCTime`, con dos cifras para el año; después, `GeneralizedTime`.
  return year >= 1950 && year < 2050 ? tlv([0x17], Buffer.from(text.slice(2))) : tlv([0x18], Buffer.from(text));
}

function certificate(link: Link, issuer: Name, signer: KeyObject): Buffer {
  const algorithm = seq(oidOf("1.2.840.10045.4.3.2")); // ecdsa-with-SHA256
  const extensions = [...(link.extensions ?? []), ...link.attestations.map((value) => seq(oidOf(KEY_DESCRIPTION_OID), octets(value)))];
  const body = seq(
    tagged(0, int(2)),
    int(link.serial),
    algorithm,
    nameOf(issuer),
    seq(time(link.from), time(link.to)),
    nameOf(link.subject),
    link.spki ?? link.key.publicKey.export({ type: "spki", format: "der" }),
    ...(extensions.length > 0 ? [tagged(3, seq(...extensions))] : []),
  );
  return seq(body, algorithm, tlv([0x03], Buffer.from([0]), sign("sha256", body, signer)));
}

export const TEST_NOW = new Date("2027-01-04T12:00:00Z");
const [YEAR_BEFORE, YEAR_AFTER] = [new Date("2026-01-04T00:00:00Z"), new Date("2028-01-04T00:00:00Z")];

/** Los nombres de cada forma de cadena, de la atestación a la raíz. */
const NAMES: Record<Provisioning, Name[]> = {
  factory: [[["serialNumber", "3e7fb6a1ee4bd568"]], [["serialNumber", "87f4514475ba0a2b"]], [["serialNumber", "raiz de prueba"]]],
  remote: [
    [["O", "TEE"], ["CN", "4b0ba877c2be76ea7745ec1a86713a9b"]],
    [["O", "Google LLC"], ["CN", "Droid CA3"]],
    [["O", "Google LLC"], ["CN", "Droid CA2"]],
    [["CN", "Raíz de prueba"]],
  ],
};

/** Una cadena sin firmar, de la llave a la raíz. */
export function linksOf(provisioning: Provisioning, attestation: Buffer): Link[] {
  return [
    { subject: [["CN", "Android Keystore Key"]], key: newKey(), serial: "01", from: new Date(0), to: new Date("2048-01-01T00:00:00Z"), attestations: [attestation] },
    ...NAMES[provisioning].map((subject, i): Link => ({ subject, key: newKey(), serial: `a${i}`, from: YEAR_BEFORE, to: YEAR_AFTER, attestations: [] })),
  ];
}

/** Firma cada certificado con la llave del siguiente. El último, con la suya. */
export function issue(links: readonly Link[]): Buffer[] {
  return links.map((link, i) => {
    const next = links[i + 1] ?? link;
    return certificate(link, link.issuer ?? next.subject, link.signer ?? next.key.privateKey);
  });
}

/** El punto de una clave de curva elíptica, sin comprimir y en hexadecimal: lo último de su DER. */
export const pointOf = (key: KeyObject): string => key.export({ type: "spki", format: "der" }).subarray(-65).toString("hex");

/** La raíz de prueba, tal como la espera el verificador. */
export function rootOf(links: readonly Link[], expiredFactoryKeys = false): AttestationRoot {
  const publicKey = (links.at(-1) as Link).key.publicKey;
  return { id: "test-root", publicKey, keySha256: keySha256(publicKey), expiredFactoryKeys };
}

/** El paquete de atestación de un bolsillo con esas cadenas, una por llave. */
export function bundleOf(chains: readonly (readonly Uint8Array[])[]): Buffer {
  const u32 = (value: number): Buffer => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(value);
    return bytes;
  };
  return Buffer.concat([
    Buffer.from("RAIZ/POCKET/BUNDLE/v1", "ascii"),
    u32(chains.length),
    ...chains.flatMap((chain) => [u32(chain.length), ...chain.flatMap((certificate) => [u32(certificate.length), certificate])]),
  ]);
}

/** Una lista de revocación con esos números de serie, y siempre con otro que no es de nadie: vacía no valdría. */
export const revokedList = (...serials: string[]): RevocationList =>
  parseRevocationList(
    Buffer.from(JSON.stringify({ entries: Object.fromEntries(["ffff", ...serials].map((serial) => [serial, { status: "REVOKED", reason: "KEY_COMPROMISE" }])) })),
  );
