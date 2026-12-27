/** Las raíces fijadas son las que publicó Google, y ninguna otra. */
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ROOTS_VERSION, parseRoots, pinnedRoots } from "../../src/attest/roots.js";

const bytes = readFileSync(new URL(`../../config/attestation-roots/${ROOTS_VERSION}.json`, import.meta.url));

describe("las raíces de Google", () => {
  it("son tres, y solo de la RSA cuelgan llaves de fábrica que valen vencidas", () => {
    expect(pinnedRoots().map(({ id, expiredFactoryKeys, publicKey }) => [id, publicKey.asymmetricKeyType, expiredFactoryKeys])).toEqual([
      ["google-rsa-4096", "rsa", true],
      ["google-ec-p384", "ec", false],
      ["google-ml-dsa-87", "ml-dsa-87", false],
    ]);
  });

  it("cada una se firma a sí misma", () => {
    for (const pem of JSON.parse(bytes.toString("utf8")) as string[]) {
      const root = new X509Certificate(pem);
      expect(root.verify(root.publicKey), root.subject).toBe(true);
    }
  });

  it("la RSA es la que nombra la documentación de Google para las llaves de fábrica", () => {
    const [rsa] = JSON.parse(bytes.toString("utf8")) as [string];
    expect(new X509Certificate(rsa).subject).toBe("serialNumber=f92009e853b6b045");
  });

  it("un archivo cambiado, aunque sea en un byte, no se usa", () => {
    expect(() => parseRoots(Buffer.concat([bytes, Buffer.from("\n")]))).toThrow("no es el archivo de raíces que espera esta versión");
    expect(() => parseRoots(Buffer.from("[]"))).toThrow("no es el archivo de raíces que espera esta versión");
  });
});
