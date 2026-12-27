/** El paquete de atestación y el reto, contra los vectores que comparten el contrato y la app. */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { attestationChallenge, readBundle } from "../../src/attest/bundle.js";
import { pocketRefBytes } from "../../src/pockets/ref.js";
import { bundleOf } from "../helpers/attest.js";
import { POCKET_VECTORS } from "../helpers/pocketVectors.js";

const { pocket, attestation } = POCKET_VECTORS;
const bytes = Buffer.from(attestation.bundle.bytes, "hex");

describe("los vectores del contrato", () => {
  it("el reto liga las llaves a su bolsillo", () => {
    expect(attestationChallenge(pocketRefBytes({ ...pocket, pocketId: Buffer.from(pocket.pocketId, "hex") })).toString("hex")).toBe(attestation.challenge);
  });

  it("el paquete se lee, y su SHA-256 es el que guarda el bolsillo", () => {
    expect(readBundle(bytes).map((chain) => chain.map((certificate) => certificate.toString("hex")))).toEqual(attestation.bundle.chains);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(attestation.bundle.sha256);
  });
});

describe("un paquete mal hecho", () => {
  const malformed = expect.objectContaining({ name: "AttestationError", code: "malformed_bundle" }) as Error;
  const chain = [Buffer.from("cert")];

  it("se rechaza cortado por cualquier sitio, y con bytes de más", () => {
    for (let length = 0; length < bytes.length; length++) expect(() => readBundle(bytes.subarray(0, length))).toThrow(malformed);
    expect(() => readBundle(Buffer.concat([bytes, Buffer.from([0])]))).toThrow(malformed);
  });

  it("se rechaza con otro dominio", () => {
    const other = Buffer.from(bytes);
    other[20] = "2".charCodeAt(0);
    expect(() => readBundle(other)).toThrow(malformed);
  });

  it("tiene de 1 a 16 llaves", () => {
    expect(() => readBundle(bundleOf([]))).toThrow(malformed);
    expect(readBundle(bundleOf(Array.from({ length: 16 }, () => chain)))).toHaveLength(16);
    expect(() => readBundle(bundleOf(Array.from({ length: 17 }, () => chain)))).toThrow(malformed);
  });

  it("un número enorme no hace trabajar de más", () => {
    const huge = Buffer.from(bytes);
    huge.writeUInt32BE(0xffffffff, 25); // los certificados de la primera cadena
    expect(() => readBundle(huge)).toThrow(malformed);
  });
});
