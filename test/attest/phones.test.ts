/** Las cadenas de los teléfonos de prueba de RAÍZ, con las raíces de Google. */
import { X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type AppIdentity, RAIZ_APP } from "../../src/attest/policy.js";
import { verifyAttestation } from "../../src/attest/verify.js";
import { revokedList } from "../helpers/attest.js";
import { CAPTURED_AT, type PhoneKey, phoneBundle, phoneOf } from "../helpers/phones.js";

interface Changes {
  challenge?: string;
  app?: AppIdentity;
  date?: string;
  revoked?: string[];
}

describe.each([
  ["moto-g04", "B"],
  ["samsung-tab-s10-fe", "B"],
  ["oppo-cph2759", "A"],
])("%s", (name, level) => {
  const phone = phoneOf(name);
  const { singleUse, unlimited } = phone.keys;
  // El nombre de los tests es el del plan: attest_real_chain_moto_g04…
  const id = name.replaceAll("-", "_");

  const verify = (key: PhoneKey, { challenge = key.challenge, app = phone.app, date, revoked = [] }: Changes = {}) =>
    verifyAttestation(
      phoneBundle(key),
      { challenge: Buffer.from(challenge, "hex"), app },
      { now: date === undefined ? CAPTURED_AT : new Date(date), revocationList: revokedList(...revoked) },
    );

  it(`[TM-PKT-28] attest_real_chain_${id}: su llave de un solo uso es de nivel ${level}`, async () => {
    expect(await verify(singleUse)).toMatchObject({
      accepted: true,
      reasons: [],
      keys: [{ result: level, reasons: [], warnings: [], securityLevel: "TrustedEnvironment", provisioning: "remote", root: "google-ec-p384" }],
    });
  });

  it.each([
    ["una llave sin límite de usos", "missing_usage_limit", unlimited, {}],
    ["la de otro bolsillo", "wrong_challenge", singleUse, { challenge: unlimited.challenge }],
    ["la de una app que no es RAÍZ", "wrong_app", singleUse, { app: RAIZ_APP }],
    ["la misma, cuando sus certificados han vencido", "expired_certificate", singleUse, { date: "2027-02-01T00:00:00Z" }],
    // El teléfono lleva el número de serie de su llave de atestación también en el nombre.
    ["la misma, con su llave de atestación revocada", "revoked_certificate", singleUse, { revoked: [serialInName(singleUse)] }],
  ] as [string, string, PhoneKey, Changes][])(`[TM-PKT-28] attest_real_chain_${id}: rechaza %s`, async (_, code, key, changes) => {
    expect(await verify(key, changes)).toMatchObject({ accepted: false, keys: [{ result: "rejected", reasons: [{ code }] }] });
  });
});

/** El número de serie como lo escribe la lista de Google: en minúsculas y sin ceros delante. */
function serialInName({ chain }: PhoneKey): string {
  const { subject } = new X509Certificate(Buffer.from(chain[1] as string, "base64"));
  return (/^CN=0*([0-9a-f]+)$/m.exec(subject) as RegExpExecArray)[1] as string;
}
