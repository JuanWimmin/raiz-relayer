/**
 * Integración REAL contra Stellar testnet. Solo corre con RELAYER_IT=1 y una
 * configuración válida en el entorno (RELAYER_SIGNER_SECRET = la clave con la
 * que firma el relayer, un firmante vigente de la cuenta firmante, que con el
 * despliegue v1 es `deployments.admin`; RELAYER_ADMIN_SECRET, su nombre hasta
 * la 0.4.0, también vale; NETWORK=testnet). Sin API key: desde la 0.3.0 los
 * POST no llevan credenciales.
 *
 *   RELAYER_IT=1 RELAYER_SIGNER_SECRET=$(stellar keys show raiz-admin-signer) \
 *   npx vitest run test/integration
 *
 * Mueve USDC de verdad (de testnet) desde la cuenta admin: 1 faucet de 20 USDC
 * a una G… fresca y, solo si se define RELAYER_IT_SMART_ACCOUNT (un C…
 * DESPLEGADO en testnet), otro a esa smart account vía SAC. Un C… aleatorio ya
 * no recibe nada: el relayer exige que el contrato exista (404 si no).
 * Escribe los hashes en RELAYER_IT_OUT (o <tmpdir>/raiz-relayer-it.json) para
 * la evidencia del SOW (D1).
 *
 * La credencial de residente se emite canjeando una invitación (0.4.0). El test
 * crea su propia llave de operador, que vive solo en la memoria de este
 * proceso, y emite los códigos por la API firmada, como haría el CLI.
 */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Asset,
  Horizon,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import type { Response as InjectResponse } from "light-my-request";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig, type Config } from "../../src/config.js";
import { generateInviteCode, hashInviteCode } from "../../src/invites/code.js";
import { createLogger } from "../../src/logger.js";
import { operatorAudience, signOperatorRequest } from "../../src/operator/auth.js";
import { memoryState } from "../../src/state.js";
import { createStellarService } from "../../src/stellar/service.js";
import { verifySignerAuthority } from "../../src/stellar/signer.js";

const IT = process.env.RELAYER_IT === "1";
const describeIt = IT ? describe : describe.skip;

/** Barrio "Centro Histórico" del seed (scripts/seed_testnet.sh). */
const BARRIO_CENTRO = "ce47120000000000000000000000000000000000000000000000000000000001";

/**
 * C… desplegado de verdad (smart account) para el faucet vía SAC. Sin él, el
 * caso positivo se salta: no hay forma de que un C… inventado pase el
 * preflight de existencia, y desplegar una smart account no es cosa de este test.
 */
const SMART_ACCOUNT = process.env.RELAYER_IT_SMART_ACCOUNT;
const itWithSmartAccount = SMART_ACCOUNT ? it : it.skip;

interface Evidence {
  ranAt: string;
  network: string;
  /** La cuenta admin (origen de las transacciones). */
  admin: string;
  /** La clave pública con la que firmó el relayer (la maestra o un firmante de la cuenta). */
  signer: string;
  txs: Record<string, { txHash: string; ledger: number; expert: string }>;
  checks: Record<string, string>;
}

describeIt("relayer contra testnet (RELAYER_IT=1)", () => {
  let app: FastifyInstance;
  let config: Config;
  let horizon: Horizon.Server;
  const evidence: Evidence = { ranAt: new Date().toISOString(), network: "testnet", admin: "", signer: "", txs: {}, checks: {} };

  // Cuentas de prueba frescas (no se persisten: cada run usa unas nuevas).
  const residentKp = Keypair.random(); // G… que recibe faucet + soulbound
  const merchantKp = Keypair.random(); // G… que se registra como comercio (no necesita fondos)
  const missingContract = StrKey.encodeContract(randomBytes(32)); // C… válido como strkey pero sin desplegar
  // Llave de operador de este run: solo existe aquí.
  const operatorKp = Keypair.random();
  const OPERATOR_KEY_ID = "op-it";

  const post = async (url: string, body: unknown, headers: Record<string, string> = {}): Promise<InjectResponse> =>
    app.inject({ method: "POST", url, payload: body as Record<string, unknown>, headers });

  /** Emite un código para ese territorio por la API del operador y lo devuelve. Al relayer solo llega su hash. */
  const issueInvite = async (territoryId: string): Promise<string> => {
    const code = generateInviteCode();
    const path = "/v1/operator/invites";
    const raw = JSON.stringify({ territoryId, expiresAt: Math.floor(Date.now() / 1000) + 3_600, codeHashes: [hashInviteCode(code).toString("hex")] });
    const signed = signOperatorRequest(operatorKp, {
      keyId: OPERATOR_KEY_ID,
      audience: operatorAudience(config.network, config.signerAccount),
      method: "POST",
      path,
      body: Buffer.from(raw, "utf8"),
    });
    const res = await app.inject({ method: "POST", url: path, headers: { ...signed, "content-type": "application/json" }, payload: raw });
    expect(res.statusCode, res.body).toBe(200);
    return code;
  };

  const expert = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
  const record = (name: string, body: { txHash: string; ledger: number }) => {
    evidence.txs[name] = { txHash: body.txHash, ledger: body.ledger, expert: expert(body.txHash) };
  };

  beforeAll(async () => {
    const loaded = loadConfig(process.env);
    config = loaded.config;
    evidence.admin = config.signerAccount;
    evidence.signer = config.signerPublicKey;
    const logger = createLogger(process.env.LOG_LEVEL ?? "warn");
    const service = createStellarService({ config, signerKeypair: loaded.signerKeypair, logger });
    const state = memoryState();
    state.operatorKeys.sync([{ id: OPERATOR_KEY_ID, publicKey: operatorKp.publicKey(), purpose: "invites", status: "active" }]);
    app = await buildApp({ config, service, logger, state });
    horizon = new Horizon.Server(config.horizonUrl);

    // friendbot para el residente (XLM de reserva para la trustline)
    const fb = await fetch(`https://friendbot.stellar.org/?addr=${residentKp.publicKey()}`);
    if (!fb.ok) throw new Error(`friendbot ${fb.status}`);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    const out = process.env.RELAYER_IT_OUT ?? join(tmpdir(), "raiz-relayer-it.json");
    writeFileSync(out, JSON.stringify(evidence, null, 2));
    // eslint-disable-next-line no-console
    console.log(`\n[IT] evidencia escrita en ${out}\n${JSON.stringify(evidence, null, 2)}`);
  });

  it("la clave configurada puede firmar por la cuenta admin (misma verificación on-chain que hace el arranque)", async () => {
    // Contra el Horizon real: si esto falla, todo lo demás daría 502 UNAUTHORIZED_ADMIN.
    const authority = await verifySignerAuthority(horizon, config);
    expect(authority, JSON.stringify(authority)).toMatchObject({ status: "authorized" });
    evidence.checks.signerAuthority = JSON.stringify(authority);
  });

  it("GET /v1/health responde 200 con los contratos del deploy vigente", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.network).toBe("testnet");
    expect(body.admin).toBe(config.adminAccount);
    expect(body.signer).toBe(config.signerPublicKey);
    expect(body.signerAuthorized).toBe(true);
    expect(body.contracts.pool).toBe(config.contracts.pool);
    expect(body.contracts.usdc_sac).toBe(config.contracts.usdc_sac);
    expect(body.faucet.enabled).toBe(true);
    evidence.checks.health =
      `protocolVersion=${body.protocolVersion} adminUsdcStroops=${body.faucet.adminUsdcStroops} ` +
      `signerAuthorized=${String(body.signerAuthorized)}`;
  });

  it("faucet a una G… inexistente → 404 ACCOUNT_NOT_FOUND", async () => {
    const res = await post("/v1/faucet", { address: Keypair.random().publicKey() });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("ACCOUNT_NOT_FOUND");
    evidence.checks.accountNotFound = "404 ACCOUNT_NOT_FOUND";
  });

  it("faucet a una G… sin trustline → 422 NO_TRUSTLINE", async () => {
    const res = await post("/v1/faucet", { address: residentKp.publicKey() });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("NO_TRUSTLINE");
    evidence.checks.noTrustline = "422 NO_TRUSTLINE";
  });

  it("con trustline: faucet a G… → 200 (payment clásico) y el balance sube 20 USDC", async () => {
    // Trustline firmada por el propio residente (como hace la app antes del faucet).
    const source = await horizon.loadAccount(residentKp.publicKey());
    const usdc = new Asset("USDC", config.asset.issuer);
    const tx = new TransactionBuilder(source, { fee: "1000", networkPassphrase: config.networkPassphrase })
      .addOperation(Operation.changeTrust({ asset: usdc }))
      .setTimeout(60)
      .build();
    tx.sign(residentKp);
    await horizon.submitTransaction(tx);

    const res = await post("/v1/faucet", { address: residentKp.publicKey() });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.method).toBe("payment");
    expect(body.amountStroops).toBe(config.faucetAmountStroops.toString());
    expect(body.txHash).toMatch(/^[0-9a-f]{64}$/);
    record("faucet_G_payment", body);

    const after = await horizon.loadAccount(residentKp.publicKey());
    const line = after.balances.find((b) => "asset_code" in b && b.asset_code === "USDC" && b.asset_issuer === config.asset.issuer);
    expect(line?.balance).toBe("20.0000000");
  }, 180_000);

  it("faucet repetido a la misma G… en <10 min → 429 RATE_LIMITED con Retry-After", async () => {
    const res = await post("/v1/faucet", { address: residentKp.publicKey() });
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe("RATE_LIMITED");
    expect(res.headers["retry-after"]).toBeDefined();
    evidence.checks.rateLimited = `429 retry-after=${String(res.headers["retry-after"])}`;
  });

  it("faucet a un C… sin desplegar → 404 ACCOUNT_NOT_FOUND (no se quema USDC en direcciones inventadas)", async () => {
    const res = await post("/v1/faucet", { address: missingContract });
    expect(res.statusCode, res.body).toBe(404);
    const body = res.json();
    expect(body.error.code).toBe("ACCOUNT_NOT_FOUND");
    expect(body.error.message).toContain("smart account");
    evidence.checks.contractNotFound = "404 ACCOUNT_NOT_FOUND";
  }, 60_000);

  itWithSmartAccount(
    "faucet a un C… desplegado (RELAYER_IT_SMART_ACCOUNT) → 200 (SAC transfer) — SKIP si la variable no está definida",
    async () => {
      const res = await post("/v1/faucet", { address: SMART_ACCOUNT });
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json();
      expect(body.ok).toBe(true);
      expect(body.method).toBe("sac_transfer");
      expect(body.txHash).toMatch(/^[0-9a-f]{64}$/);
      record("faucet_C_sac_transfer", body);
    },
    180_000,
  );

  it("mint-resident ya no emite credenciales: 403 INVITE_REQUIRED, sin tocar la red", async () => {
    const res = await post("/v1/mint-resident", { address: residentKp.publicKey(), barrioId: BARRIO_CENTRO });
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().error.code).toBe("INVITE_REQUIRED");
    evidence.checks.mintResidentClosed = "403 INVITE_REQUIRED";
  });

  it("canje de una invitación → 200 (Governance.mint_resident); repetido → lo mismo; otro código para esa dirección → 409 ALREADY_RESIDENT", async () => {
    const code = await issueInvite(BARRIO_CENTRO);
    const res = await post("/v1/invites/redeem", { code, address: residentKp.publicKey() });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.territoryId).toBe(BARRIO_CENTRO);
    expect(body.txHash).toMatch(/^[0-9a-f]{64}$/);
    record("redeem_invite_mint_resident", body);

    // El mismo código y la misma dirección: el resultado guardado, sin otra transacción.
    const same = await post("/v1/invites/redeem", { code, address: residentKp.publicKey() });
    expect(same.statusCode, same.body).toBe(200);
    expect(same.json()).toEqual(body);
    // Ese código, para otra dirección: ya está canjeado.
    const taken = await post("/v1/invites/redeem", { code, address: Keypair.random().publicKey() });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error.code).toBe("INVITE_ALREADY_REDEEMED");
    evidence.checks.inviteAlreadyRedeemed = "409 INVITE_ALREADY_REDEEMED";

    // Otro código para quien ya es residente: lo dice la lectura previa, y el código no se gasta.
    const second = await issueInvite(BARRIO_CENTRO);
    const again = await post("/v1/invites/redeem", { code: second, address: residentKp.publicKey() });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe("ALREADY_RESIDENT");
    evidence.checks.alreadyResident = "409 ALREADY_RESIDENT";
  }, 180_000);

  it("register-merchant → 200; repetido → 409 MERCHANT_EXISTS", async () => {
    const body = {
      address: merchantKp.publicKey(),
      name: "Cafe IT Relayer",
      barrioId: BARRIO_CENTRO,
      latE6: 10_421_500,
      lngE6: -75_547_800,
      category: "cafe",
    };
    const res = await post("/v1/register-merchant", body);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().merchant.address).toBe(merchantKp.publicKey());
    record("register_merchant", res.json());

    const again = await post("/v1/register-merchant", body);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe("MERCHANT_EXISTS");
    evidence.checks.merchantExists = "409 MERCHANT_EXISTS";
  }, 180_000);

  it("canje de una invitación para un barrio inexistente → 404 BARRIO_ADMIN_NOT_SET", async () => {
    const code = await issueInvite("ff".repeat(32));
    const res = await post("/v1/invites/redeem", { code, address: Keypair.random().publicKey() });
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json().error.code).toBe("BARRIO_ADMIN_NOT_SET");
    evidence.checks.barrioAdminNotSet = "404 BARRIO_ADMIN_NOT_SET";
  }, 120_000);
});
