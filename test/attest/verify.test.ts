/** El informe del verificador: qué trae, y qué pasa si falta algo para verificar. */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { REVOCATION_LIST_URL } from "../../src/attest/revocation.js";
import { type VerifyOptions, verifyAttestation } from "../../src/attest/verify.js";
import { type Link, TEST_APP, TEST_CHALLENGE, TEST_NOW, appId, bundleOf, issue, keyDescription, linksOf, pointOf, rootOf } from "../helpers/attest.js";

const links = linksOf("remote", keyDescription());
const bundle = bundleOf([issue(links), issue(links)]);
const EXPECTED = { challenge: TEST_CHALLENGE, app: { packageName: TEST_APP.package, signingDigest: TEST_APP.digest } };
const LIST = JSON.stringify({ entries: { a1b2: { status: "REVOKED", reason: "KEY_COMPROMISE" } } });

/** Verifica con una lista servida por un `fetch` falso, y cuenta las descargas. */
async function verify(body: string | undefined, options: Partial<VerifyOptions> & { bundle?: Uint8Array } = {}) {
  const urls: string[] = [];
  const fake = (async (url: string) => {
    urls.push(url);
    if (body === undefined) throw new TypeError("fetch failed");
    return new Response(body);
  }) as typeof fetch;
  const report = await verifyAttestation(options.bundle ?? bundle, EXPECTED, { now: TEST_NOW, roots: [rootOf(links)], fetch: fake, ...options });
  return { report, urls };
}

describe("el informe", () => {
  it("dice qué se verificó, con qué y cuándo", async () => {
    const { report, urls } = await verify(LIST);
    const publicKey = pointOf((links[0] as Link).key.publicKey);
    expect(urls).toEqual([REVOCATION_LIST_URL]);
    expect(JSON.parse(JSON.stringify(report))).toEqual({
      format: "raiz-attest/1",
      accepted: true,
      reasons: [],
      keys: [0, 1].map((index) => ({
        index,
        result: "A",
        reasons: [],
        warnings: [],
        publicKey,
        securityLevel: "TrustedEnvironment",
        provisioning: "remote",
        root: "test-root",
      })),
      bundleSha256: createHash("sha256").update(bundle).digest("hex"),
      challenge: TEST_CHALLENGE.toString("hex"),
      app: EXPECTED.app,
      date: "2027-01-04T12:00:00.000Z",
      roots: "google-2026-12-26",
      revocationList: { sha256: createHash("sha256").update(LIST).digest("hex"), size: 1 },
    });
  });

  it("sin la lista de revocación no acepta nada, y dice por qué", async () => {
    for (const body of [undefined, "<html>", "{}"]) {
      const { report } = await verify(body);
      expect(report).toMatchObject({ accepted: false, keys: [], reasons: [{ code: "revocation_list_unavailable" }], revocationList: null });
    }
  });

  it("el nombre de la app que cita no puede escribir en la terminal", async () => {
    const forged = linksOf("remote", keyDescription({ software: [[709, appId(["\r\nEl bolsillo puede recibir recibos.\u001b[8m"], [TEST_APP.digest])]] }));
    const { report } = await verify(LIST, { bundle: bundleOf([issue(forged)]), roots: [rootOf(forged)] });
    const [reason] = report.keys[0]?.reasons ?? [];
    expect(reason?.code).toBe("wrong_app");
    expect(reason?.message).toContain("la creó \\u{d}\\u{a}El bolsillo puede recibir recibos.\\u{1b}[8m, con la firma");
    expect(reason?.message).not.toMatch(/\p{C}/u);
  });

  it("un paquete que no se entiende se rechaza sin descargar nada", async () => {
    const { report, urls } = await verify(LIST, { bundle: Buffer.from("no es un paquete") });
    expect(report).toMatchObject({ accepted: false, keys: [], reasons: [{ code: "malformed_bundle" }], revocationList: null });
    expect(urls).toEqual([]);
  });

  it("de una llave rechazada por lo que declara se cuenta lo que sí se comprobó", async () => {
    const mixed = linksOf("remote", keyDescription({ keyMintLevel: 0 }));
    const { report } = await verify(LIST, { bundle: bundleOf([issue(mixed)]), roots: [rootOf(mixed)] });
    expect(report.keys).toMatchObject([
      {
        result: "rejected",
        reasons: [{ code: "wrong_security_level" }],
        publicKey: pointOf((mixed[0] as Link).key.publicKey),
        securityLevel: "TrustedEnvironment",
        provisioning: "remote",
        root: "test-root",
      },
    ]);
  });

  it("un fallo del programa no se hace pasar por un rechazo", async () => {
    const options = { now: TEST_NOW, roots: [rootOf(links)], fetch: (async () => new Response(LIST)) as typeof fetch };
    await expect(verifyAttestation(bundle, { challenge: TEST_CHALLENGE } as unknown as typeof EXPECTED, options)).rejects.toThrow(TypeError);
  });

  it("una llave rechazada rechaza el bolsillo, y las demás conservan su resultado", async () => {
    const [good, bad] = [issue(links), issue(links).slice(1)];
    const { report } = await verify(LIST, { bundle: bundleOf([good, bad]) });
    expect(report.accepted).toBe(false);
    expect(report.keys.map(({ index, result }) => [index, result])).toEqual([
      [0, "A"],
      [1, "rejected"],
    ]);
    expect(report.keys[1]).toMatchObject({ publicKey: null, securityLevel: null, provisioning: null, root: null });
  });
});
