/** Los vectores publicados del verificador: docs/vectors/raiz-attest-v1.json. */
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RAIZ_APP } from "../../src/attest/policy.js";
import { parseRevocationList } from "../../src/attest/revocation.js";
import { keySha256 } from "../../src/attest/roots.js";
import { type AttestationReport, verifyAttestation } from "../../src/attest/verify.js";
import { CHALLENGE, POCKET, RECIPES, type VectorKey, type buildAttestVectors } from "../helpers/attestVectors.js";

const vectors = JSON.parse(readFileSync(new URL("../../docs/vectors/raiz-attest-v1.json", import.meta.url), "utf8")) as ReturnType<typeof buildAttestVectors>;

const { publicKey } = new X509Certificate(Buffer.from(vectors.root, "base64"));
const TEST_ROOT = { id: "test-root", publicKey, keySha256: keySha256(publicKey), expiredFactoryKeys: true };

const verify = (bundle: string, roots?: [typeof TEST_ROOT]): Promise<AttestationReport> =>
  verifyAttestation(
    Buffer.from(bundle, "base64"),
    { challenge: Buffer.from(vectors.challenge, "hex"), app: vectors.app },
    { now: new Date(vectors.date), revocationList: parseRevocationList(Buffer.from(JSON.stringify(vectors.revocationList))), roots },
  );

const resultsOf = ({ keys }: AttestationReport): VectorKey[] =>
  keys.map(({ result, reasons, warnings, publicKey: attested }) => ({
    result,
    reasons: reasons.map(({ code }) => code),
    warnings: warnings.map(({ code }) => code),
    publicKey: attested,
  }));

describe("docs/vectors/raiz-attest-v1.json", () => {
  it.each(vectors.cases)("[TM-PKT-27] attest_vectors_$name: $why", async ({ bundle, accepted, keys }) => {
    const report = await verify(bundle, [TEST_ROOT]);
    expect(resultsOf(report)).toEqual(keys);
    expect(report).toMatchObject({ accepted, reasons: [] });
  });

  it("con las raíces de Google no vale ninguno: la de los vectores no está fijada", async () => {
    for (const { bundle } of vectors.cases) {
      for (const { result, reasons } of resultsOf(await verify(bundle))) expect([result, reasons]).toEqual(["rejected", ["untrusted_root"]]);
    }
  });

  it("es el que sale de su receta", () => {
    expect(vectors.cases.map(({ name, why, keys }) => ({ name, why, keys }))).toEqual(
      RECIPES.map(({ name, why, keys }) => ({ name, why, keys: keys.map(({ expected }) => expect.objectContaining(expected) as VectorKey) })),
    );
    expect(vectors).toMatchObject({ format: "raiz-attest-vectors/1", app: RAIZ_APP, pocket: POCKET, challenge: CHALLENGE.toString("hex") });
  });

  it("cada motivo por el que se rechaza una llave tiene su caso, salvo un certificado que no se puede leer", () => {
    const seen = new Set(vectors.cases.flatMap(({ keys }) => keys.flatMap(({ reasons }) => reasons)));
    expect([...seen].sort()).toEqual(
      [
        "ambiguous_usage_limit",
        "boot_not_verified",
        "bootloader_unlocked",
        "broken_chain",
        "expired_certificate",
        "key_not_generated_in_hardware",
        "malformed_attestation",
        "misplaced_attestation",
        "missing_attestation",
        "missing_root_of_trust",
        "missing_usage_limit",
        "not_yet_valid_certificate",
        "revoked_certificate",
        "unexpected_chain",
        "untrusted_root",
        "wrong_app",
        "wrong_challenge",
        "wrong_key_type",
        "wrong_purpose",
        "wrong_security_level",
        "wrong_usage_limit",
      ],
    );
  });
});
