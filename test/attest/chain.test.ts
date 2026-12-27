/**
 * Las reglas de la cadena, una por una, con certificados firmados por una raíz
 * de prueba. Las cadenas de teléfonos reales están en google.test.ts.
 */
import { describe, expect, it } from "vitest";
import { type Provisioning, type VerifiedChain, verifyChain } from "../../src/attest/chain.js";
import type { RejectionCode } from "../../src/attest/errors.js";
import type { RevocationList } from "../../src/attest/revocation.js";
import { type AttestationRoot, pinnedRoots } from "../../src/attest/roots.js";
import { type Link, TEST_NOW, bool, issue, keyDescription, linksOf, newKey, octets, oidOf, revokedList, rootOf, seq } from "../helpers/attest.js";

const ATTESTATION = keyDescription();
const KINDS: Provisioning[] = ["factory", "remote"];
const EXPIRED = new Date("2027-01-01T00:00:00Z");
const LATER = new Date("2027-02-01T00:00:00Z");

interface Case {
  roots?: (links: Link[]) => AttestationRoot[];
  revoked?: RevocationList;
  now?: Date;
  chain?: (chain: Buffer[], links: Link[]) => Uint8Array[];
}

/** Fabrica una cadena, la altera antes de firmarla y la verifica. */
function verify(kind: Provisioning, alter: (links: Link[]) => void = () => {}, options: Case = {}): VerifiedChain {
  const links = linksOf(kind, ATTESTATION);
  alter(links);
  const chain = issue(links);
  return verifyChain(options.chain?.(chain, links) ?? chain, {
    roots: options.roots?.(links) ?? [rootOf(links)],
    revoked: options.revoked ?? revokedList(),
    now: options.now ?? TEST_NOW,
  });
}

const rejects = (code: RejectionCode, ...args: Parameters<typeof verify>): void => {
  expect(() => verify(...args)).toThrow(expect.objectContaining({ name: "AttestationError", code }));
};

const at = (links: Link[], index: number): Link => links.at(index) as Link;

describe.each(KINDS)("una cadena %s", (kind) => {
  it("en regla vale: da la llave, su extensión y de dónde salió", () => {
    let key: Link["key"] | undefined;
    const result = verify(kind, (links) => (key = at(links, 0).key));
    expect(result).toMatchObject({ provisioning: kind, expired: false, root: { id: "test-root" } });
    expect(result.attestation.equals(ATTESTATION)).toBe(true);
    expect(result.publicKey.equals((key as Link["key"]).publicKey)).toBe(true);
  });

  it("que acaba en otra raíz no vale, aunque esté bien firmada", () => {
    rejects("untrusted_root", kind, undefined, { roots: () => [...pinnedRoots()] });
    // Ni aunque la raíz se llame igual que la de verdad: manda la clave.
    rejects("untrusted_root", kind, undefined, { roots: (links) => [rootOf(links.map((link) => ({ ...link, key: newKey() })))] });
  });

  it("con la clave de la raíz en un certificado que la raíz no firmó no vale", () => {
    rejects("untrusted_root", kind, (links) => (at(links, -1).signer = newKey().privateKey));
  });

  it("sin el certificado de la raíz no vale, aunque el último lo firmara ella", () => {
    rejects("untrusted_root", kind, undefined, { chain: (chain) => chain.slice(0, -1) });
  });

  it("con un certificado que no firmó el siguiente no vale, sea cual sea", () => {
    const count = linksOf(kind, ATTESTATION).length;
    for (let i = 0; i < count - 1; i++) {
      rejects("broken_chain", kind, (links) => (at(links, i).signer = newKey().privateKey));
      rejects("broken_chain", kind, (links) => (at(links, i).issuer = [["CN", "otro"]]));
    }
  });

  it("con un certificado revocado no vale, sea cual sea", () => {
    const count = linksOf(kind, ATTESTATION).length;
    for (let i = 0; i < count; i++) {
      rejects("revoked_certificate", kind, (links) => (at(links, i).serial = "0c422027"), { revoked: revokedList("c422027") });
    }
  });

  it("con un certificado que aún no vale se rechaza", () => {
    for (const i of [0, 1, -2, -1]) rejects("not_yet_valid_certificate", kind, (links) => (at(links, i).from = LATER));
  });

  it("no vale si la fecha de hoy no se sabe", () => {
    rejects("not_yet_valid_certificate", kind, undefined, { now: new Date(Number.NaN) });
  });

  it("vencida no vale", () => {
    for (const i of [0, 1, -2, -1]) rejects("expired_certificate", kind, (links) => (at(links, i).to = EXPIRED));
  });

  it("alargada desde la llave no vale, aunque todas las firmas sean buenas", () => {
    // Quien tiene la llave de un certificado auténtico firma con ella otro inventado.
    const forged = (links: Link[]): void => void links.unshift({ ...at(links, 0), key: newKey(), attestations: [ATTESTATION] });
    rejects("unexpected_chain", kind, forged);
    // Igual si el auténtico no llevaba la extensión: la inventada sería la única.
    rejects("unexpected_chain", kind, (links) => {
      forged(links);
      at(links, 1).attestations = [];
    });
  });

  it("con la extensión en otro certificado, o repetida, no vale", () => {
    const count = linksOf(kind, ATTESTATION).length;
    for (let i = 1; i < count; i++) {
      rejects("misplaced_attestation", kind, (links) => (at(links, i).attestations = [ATTESTATION]));
      rejects("misplaced_attestation", kind, (links) => {
        at(links, 0).attestations = [];
        at(links, i).attestations = [ATTESTATION];
      });
    }
    rejects("misplaced_attestation", kind, (links) => (at(links, 0).attestations = [ATTESTATION, ATTESTATION]));
  });

  it("sin la extensión no vale", () => {
    rejects("missing_attestation", kind, (links) => (at(links, 0).attestations = []));
  });

  it("a la que le falta un certificado no vale", () => {
    rejects("unexpected_chain", kind, (links) => void links.splice(1, 1));
  });

  it("con una clave de un tipo que no se conoce no vale", () => {
    const unknown = seq(seq(oidOf("1.2.3.4")), Buffer.from([0x03, 0x02, 0x00, 0x01]));
    rejects("malformed_certificate", kind, (links) => (at(links, 0).spki = unknown));
  });

  it("solo admite certificados en DER, y nada detrás", () => {
    const replace = (make: (der: Buffer) => Uint8Array): Case => ({ chain: ([first, ...rest]) => [make(first as Buffer), ...rest] });
    rejects("malformed_certificate", kind, undefined, replace((der) => Buffer.concat([der, Buffer.from([0])])));
    rejects("malformed_certificate", kind, undefined, replace((der) => der.subarray(0, -1)));
    rejects("malformed_certificate", kind, undefined, replace(() => Buffer.from("no es un certificado")));
    rejects(
      "malformed_certificate",
      kind,
      undefined,
      replace((der) => Buffer.from(`-----BEGIN CERTIFICATE-----\n${der.toString("base64")}\n-----END CERTIFICATE-----\n`)),
    );
  });

  it("lleva otras extensiones sin que estorben, pero todas en DER", () => {
    const other = seq(oidOf("1.2.3.4"), bool(true), octets("otra"));
    expect(verify(kind, (links) => (at(links, 0).extensions = [other])).attestation.equals(ATTESTATION)).toBe(true);
    // El mismo largo escrito en dos bytes: Node lo lee, y la firma es buena.
    const loose = Buffer.concat([Buffer.from([0x30, 0x81]), other.subarray(1)]);
    for (const i of [0, 1, -2, -1]) rejects("malformed_certificate", kind, (links) => (at(links, i).extensions = [loose]));
  });
});

describe("el plazo de las llaves de fábrica", () => {
  const underGoogleRsa: Case = { roots: (links) => [rootOf(links, true)] };

  it("vencida bajo la raíz RSA de Google vale, y consta", () => {
    for (const i of [0, 1, -2, -1]) {
      expect(verify("factory", (links) => (at(links, i).to = EXPIRED), underGoogleRsa)).toMatchObject({ provisioning: "factory", expired: true });
    }
  });

  it("no cubre a las que se renuevan por internet, ni a las que aún no valen", () => {
    rejects("expired_certificate", "remote", (links) => (at(links, 1).to = EXPIRED), underGoogleRsa);
    rejects("not_yet_valid_certificate", "factory", (links) => (at(links, 1).from = LATER), underGoogleRsa);
  });

  it("no la libra de estar revocada", () => {
    rejects("revoked_certificate", "factory", (links) => (at(links, 1).to = EXPIRED), { ...underGoogleRsa, revoked: revokedList("a0") });
  });
});

describe("la forma de la cadena", () => {
  it("sin certificados, con demasiados o con la raíz sola no vale", () => {
    rejects("unexpected_chain", "factory", undefined, { chain: () => [] });
    rejects("unexpected_chain", "factory", undefined, { chain: (chain) => Array.from({ length: 11 }, () => chain[0] as Buffer) });
    rejects("unexpected_chain", "factory", undefined, { chain: (chain) => chain.slice(-1) });
  });

  it("una llave que se firma a sí misma, como las que nadie atestigua, no acaba en Google", () => {
    rejects("untrusted_root", "factory", (links) => void links.splice(1), { roots: () => [...pinnedRoots()] });
  });

  it("de la raíz tiene que colgar un intermedio de los que usa Google", () => {
    rejects("unexpected_chain", "factory", (links) => (at(links, -2).subject = [["CN", "serialNumber=87f4514475ba0a2b"]]));
    rejects("unexpected_chain", "remote", (links) => (at(links, -2).subject = [["O", "Google LLC"], ["CN", "Droid CA9"]]));
    rejects("unexpected_chain", "remote", (links) => (at(links, -2).subject = [["O", "Otra"], ["CN", "Droid CA2"]]));
  });

  it("se mira antes que las firmas: comprobar las de unos certificados de más puede costar un segundo", () => {
    for (const kind of KINDS) {
      rejects("unexpected_chain", kind, (links) => links.unshift({ ...at(linksOf(kind, ATTESTATION), 0), signer: newKey().privateKey }));
    }
  });

  it("los nombres de una forma no valen con el número de certificados de la otra", () => {
    rejects("unexpected_chain", "factory", (links) => (at(links, -2).subject = [["O", "Google LLC"], ["CN", "Droid CA2"]]));
    rejects("unexpected_chain", "remote", (links) => (at(links, -2).subject = [["serialNumber", "87f4514475ba0a2b"]]));
  });
});
