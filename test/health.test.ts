/**
 * La forma completa de `GET /v1/health` con cada esquema del archivo de
 * despliegue. Los nombres de los campos van escritos a mano, no salen del
 * tipo: si un cambio quita, renombra o añade un campo, uno de estos dos tests
 * lo dice. Los valores salen del archivo de despliegue del test, no de la
 * configuración ya leída, salvo los que solo existen en ella (la versión).
 */
import { readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { makeApp as makeTestApp, testConfig, testEnv, testSigner, withoutVaultFlag } from "./helpers/app.js";
import { deploymentV2, newContract, writeDeployments } from "./helpers/deployments.js";
import { pocketDeployment, writePocketDeployment } from "./helpers/pocket.js";

/** La app con el entorno de test tal cual lo dejaría quien no declara la bóveda: con su valor por defecto. */
const makeApp = (deps: { env?: Record<string, string> } = {}) =>
  makeTestApp({ config: loadConfig(withoutVaultFlag(testEnv(deps.env))).config });

/** Los cupos por defecto: no dependen del esquema. */
const LIMITS = {
  faucetPerAddressMinutes: 10,
  faucetDaily: 50,
  registerDaily: 20,
  mintDaily: 20,
  vaultDaily: 20,
  faucetPerIpDaily: 10,
  registerPerIpDaily: 10,
  vaultPerIpDaily: 20,
  redeemFailuresPerIpPerHour: 10,
};

describe("GET /v1/health, con cada esquema del archivo de despliegue", () => {
  it("esquema 1 (v1): lo de la 0.4.0, igual, y además el esquema, la cuenta firmante (el admin), el activo y blendPool", async () => {
    const file = JSON.parse(readFileSync(testEnv().DEPLOYMENTS_FILE ?? "", "utf8")) as Record<string, string>;
    const admin = file["admin"] ?? "";
    const app = await makeApp();

    const res = await app.inject({ method: "GET", url: "/v1/health" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      network: "testnet",
      deploymentsSchema: 1,
      protocolVersion: 28,
      protocolVerified: true,
      admin,
      signerAccount: admin,
      signer: testSigner.publicKey(),
      signerAuthorized: true,
      contracts: {
        pool: file["pool"],
        governance: file["governance"],
        treasury: file["treasury"],
        rewards: file["rewards"],
        yield_adapter: file["yield_adapter"],
        usdc_sac: file["usdc_sac"],
      },
      asset: { contract: file["usdc_sac"], code: "USDC", issuer: file["usdc_issuer"] },
      blendPool: file["blend_pool"],
      faucet: {
        enabled: true,
        amountStroops: "200000000",
        signerAssetStroops: "3412750000",
        adminUsdcStroops: "3412750000",
        remainingToday: 50,
      },
      limits: LIMITS,
      // La bóveda, apagada por defecto desde la 0.5.0 (VAULT_ENDPOINTS_ENABLED).
      vaultEndpoints: false,
      queue: { pending: 0 },
      jobs: { inFlight: 0, needsReview: 0 },
      invites: { enabled: false, audience: `testnet:${admin}`, rejected: { malformed: 0, unknown: 0 } },
      audit: { count: 0, head: null },
      events: { enabled: true, throughLedger: null, gaps: 0 },
      version: testConfig().version,
      uptimeSeconds: expect.any(Number),
    });
  });

  it("esquema 1 sin blend_pool, que en v1 es opcional: blendPool sale como null, no desaparece", async () => {
    const { blend_pool: _blend, ...file } = JSON.parse(readFileSync(testEnv().DEPLOYMENTS_FILE ?? "", "utf8")) as Record<string, string>;
    const app = await makeApp({ env: { DEPLOYMENTS_FILE: writeDeployments(file) } });

    const res = await app.inject({ method: "GET", url: "/v1/health" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveProperty("blendPool", null);
  });

  it("esquema 2 (v2): firma por el operador, el admin solo se informa, cinco contratos, el activo, blendPool y el tag; sin el nombre viejo del saldo", async () => {
    const v2 = deploymentV2();
    const env = { DEPLOYMENTS_FILE: writeDeployments(v2.json), RELAYER_SIGNER_SECRET: v2.operator.secret() };
    const app = await makeApp({ env });

    const res = await app.inject({ method: "GET", url: "/v1/health" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      network: "testnet",
      deploymentsSchema: 2,
      release: "v0.5.0-alpha.1",
      protocolVersion: 28,
      protocolVerified: true,
      admin: v2.json.admin,
      signerAccount: v2.json.operator,
      signer: v2.operator.publicKey(),
      signerAuthorized: true,
      contracts: {
        pool: v2.json.contracts.pool.id,
        governance: v2.json.contracts.governance.id,
        treasury: v2.json.contracts.treasury.id,
        rewards: v2.json.contracts.rewards.id,
        yield_adapter: v2.json.contracts.yield_adapter.id,
      },
      asset: { contract: v2.json.asset.contract, code: "USDC", issuer: v2.json.asset.issuer },
      blendPool: v2.json.blendPool,
      // El pago diferido, apagado: falta POCKET_DEPLOYMENT_FILE.
      pocket: null,
      faucet: {
        enabled: true,
        amountStroops: "200000000",
        signerAssetStroops: "3412750000",
        remainingToday: 50,
      },
      limits: LIMITS,
      vaultEndpoints: false,
      queue: { pending: 0 },
      jobs: { inFlight: 0, needsReview: 0 },
      invites: { enabled: false, audience: `testnet:${v2.json.operator}`, rejected: { malformed: 0, unknown: 0 } },
      audit: { count: 0, head: null },
      // Las fuentes de v2 todavía no han leído nada: sin horizonte y sin huecos.
      events: { enabled: true, throughLedger: null, gaps: 0 },
      version: testConfig(env).version,
      uptimeSeconds: expect.any(Number),
    });
  });

  it("con el pago diferido dice qué contrato es y con qué clave se firman los recibos, que puede faltar", async () => {
    const v2 = deploymentV2();
    const contract = newContract();
    const receipts = Keypair.random();
    const env = { DEPLOYMENTS_FILE: writeDeployments(v2.json), POCKET_DEPLOYMENT_FILE: writePocketDeployment(pocketDeployment(v2.json, contract)) };
    for (const [extra, receiptKey] of [
      [{}, null],
      [{ RECEIPT_SIGNING_SECRET: receipts.secret() }, receipts.publicKey()],
    ] as const) {
      const app = await makeApp({ env: { ...env, ...extra } });
      const res = await app.inject({ method: "GET", url: "/v1/health" });
      expect(res.json()).toHaveProperty("pocket", { contract, receiptKey });
      expect(res.body).not.toContain(receipts.secret());
    }
  });
});
