/** El formato de la extensión de la atestación: qué se lee y qué no se admite. */
import { describe, expect, it } from "vitest";
import { type KeyDescription, parseKeyDescription } from "../../src/attest/keyDescription.js";
import { HARDWARE, LIMIT, SOFTWARE, TEST_APP, TEST_CHALLENGE, appId, bool, enumerated, int, keyDescription, octets, rootOfTrust, seq, set, tagged } from "../helpers/attest.js";

const parse = (spec: Parameters<typeof keyDescription>[0] = {}): KeyDescription => parseKeyDescription(keyDescription(spec));
const malformed = expect.objectContaining({ name: "AttestationError", code: "malformed_attestation" }) as Error;

describe("la extensión", () => {
  it("se lee entera", () => {
    expect(parse()).toEqual({
      attestationVersion: 200,
      attestationSecurityLevel: "TrustedEnvironment",
      keyMintVersion: 200,
      keyMintSecurityLevel: "TrustedEnvironment",
      challenge: TEST_CHALLENGE,
      softwareEnforced: { app: { packages: [TEST_APP.package], signingDigests: [TEST_APP.digest] } },
      hardwareEnforced: {
        purpose: [2],
        origin: 0,
        usageCountLimit: 1,
        rootOfTrust: { deviceLocked: true, verifiedBootState: "Verified" },
      },
    });
  });

  it("distingue el nivel de la atestación del de la llave", () => {
    expect(parse({ level: 1, keyMintLevel: 2 })).toMatchObject({ attestationSecurityLevel: "TrustedEnvironment", keyMintSecurityLevel: "StrongBox" });
    expect(parse({ level: 0, keyMintLevel: 1 })).toMatchObject({ attestationSecurityLevel: "Software", keyMintSecurityLevel: "TrustedEnvironment" });
  });

  it("cada lista guarda lo suyo: el límite del sistema no pasa por el del hardware", () => {
    const { softwareEnforced, hardwareEnforced } = parse({ hardware: HARDWARE, software: [...LIMIT, ...SOFTWARE] });
    expect(softwareEnforced.usageCountLimit).toBe(1);
    expect(hardwareEnforced.usageCountLimit).toBeUndefined();
  });

  it("admite etiquetas que no conoce y otro orden", () => {
    const { hardwareEnforced } = parse({ hardware: [[999, octets("nueva")], ...LIMIT, ...[...HARDWARE].reverse()] });
    expect(hardwareEnforced).toMatchObject({ usageCountLimit: 1, origin: 0 });
  });

  it.each([
    ["una etiqueta repetida", { hardware: [...HARDWARE, ...LIMIT, ...LIMIT] }],
    ["una etiqueta desconocida repetida", { software: [...SOFTWARE, [999, int(1)], [999, int(1)]] }],
    ["un límite que no es un entero", { hardware: [...HARDWARE, [405, octets("1")]] }],
    ["un límite con dos valores", { hardware: [...HARDWARE, [405, Buffer.concat([int(1), int(1)])]] }],
    ["un límite vacío", { hardware: [...HARDWARE, [405, Buffer.alloc(0)]] }],
    ["un propósito que no es una lista", { hardware: [[1, int(2)]] }],
    ["un arranque al que le faltan campos", { hardware: [[704, seq(octets("clave"), bool(true))]] }],
    ["un arranque con campos de más", { hardware: [[704, seq(octets("clave"), bool(true), enumerated(0), octets(""), octets(""))]] }],
    ["un estado de arranque que no existe", { hardware: [[704, rootOfTrust(true, 4)]] }],
    ["un nivel de seguridad que no existe", { level: 3 }],
    ["una app a la que le faltan las firmas", { software: [[709, octets(seq(set(seq(octets("com.raiz.app"), int(1)))))]] }],
    ["una app sin envolver", { software: [[709, seq(set(), set())]] }],
    ["un paquete sin versión", { software: [[709, octets(seq(set(seq(octets("com.raiz.app"))), set()))]] }],
    ["un paquete con una versión que no es un número", { software: [[709, octets(seq(set(seq(octets("com.raiz.app"), octets("1"))), set()))]] }],
    ["un nombre de paquete que no es UTF-8", { software: [[709, octets(seq(set(seq(octets(Buffer.from([0xff])), int(1))), set()))]] }],
    ["bytes detrás de la app", { software: [[709, octets(Buffer.concat([seq(set(), set()), Buffer.from([0])]))]] }],
  ] as [string, Parameters<typeof keyDescription>[0]][])("rechaza %s", (_, spec) => {
    expect(() => parse(spec)).toThrow(malformed);
  });

  it("rechaza una lista con algo que no es una etiqueta", () => {
    const fields = [int(200), enumerated(1), int(200), enumerated(1), octets(TEST_CHALLENGE), octets("")];
    expect(() => parseKeyDescription(seq(...fields, seq(), seq(int(1))))).toThrow(malformed);
    expect(parseKeyDescription(seq(...fields, seq(), seq(tagged(405, int(1))))).hardwareEnforced.usageCountLimit).toBe(1);
  });

  it("rechaza lo que no son ocho campos, lo que trae bytes detrás y lo vacío", () => {
    const good = keyDescription();
    const fields = (uniqueId: Buffer): Buffer[] => [int(200), enumerated(1), int(200), enumerated(1), octets(TEST_CHALLENGE), uniqueId, seq(), seq()];
    expect(parseKeyDescription(seq(...fields(octets(""))))).toMatchObject({ attestationVersion: 200 });
    for (const bytes of [
      Buffer.alloc(0),
      Buffer.concat([good, Buffer.from([0])]),
      good.subarray(0, -1),
      seq(...fields(octets("")).slice(0, 7)),
      seq(...fields(octets("")), int(1)),
      seq(...fields(int(1))),
    ]) {
      expect(() => parseKeyDescription(bytes)).toThrow(malformed);
    }
  });

  it("un nombre de paquete con una marca invisible delante no es el mismo nombre", () => {
    const app = parse({ software: [[709, appId([`\ufeff${TEST_APP.package}`], [TEST_APP.digest])]] }).softwareEnforced.app;
    expect(app?.packages).toEqual([`\ufeff${TEST_APP.package}`]);
  });

  it("lee una app con varios paquetes: decidir qué hacer con ella no es cosa del lector", () => {
    const app = appId(["com.raiz.app", "com.otra"], [TEST_APP.digest, "cd".repeat(32)]);
    expect(parse({ software: [[709, app]] }).softwareEnforced.app).toEqual({
      packages: ["com.raiz.app", "com.otra"],
      signingDigests: [TEST_APP.digest, "cd".repeat(32)],
    });
  });
});
