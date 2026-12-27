/**
 * El lector propio, contra el de Google: las mismas cadenas de teléfonos reales
 * tienen que dar lo mismo. De dónde salen está en
 * test/fixtures/attest/google/README.md.
 */
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type VerifiedChain, verifyChain } from "../../src/attest/chain.js";
import { type AuthorizationList, type KeyDescription, parseKeyDescription } from "../../src/attest/keyDescription.js";
import { pinnedRoots } from "../../src/attest/roots.js";
import { revokedList } from "../helpers/attest.js";

const read = (path: string): string => readFileSync(new URL(`../fixtures/attest/google/${path}`, import.meta.url), "utf8");

function chainOf(name: string): Buffer[] {
  const pems = read(`${name}.pem`).match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? [];
  return pems.map((pem) => new X509Certificate(pem).raw);
}

const verify = (name: string, date: string): VerifiedChain =>
  verifyChain(chainOf(name), { roots: pinnedRoots(), revoked: revokedList(), now: new Date(date) });

// ── Lo que espera Google, con los nombres de aquí ───────────────────────────

interface GoogleList {
  purposes?: string[];
  usageCountLimit?: string;
  origin?: string;
  rootOfTrust?: { deviceLocked: boolean; verifiedBootState: string };
  attestationApplicationId?: { packages: { name: string }[]; signatures: string[] };
}
interface GoogleDescription {
  attestationVersion: string;
  attestationSecurityLevel: string;
  keyMintVersion: string;
  keyMintSecurityLevel: string;
  attestationChallenge: string;
  softwareEnforced: GoogleList;
  hardwareEnforced: GoogleList;
}

/** `TRUSTED_ENVIRONMENT` → `TrustedEnvironment`. */
const pascal = (name: string): string => name.toLowerCase().replace(/(?:^|_)(.)/g, (_, first: string) => first.toUpperCase());
const ORIGINS = ["GENERATED", "DERIVED", "IMPORTED"];
const hex = (base64: string): string => Buffer.from(base64, "base64").toString("hex");
const number = (text: string | undefined): number | undefined => (text === undefined ? undefined : Number(text));

function listOf(google: GoogleList): AuthorizationList {
  const { rootOfTrust: root, attestationApplicationId: app } = google;
  return {
    purpose: google.purposes?.map(Number),
    usageCountLimit: number(google.usageCountLimit),
    origin: google.origin === undefined ? undefined : ORIGINS.indexOf(google.origin),
    rootOfTrust: root && { deviceLocked: root.deviceLocked, verifiedBootState: pascal(root.verifiedBootState) as "Verified" },
    app: app && { packages: app.packages.map(({ name }) => name), signingDigests: app.signatures.map(hex) },
  };
}

function expectedOf(name: string): KeyDescription {
  const google = JSON.parse(read(`${name}.json`)) as GoogleDescription;
  return {
    attestationVersion: Number(google.attestationVersion),
    attestationSecurityLevel: pascal(google.attestationSecurityLevel) as KeyDescription["attestationSecurityLevel"],
    keyMintVersion: Number(google.keyMintVersion),
    keyMintSecurityLevel: pascal(google.keyMintSecurityLevel) as KeyDescription["keyMintSecurityLevel"],
    challenge: Buffer.from(google.attestationChallenge, "base64"),
    softwareEnforced: listOf(google.softwareEnforced),
    hardwareEnforced: listOf(google.hardwareEnforced),
  };
}

describe("cadenas reales de otros teléfonos", () => {
  it.each([
    ["walleye/sdk27/TEE_EC_NONE", "2018-01-01", "factory", "google-rsa-4096"],
    ["blueline/sdk28/SB_RSA_NONE", "2019-01-01", "factory", "google-rsa-4096"],
    ["sony-xperia10-iii/sdk33/TEE_EC", "2023-01-01", "factory", "google-rsa-4096"],
    ["akita/sdk34/TEE_EC_NONE", "2024-09-20", "remote", "google-rsa-4096"],
    ["caiman/sdk36/SB_EC_RKP", "2025-09-26", "remote", "google-rsa-4096"],
    ["tegu/sdk37/TEE_MAX_USAGE_COUNT", "2026-07-10", "remote", "google-ec-p384"],
    ["tokay/sdk37/TEE_MLDSA_FACTORY", "2026-12-26", "factory", "google-rsa-4096"],
    ["tokay/sdk37/TEE_MLDSA_RKP", "2026-05-01", "remote", "google-ec-p384"],
  ])("%s: la cadena vale el %s y dice lo mismo que en el verificador de Google", (name, date, provisioning, root) => {
    const chain = verify(name, date);
    expect(chain).toMatchObject({ provisioning, root: { id: root }, expired: false });
    expect(parseKeyDescription(chain.attestation)).toEqual(expectedOf(name));
  });

  it("una llave de fábrica vencida vale, y consta que ha vencido", () => {
    expect(verify("sony-xperia10-iii/sdk33/TEE_EC", "2026-12-26")).toMatchObject({ provisioning: "factory", expired: true });
  });

  it("una renovable vencida no vale, aunque acabe en la misma raíz", () => {
    expect(() => verify("akita/sdk34/TEE_EC_NONE", "2026-12-26")).toThrow(expect.objectContaining({ code: "expired_certificate" }));
  });

  it("un teléfono que atestigua por software acaba en una raíz cuya clave conoce cualquiera: no vale", () => {
    expect(() => verify("marlin/sdk29/TEE_EC_NONE", "2020-01-01")).toThrow(expect.objectContaining({ code: "untrusted_root" }));
  });

  it("un teléfono escribe TRUE como 01 en vez de ff, y se entiende igual", () => {
    const { attestation } = verify("invalid/malformed_rot_device_locked", "2026-12-26");
    expect(attestation.includes(Buffer.from("010101", "hex"))).toBe(true);
    expect(parseKeyDescription(attestation).hardwareEnforced.rootOfTrust).toEqual({ deviceLocked: true, verifiedBootState: "Verified" });
  });
});
