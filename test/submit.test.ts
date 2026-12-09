import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Account,
  Address,
  Asset,
  Contract,
  Keypair,
  Networks,
  NotFoundError,
  Operation,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  TransactionBuilder,
  rpc as sdkRpc,
  xdr,
  type Horizon,
} from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { APP_KEY_UNUSED_WARNING, ConfigError, MINT_PER_IP_UNUSED_WARNING, loadConfig, redactConfig, type Config } from "../src/config.js";
import { RelayerError } from "../src/errors.js";
import { Journal, encodePayload } from "../src/journal/store.js";
import { createLogger } from "../src/logger.js";
import { SerialQueue } from "../src/queue.js";
import { VERIFIED_PROTOCOL, type ContractRpcLike, type HorizonLike, type NetworkRpcLike } from "../src/stellar/reads.js";
import { createStellarService } from "../src/stellar/service.js";
import type { SignerAccountLike } from "../src/stellar/signer.js";
import { submitTransaction, type RpcLike, type SubmitDeps, type SubmitSpec } from "../src/stellar/submit.js";
import type { AttemptJournal } from "../src/types.js";
import { freshDatabase } from "./helpers/db.js";

const logger = createLogger("silent");
const GetTxStatus = sdkRpc.Api.GetTransactionStatus;

// ── Config real desde un deployments.json temporal con admin = Keypair.random() ─
// Escenario de clave rotada: `admin` es la CUENTA (deployments.admin) y el
// relayer firma con OTRA clave (`signer`, un firmante de esa cuenta). Así toda
// la batería corre con cuenta ≠ firmante; el caso "firma la maestra" se cubre
// aparte en los tests de loadConfig.

const admin = Keypair.random();
const signer = Keypair.random();
let config: Config;
let signerKeypair: Keypair;
let tmpDeployments: string;

beforeAll(() => {
  const base = JSON.parse(
    readFileSync(new URL("../config/deployments.testnet.json", import.meta.url), "utf8"),
  ) as Record<string, unknown>;
  tmpDeployments = join(tmpdir(), `raiz-relayer-deployments-${process.pid}-${Date.now()}.json`);
  writeFileSync(tmpDeployments, JSON.stringify({ ...base, admin: admin.publicKey() }));
  ({ config, signerKeypair } = loadConfig({
    NETWORK: "testnet",
    RELAYER_ADMIN_SECRET: signer.secret(),
    DEPLOYMENTS_FILE: tmpDeployments,
  }));
});

afterAll(() => {
  rmSync(tmpDeployments, { force: true });
});

// ── Reloj falso: sleep avanza el tiempo sin dormir ───────────────────────────

function fakeClock(start = 1_700_000_000_000) {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    /** Latencia simulada de una llamada RPC (no cuenta como sleep). */
    advance: (ms: number) => {
      t += ms;
    },
    sleeps,
  };
}

// ── Respuestas RPC falsas (tipos del SDK 17) ─────────────────────────────────

type SendRes = sdkRpc.Api.SendTransactionResponse;
type GetRes = sdkRpc.Api.GetTransactionResponse;

const sendPending = (): SendRes => ({ status: "PENDING", hash: "", latestLedger: 100, latestLedgerCloseTime: 1 });
const sendDuplicate = (): SendRes => ({ status: "DUPLICATE", hash: "", latestLedger: 100, latestLedgerCloseTime: 1 });
const sendTryAgain = (): SendRes => ({ status: "TRY_AGAIN_LATER", hash: "", latestLedger: 100, latestLedgerCloseTime: 1 });
const sendError = (errorResult: xdr.TransactionResult): SendRes => ({
  status: "ERROR",
  hash: "",
  latestLedger: 100,
  latestLedgerCloseTime: 1,
  errorResult,
});

/** closeTime = 1 (1970): nunca supera el maxTime de una tx construida hoy. */
const getNotFound = (latestLedgerCloseTime = 1): GetRes => ({
  status: GetTxStatus.NOT_FOUND,
  txHash: "",
  latestLedger: 100,
  latestLedgerCloseTime,
  oldestLedger: 1,
  oldestLedgerCloseTime: 0,
});
const getSuccess = (ledger = 4_365_434): GetRes =>
  ({ status: GetTxStatus.SUCCESS, txHash: "", ledger, latestLedger: ledger, latestLedgerCloseTime: 1 }) as unknown as GetRes;
const getFailed = (resultXdr: xdr.TransactionResult, ledger = 4_365_435): GetRes =>
  ({ status: GetTxStatus.FAILED, txHash: "", ledger, latestLedger: ledger, latestLedgerCloseTime: 1, resultXdr }) as unknown as GetRes;

const txResult = (r: xdr.TransactionResultResult): xdr.TransactionResult =>
  new xdr.TransactionResult({ feeCharged: 100n, result: r, ext: xdr.TransactionResultExt.v0() });

const simOk = (): sdkRpc.Api.SimulateTransactionResponse =>
  ({
    _parsed: true,
    id: "1",
    latestLedger: 100,
    events: [],
    transactionData: new SorobanDataBuilder(),
    minResourceFee: "100",
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
  }) as sdkRpc.Api.SimulateTransactionSuccessResponse;

const simError = (error: string): sdkRpc.Api.SimulateTransactionResponse =>
  ({ _parsed: true, id: "1", latestLedger: 100, events: [], error }) as sdkRpc.Api.SimulateTransactionErrorResponse;

/**
 * RPC falso con guiones: `sendQueue` y `getQueue` se consumen en orden (un
 * Error en la cola se lanza como fallo de red); agotada la de get se repite
 * `getDefault` (NOT_FOUND) para simular una tx que no aparece nunca.
 * `latencyMs` + `tick`: cada llamada "tarda" avanzando el reloj falso, para
 * probar el presupuesto de tiempo (ensureBudget) sin dormir.
 */
class FakeRpc implements RpcLike, ContractRpcLike, NetworkRpcLike {
  getAccountCalls = 0;
  /** Veces que se llamó a getLatestLedger (el health NO debe usarlo: decodifica XDR). */
  latestLedgerCalls = 0;
  /** Si se define, getLatestLedger lanza esto (un SDK que no entiende la cabecera del ledger). */
  latestLedgerError: Error | undefined;
  /** Protocolo que anuncia la red en getNetwork. */
  protocolVersion = "28";
  healthCalls = 0;
  /** Hora de cierre del último ledger que da getHealth (el RPC la manda como texto). Sin definir, no la da. */
  healthCloseTime: string | number | undefined;
  /** Si se define, getHealth lanza esto. */
  healthError: Error | undefined;
  simulated: Transaction[] = [];
  sentXdrs: string[] = [];
  getCalls = 0;
  sendQueue: Array<SendRes | Error> = [];
  getQueue: Array<GetRes | Error> = [];
  getDefault: GetRes = getNotFound();
  sim: sdkRpc.Api.SimulateTransactionResponse = simOk();
  /** Latencia simulada por llamada (ms), aplicada vía `tick` ANTES de responder. */
  latencyMs = 0;
  tick: (ms: number) => void = () => undefined;
  /** getContractInstance: "exists" resuelve; "missing" rechaza como el SDK 17; un Error simula red caída. */
  contractInstance: "exists" | "missing" | Error = "exists";
  contractInstanceCalls: string[] = [];

  async getAccount(address: string): Promise<Account> {
    this.tick(this.latencyMs);
    this.getAccountCalls += 1;
    // Secuencia distinta en cada llamada: un rebuild produce otro envelope.
    return new Account(address, String(1_000 + this.getAccountCalls));
  }
  async simulateTransaction(tx: Transaction): Promise<sdkRpc.Api.SimulateTransactionResponse> {
    this.tick(this.latencyMs);
    this.simulated.push(tx);
    return this.sim;
  }
  async sendTransaction(tx: Transaction): Promise<SendRes> {
    this.tick(this.latencyMs);
    this.sentXdrs.push(tx.toXDR());
    const next = this.sendQueue.shift();
    if (next === undefined) throw new Error("FakeRpc: sendQueue vacía");
    if (next instanceof Error) throw next;
    return next;
  }
  async getTransaction(_hash: string): Promise<GetRes> {
    this.tick(this.latencyMs);
    this.getCalls += 1;
    const next = this.getQueue.shift() ?? this.getDefault;
    if (next instanceof Error) throw next;
    return next;
  }
  async getLatestLedger(): Promise<sdkRpc.Api.GetLatestLedgerResponse> {
    this.tick(this.latencyMs);
    this.latestLedgerCalls += 1;
    if (this.latestLedgerError) throw this.latestLedgerError;
    return { id: "x", sequence: 100, protocolVersion: "28", closeTime: "1" } as unknown as sdkRpc.Api.GetLatestLedgerResponse;
  }
  async getNetwork(): Promise<{ passphrase: string; protocolVersion: string }> {
    return { passphrase: Networks.TESTNET, protocolVersion: this.protocolVersion };
  }
  async getHealth(): Promise<{ status: string; latestLedger: number; latestLedgerCloseTime?: string | number }> {
    this.tick(this.latencyMs);
    this.healthCalls += 1;
    if (this.healthError) throw this.healthError;
    return {
      status: "healthy",
      latestLedger: 100,
      ...(this.healthCloseTime === undefined ? {} : { latestLedgerCloseTime: this.healthCloseTime }),
    };
  }
  async getContractInstance(contractId: string): Promise<unknown> {
    this.tick(this.latencyMs);
    this.contractInstanceCalls.push(contractId);
    if (this.contractInstance instanceof Error) throw this.contractInstance;
    if (this.contractInstance === "missing") {
      // Exactamente lo que rechaza rpc.Server.getContractInstance (objeto plano, no Error).
      return Promise.reject({ code: 404, message: "Could not obtain contract instance from server" });
    }
    return { executable: { type: "contractExecutableWasm" } };
  }
}

/**
 * Horizon falso: mapa de cuentas → balances; cuenta ausente → NotFoundError como el SDK.
 * `multisig` añade `signers`/`thresholds` a la respuesta de una cuenta (lo que
 * lee la verificación del firmante); sin ellos esa lectura no es verificable.
 */
class FakeHorizon implements HorizonLike {
  accounts = new Map<string, Horizon.HorizonApi.BalanceLine[]>();
  multisig = new Map<string, SignerAccountLike>();
  calls: string[] = [];
  failWith: Error | undefined;

  async loadAccount(
    accountId: string,
  ): Promise<{ balances: Horizon.HorizonApi.BalanceLine[] } & Partial<SignerAccountLike>> {
    this.calls.push(accountId);
    if (this.failWith) throw this.failWith;
    const balances = this.accounts.get(accountId);
    if (!balances) throw new NotFoundError("Not Found", { status: 404 });
    return { balances, ...this.multisig.get(accountId) };
  }
}

function usdcLine(balance: string, authorized = true): Horizon.HorizonApi.BalanceLine {
  return {
    asset_type: "credit_alphanum4",
    asset_code: "USDC",
    asset_issuer: config.usdcIssuer,
    balance,
    limit: "922337203685.4775807",
    buying_liabilities: "0.0000000",
    selling_liabilities: "0.0000000",
    last_modified_ledger: 1,
    is_authorized: authorized,
    is_authorized_to_maintain_liabilities: authorized,
    is_clawback_enabled: false,
  } as unknown as Horizon.HorizonApi.BalanceLine;
}

function deps(rpc: FakeRpc, clock = fakeClock()): SubmitDeps {
  return { rpc, keypair: signerKeypair, config, logger, now: clock.now, sleep: clock.sleep };
}

function sorobanSpec(contractId: string, method = "mint_resident"): SubmitSpec {
  return {
    kind: "soroban",
    contractId,
    label: method,
    build: (account) =>
      new TransactionBuilder(account, { fee: "500000", networkPassphrase: Networks.TESTNET })
        .addOperation(
          new Contract(contractId).call(
            method,
            Address.fromString(admin.publicKey()).toScVal(),
            Address.fromString(Keypair.random().publicKey()).toScVal(),
            xdr.ScVal.scvBytes(new Uint8Array(32)),
          ),
        )
        .setTimeout(30)
        .build(),
  };
}

function classicSpec(destination = Keypair.random().publicKey()): SubmitSpec {
  return {
    kind: "classic",
    label: "faucet_payment",
    build: (account) =>
      new TransactionBuilder(account, { fee: "1000", networkPassphrase: Networks.TESTNET })
        .addOperation(
          Operation.payment({ destination, asset: new Asset("USDC", config.usdcIssuer), amount: "20.0000000" }),
        )
        .setTimeout(30)
        .build(),
  };
}

function hashOfXdr(envelope: string): string {
  return Buffer.from(new Transaction(envelope, Networks.TESTNET).hash()).toString("hex");
}

async function relayerError(p: Promise<unknown>): Promise<RelayerError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RelayerError) return e;
    throw new Error(`se esperaba RelayerError, llegó ${String(e)}`);
  }
  throw new Error("se esperaba un rechazo");
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("loadConfig — cuenta admin y clave que firma", () => {
  const envWith = (secret: string) => ({
    NETWORK: "testnet",
    RELAYER_ADMIN_SECRET: secret,
    DEPLOYMENTS_FILE: tmpDeployments,
  });

  it("acepta un secret que NO deriva a deployments.admin: adminPublicKey es la cuenta y signerPublicKey la del secret", () => {
    expect(signer.publicKey()).not.toBe(admin.publicKey());
    expect(config.adminPublicKey).toBe(admin.publicKey());
    expect(config.adminPublicKey).toBe(config.deployments.admin);
    expect(config.signerPublicKey).toBe(signer.publicKey());
    // El keypair que se devuelve (el que firma) es el del secret, no el de la cuenta.
    expect(signerKeypair.publicKey()).toBe(signer.publicKey());
    expect(signerKeypair.canSign()).toBe(true);
  });

  it("con la clave maestra (el secret deriva a deployments.admin) cuenta y firmante coinciden", () => {
    const loaded = loadConfig(envWith(admin.secret()));
    expect(loaded.config.adminPublicKey).toBe(admin.publicKey());
    expect(loaded.config.signerPublicKey).toBe(admin.publicKey());
    expect(loaded.signerKeypair.publicKey()).toBe(admin.publicKey());
  });

  it("sigue exigiendo una seed ed25519 válida, y el mensaje no repite el valor recibido", () => {
    const notASeed = `S${"A".repeat(55)}`; // forma de seed, checksum inválido
    for (const bad of [notASeed, signer.publicKey(), ""]) {
      let message = "";
      try {
        loadConfig(envWith(bad));
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, bad).toMatch(/RELAYER_ADMIN_SECRET no es una seed ed25519 válida/);
      if (bad) expect(message).not.toContain(bad);
    }
    const { RELAYER_ADMIN_SECRET: _omit, ...withoutSecret } = envWith("x");
    expect(() => loadConfig(withoutSecret)).toThrow(/Falta RELAYER_ADMIN_SECRET.*con la que firma el relayer/);
  });

  it("redactConfig lleva las dos claves PÚBLICAS y ni rastro del secret", () => {
    const safe = JSON.stringify(redactConfig(config));
    expect(safe).toContain(admin.publicKey());
    expect(safe).toContain(signer.publicKey());
    expect(safe).not.toContain(signer.secret());
  });
});

describe("loadConfig — sin API key (RELAYER_APP_KEY ya no se usa) y cupos por IP", () => {
  const baseEnv = () => ({
    NETWORK: "testnet",
    RELAYER_ADMIN_SECRET: signer.secret(),
    DEPLOYMENTS_FILE: tmpDeployments,
  });

  it("arranca sin RELAYER_APP_KEY (antes era obligatoria) y sin ningún aviso", () => {
    const loaded = loadConfig(baseEnv());
    expect(loaded.warnings).toEqual([]);
    expect(loaded.config).not.toHaveProperty("appKey");
  });

  it("si RELAYER_APP_KEY sigue definida se ignora —valga lo que valga— y devuelve UN aviso, sin su valor", () => {
    // Una key larga (la de un despliegue anterior), una que antes no pasaba la validación (< 16) y una vacía.
    for (const legacy of ["k".repeat(48), "corta", ""]) {
      const loaded = loadConfig({ ...baseEnv(), RELAYER_APP_KEY: legacy });
      expect(loaded.warnings, legacy).toEqual([APP_KEY_UNUSED_WARNING]);
      expect(loaded.config).not.toHaveProperty("appKey");
      // Mismo resultado que sin la variable: no cambia nada de la configuración.
      expect(redactConfig(loaded.config)).toEqual(redactConfig(loadConfig(baseEnv()).config));
      if (legacy) {
        expect(JSON.stringify(redactConfig(loaded.config))).not.toContain(legacy);
        expect(loaded.warnings.join(" ")).not.toContain(legacy);
      }
    }
    expect(APP_KEY_UNUSED_WARNING).toBe(
      "RELAYER_APP_KEY ya no se usa: el relayer es público con cupos; puedes borrar el secret",
    );
  });

  it("cupos diarios por IP: defaults 10 / 10 / 20, configurables por entorno y nunca < 1", () => {
    expect(config.rates).toMatchObject({
      faucetPerIpDaily: 10,
      registerPerIpDaily: 10,
      vaultPerIpDaily: 20,
    });
    const { rates } = loadConfig({
      ...baseEnv(),
      FAUCET_PER_IP_DAILY: "40",
      REGISTER_PER_IP_DAILY: "5",
      VAULT_PER_IP_DAILY: "7",
    }).config;
    expect(rates).toMatchObject({ faucetPerIpDaily: 40, registerPerIpDaily: 5, vaultPerIpDaily: 7 });
    // Los globales no se mueven.
    expect(rates).toMatchObject({ faucetDaily: 50, registerDaily: 20, mintDaily: 20, vaultDaily: 20, perIpPerMinute: 60 });
    for (const name of ["FAUCET_PER_IP_DAILY", "REGISTER_PER_IP_DAILY", "VAULT_PER_IP_DAILY"]) {
      expect(() => loadConfig({ ...baseEnv(), [name]: "0" }), name).toThrow(new RegExp(name));
      expect(() => loadConfig({ ...baseEnv(), [name]: "1.5" }), name).toThrow(new RegExp(name));
    }
  });

  it("[TM-INV-07] REDEEM_FAILURES_PER_IP_PER_HOUR: 10 por defecto, configurable y nunca < 1", () => {
    expect(config.rates.redeemFailuresPerIpPerHour).toBe(10);
    expect(loadConfig({ ...baseEnv(), REDEEM_FAILURES_PER_IP_PER_HOUR: "3" }).config.rates.redeemFailuresPerIpPerHour).toBe(3);
    expect(() => loadConfig({ ...baseEnv(), REDEEM_FAILURES_PER_IP_PER_HOUR: "0" })).toThrow(/REDEEM_FAILURES_PER_IP_PER_HOUR/);
  });

  it("MINT_PER_IP_DAILY ya no existe: si sigue en el entorno no cambia nada y el arranque lo avisa", () => {
    const loaded = loadConfig({ ...baseEnv(), MINT_PER_IP_DAILY: "6" });
    expect(loaded.warnings).toEqual([MINT_PER_IP_UNUSED_WARNING]);
    expect(redactConfig(loaded.config)).toEqual(redactConfig(loadConfig(baseEnv()).config));
    expect(loaded.config.rates).not.toHaveProperty("mintPerIpDaily");
    expect(MINT_PER_IP_UNUSED_WARNING).toContain("REDEEM_FAILURES_PER_IP_PER_HOUR");
  });
});

describe("loadConfig — llaves del operador (OPERATOR_KEYS)", () => {
  const baseEnv = () => ({
    NETWORK: "testnet",
    RELAYER_ADMIN_SECRET: signer.secret(),
    DEPLOYMENTS_FILE: tmpDeployments,
  });
  const operator = Keypair.random();
  const key = { id: "op-1", publicKey: operator.publicKey(), purpose: "invites", status: "active" };

  it("sin OPERATOR_KEYS no hay llaves: las invitaciones quedan apagadas y no es un error", () => {
    expect(loadConfig(baseEnv()).config.operatorKeys).toEqual([]);
    expect(loadConfig({ ...baseEnv(), OPERATOR_KEYS: "" }).config.operatorKeys).toEqual([]);
    expect(loadConfig({ ...baseEnv(), OPERATOR_KEYS: "[]" }).warnings).toEqual([]);
  });

  it("trae solo claves públicas, y van a la configuración tal cual", () => {
    const { config: loaded } = loadConfig({ ...baseEnv(), OPERATOR_KEYS: JSON.stringify([key]) });
    expect(loaded.operatorKeys).toEqual([key]);
    expect(JSON.stringify(redactConfig(loaded))).toContain(operator.publicKey());
  });

  it("una clave SECRETA en OPERATOR_KEYS no arranca, y el mensaje no la repite", () => {
    let message = "";
    try {
      loadConfig({ ...baseEnv(), OPERATOR_KEYS: JSON.stringify([{ ...key, publicKey: operator.secret() }]) });
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      message = (e as Error).message;
    }
    expect(message).toMatch(/Configuración inválida:\n  - OPERATOR_KEYS inválido: 0\.publicKey: publicKey debe ser una clave pública de Stellar/);
    expect(message).not.toContain(operator.secret());
  });

  it("OPERATOR_KEYS mal escrito no arranca", () => {
    expect(() => loadConfig({ ...baseEnv(), OPERATOR_KEYS: "{" })).toThrow(/OPERATOR_KEYS no es JSON válido/);
    expect(() => loadConfig({ ...baseEnv(), OPERATOR_KEYS: JSON.stringify([key, key]) })).toThrow(/repite el id "op-1"/);
  });
});

describe("loadConfig — presupuesto de tiempo", () => {
  const baseEnv = () => ({
    NETWORK: "testnet",
    RELAYER_ADMIN_SECRET: signer.secret(),
    DEPLOYMENTS_FILE: tmpDeployments,
  });

  it("defaults: deadline 70 s, timeout HTTP 15 s, cola 90 s (= 70 + 15 + 5)", () => {
    expect(config.jobDeadlineMs).toBe(70_000);
    expect(config.rpcRequestTimeoutMs).toBe(15_000);
    expect(config.jobTimeoutMs).toBe(90_000);
  });

  it("rechaza JOB_TIMEOUT_MS < JOB_DEADLINE_MS + RPC_REQUEST_TIMEOUT_MS + 5000 con un mensaje que explica la regla", () => {
    expect(() =>
      loadConfig({ ...baseEnv(), JOB_DEADLINE_MS: "70000", RPC_REQUEST_TIMEOUT_MS: "15000", JOB_TIMEOUT_MS: "89999" }),
    ).toThrow(/JOB_TIMEOUT_MS \(89999\) debe ser >= JOB_DEADLINE_MS \+ RPC_REQUEST_TIMEOUT_MS \+ 5000.*= 90000/);
    // Justo en el límite pasa; y RPC_REQUEST_TIMEOUT_MS < 1000 no se admite.
    expect(() =>
      loadConfig({ ...baseEnv(), JOB_DEADLINE_MS: "20000", RPC_REQUEST_TIMEOUT_MS: "5000", JOB_TIMEOUT_MS: "30000" }),
    ).not.toThrow();
    expect(() => loadConfig({ ...baseEnv(), RPC_REQUEST_TIMEOUT_MS: "999" })).toThrow(/RPC_REQUEST_TIMEOUT_MS/);
  });
});

describe("submitTransaction", () => {
  it("(1) camino feliz soroban: simulate ok → PENDING → NOT_FOUND ×2 → SUCCESS", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending()];
    rpc.getQueue = [getNotFound(), getNotFound(), getSuccess(4_365_434)];
    const clock = fakeClock();

    const result = await submitTransaction(deps(rpc, clock), sorobanSpec(config.contracts.governance));

    expect(result.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.ledger).toBe(4_365_434);
    expect(rpc.getAccountCalls).toBe(1);
    expect(rpc.simulated).toHaveLength(1);
    const simulatedTx = rpc.simulated[0];
    expect(simulatedTx).toBeInstanceOf(Transaction);
    expect(simulatedTx?.operations).toHaveLength(1);
    expect(simulatedTx?.operations[0]?.type).toBe("invokeHostFunction");
    expect(rpc.sentXdrs).toHaveLength(1);
    expect(hashOfXdr(rpc.sentXdrs[0] ?? "")).toBe(result.txHash);
    expect(rpc.getCalls).toBe(3);
    // Tres esperas de poll de 3 s, ninguna de backoff.
    expect(clock.sleeps).toEqual([3_000, 3_000, 3_000]);
  });

  it("(1b) cuenta ≠ firmante: el ORIGEN del sobre es la cuenta admin y la ÚNICA firma es la de la clave del relayer", async () => {
    for (const spec of [sorobanSpec(config.contracts.governance), classicSpec()]) {
      const rpc = new FakeRpc();
      rpc.sendQueue = [sendPending()];
      rpc.getQueue = [getSuccess()];
      await submitTransaction(deps(rpc), spec);

      const sent = new Transaction(rpc.sentXdrs[0] ?? "", Networks.TESTNET);
      // La secuencia se pidió para la cuenta, y la cuenta es el source (credenciales de cuenta origen).
      expect(sent.source).toBe(admin.publicKey());
      expect(sent.source).not.toBe(signer.publicKey());
      expect(sent.signatures).toHaveLength(1);
      const [sig] = sent.signatures;
      expect(Buffer.from(sig!.hint.toBytes()).equals(Buffer.from(signer.signatureHint()))).toBe(true);
      expect(signer.verify(sent.hash(), sig!.signature)).toBe(true);
      expect(admin.verify(sent.hash(), sig!.signature)).toBe(false);
    }
  });

  it("(2) simulación con Error(Contract, #5) contra Governance → ALREADY_RESIDENT sin enviar nada", async () => {
    const rpc = new FakeRpc();
    rpc.sim = simError("HostError: Error(Contract, #5)\n\nEvent log (newest first):\n");

    const e = await relayerError(submitTransaction(deps(rpc), sorobanSpec(config.contracts.governance)));
    expect(e.code).toBe("ALREADY_RESIDENT");
    expect(e.http).toBe(409);
    expect(e.details).toMatchObject({ contract: "governance", contractCode: 5, name: "AlreadyResident" });
    expect(rpc.sentXdrs).toHaveLength(0);
    expect(rpc.getCalls).toBe(0);
  });

  it("(3) el MISMO #5 contra yield_adapter → CONTRACT_ERROR InsufficientShares (atribución por contrato)", async () => {
    const rpc = new FakeRpc();
    rpc.sim = simError("HostError: Error(Contract, #5)\n\nEvent log (newest first):\n");

    const e = await relayerError(
      submitTransaction(deps(rpc), sorobanSpec(config.contracts.yield_adapter, "withdraw")),
    );
    expect(e.code).toBe("CONTRACT_ERROR");
    expect(e.http).toBe(422);
    expect(e.details).toMatchObject({
      contract: "yield_adapter",
      contractCode: 5,
      name: "InsufficientShares",
      contractId: config.contracts.yield_adapter,
    });
    expect(rpc.sentXdrs).toHaveLength(0);
  });

  it("(3b) simulación fallida sin código de contrato → TX_FAILED stage simulate, sin el texto crudo", async () => {
    const rpc = new FakeRpc();
    rpc.sim = simError("HostError: Error(Auth, InvalidAction)\n\nun log larguísimo que no debe salir");

    const e = await relayerError(submitTransaction(deps(rpc), sorobanSpec(config.contracts.pool)));
    expect(e.code).toBe("TX_FAILED");
    expect(e.details).toMatchObject({ stage: "simulate", hostError: "Error(Auth, InvalidAction)" });
    expect(JSON.stringify(e.toBody())).not.toContain("larguísimo");
  });

  it("(3c) simulación con restorePreamble → RESTORE_REQUIRED", async () => {
    const rpc = new FakeRpc();
    rpc.sim = {
      ...(simOk() as sdkRpc.Api.SimulateTransactionSuccessResponse),
      restorePreamble: { minResourceFee: "1", transactionData: new SorobanDataBuilder() },
    } as sdkRpc.Api.SimulateTransactionRestoreResponse;

    const e = await relayerError(submitTransaction(deps(rpc), sorobanSpec(config.contracts.pool)));
    expect(e.code).toBe("RESTORE_REQUIRED");
    expect(e.retryable).toBe(true);
    expect(rpc.sentXdrs).toHaveLength(0);
  });

  it("(4) TRY_AGAIN_LATER ×2 y luego PENDING → se reenvía EL MISMO envelope y tiene éxito", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendTryAgain(), sendTryAgain(), sendPending()];
    rpc.getQueue = [getSuccess()];
    const clock = fakeClock();

    const result = await submitTransaction(deps(rpc, clock), sorobanSpec(config.contracts.governance));

    expect(rpc.sentXdrs).toHaveLength(3);
    expect(new Set(rpc.sentXdrs).size).toBe(1);
    expect(rpc.getAccountCalls).toBe(1);
    expect(rpc.simulated).toHaveLength(1);
    expect(hashOfXdr(rpc.sentXdrs[0] ?? "")).toBe(result.txHash);
    // Dos backoffs (submitBackoffMs) + un poll.
    expect(clock.sleeps).toEqual([config.submitBackoffMs, config.submitBackoffMs, 3_000]);
  });

  it("(4b) excepción de red en el send también reenvía el mismo envelope", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [new Error("ECONNRESET"), sendDuplicate()];
    rpc.getQueue = [getSuccess()];

    const result = await submitTransaction(deps(rpc), sorobanSpec(config.contracts.governance));
    expect(rpc.sentXdrs).toHaveLength(2);
    expect(rpc.sentXdrs[0]).toBe(rpc.sentXdrs[1]);
    expect(result.ledger).toBe(4_365_434);
  });

  it("(4c) TRY_AGAIN_LATER permanente → RPC_UNREACHABLE tras submitAttempts, sin rebuild", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = Array.from({ length: config.submitAttempts + 2 }, () => sendTryAgain());

    const e = await relayerError(submitTransaction(deps(rpc), sorobanSpec(config.contracts.governance)));
    expect(e.code).toBe("RPC_UNREACHABLE");
    expect(e.retryable).toBe(true);
    expect(rpc.sentXdrs).toHaveLength(config.submitAttempts);
    expect(new Set(rpc.sentXdrs).size).toBe(1);
    expect(rpc.getAccountCalls).toBe(1);
  });

  it("(5) un ERROR del primer envío que la red da después de mirar la secuencia (txInsufficientBalance) sí es un rechazo: TX_FAILED en el acto, sin poll ni rebuild", async () => {
    // stellar-core mira el saldo para la comisión después de la secuencia: a una segunda
    // entrega de un sobre ya aplicado le habría contestado TRY_AGAIN_LATER (si lo tiene
    // baneado), txTooLate o txBadSeq, no esto. Con un nodo al día, esto prueba que no entró
    // (un nodo rezagado es un límite declarado en docs/operations.md).
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendError(txResult(xdr.TransactionResultResult.txInsufficientBalance()))];

    const e = await relayerError(submitTransaction(deps(rpc), sorobanSpec(config.contracts.governance)));

    expect(e.code).toBe("TX_FAILED");
    expect(e.details).toMatchObject({ txResult: "txInsufficientBalance", stage: "send", txHash: hashOfXdr(rpc.sentXdrs[0] ?? "") });
    expect(rpc.getCalls).toBe(0);
    expect(rpc.getAccountCalls).toBe(1);
    expect(rpc.sentXdrs).toHaveLength(1);
  });

  it("(5b) máx. 1 rebuild: si el sobre reconstruido tampoco entra y caduca → TX_FAILED con txResult", async () => {
    const rpc = new FakeRpc();
    // Los dos sobres reciben txInsufficientFee (la cola del nodo, llena). Ninguna de las dos
    // respuestas prueba nada: se pregunta por cada hash hasta que caduca.
    rpc.sendQueue = [
      sendError(txResult(xdr.TransactionResultResult.txInsufficientFee())),
      sendError(txResult(xdr.TransactionResultResult.txInsufficientFee())),
    ];
    const farFuture = Math.floor(Date.now() / 1000) + 3_600;
    rpc.getQueue = [getNotFound(farFuture), getNotFound(farFuture)];

    const e = await relayerError(submitTransaction(deps(rpc), sorobanSpec(config.contracts.governance)));
    expect(e.code).toBe("TX_FAILED");
    expect(e.details).toMatchObject({ txResult: "txTooLate", rebuilds: 1, txHash: hashOfXdr(rpc.sentXdrs[1] ?? "") });
    expect(rpc.getAccountCalls).toBe(2);
    expect(rpc.sentXdrs).toHaveLength(2);
    expect(rpc.sentXdrs[0]).not.toBe(rpc.sentXdrs[1]);
    expect(rpc.getCalls).toBe(2);
  });

  it("(5c) NOT_FOUND con el ledger cerrado después de maxTime → expiró: rebuild y éxito", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending(), sendPending()];
    // maxTime = now + 30 s; un closeTime muy posterior significa que ya no puede aplicarse.
    const farFuture = Math.floor(Date.now() / 1000) + 3_600;
    rpc.getQueue = [getNotFound(1), getNotFound(farFuture), getSuccess(4_365_450)];

    const result = await submitTransaction(deps(rpc), sorobanSpec(config.contracts.governance));

    expect(result.ledger).toBe(4_365_450);
    expect(rpc.getAccountCalls).toBe(2);
    expect(rpc.sentXdrs).toHaveLength(2);
    expect(rpc.sentXdrs[0]).not.toBe(rpc.sentXdrs[1]);
    expect(hashOfXdr(rpc.sentXdrs[1] ?? "")).toBe(result.txHash);
  });

  it("(6) NOT_FOUND hasta pasar el deadline → TX_TIMEOUT con details.txHash del envelope en vuelo", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending()];
    rpc.getDefault = getNotFound(1);
    const clock = fakeClock();

    const e = await relayerError(submitTransaction(deps(rpc, clock), sorobanSpec(config.contracts.governance)));

    expect(e.code).toBe("TX_TIMEOUT");
    expect(e.http).toBe(503);
    expect(e.retryable).toBe(true);
    expect(e.details?.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(e.details?.txHash).toBe(hashOfXdr(rpc.sentXdrs[0] ?? ""));
    // Sin rebuild: la tx sigue en vuelo y reconstruir sería doble gasto.
    expect(rpc.getAccountCalls).toBe(1);
    expect(rpc.sentXdrs).toHaveLength(1);
    // Se corta ANTES de la primera consulta para la que no queda presupuesto
    // (remaining <= rpcRequestTimeoutMs), así que lo dormido queda entre
    // deadline - timeout - un poll y el deadline.
    expect(e.details?.stage).toBe("getTransaction");
    const slept = clock.sleeps.reduce((a, b) => a + b, 0);
    expect(slept).toBeLessThanOrEqual(config.jobDeadlineMs);
    expect(slept).toBeGreaterThanOrEqual(config.jobDeadlineMs - config.rpcRequestTimeoutMs - 3_000);
  });

  it("(6c) cada llamada RPC tarda el timeout HTTP y la tx no aparece → TX_TIMEOUT con txHash sin rebasar el deadline", async () => {
    // Peor caso real: cada petición agota rpcRequestTimeoutMs. Antes del fix
    // el poll consultaba con remaining ≈ 0 y el job acababa en deadline +
    // timeout, con la cola respondiendo TX_TIMEOUT (txHash null) mientras.
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending()];
    rpc.getDefault = getNotFound(1);
    const clock = fakeClock();
    rpc.latencyMs = config.rpcRequestTimeoutMs;
    rpc.tick = clock.advance;
    const start = clock.now();

    const e = await relayerError(submitTransaction(deps(rpc, clock), sorobanSpec(config.contracts.governance)));

    expect(e.code).toBe("TX_TIMEOUT");
    expect(e.details?.txHash).toBe(hashOfXdr(rpc.sentXdrs[0] ?? ""));
    expect(e.details?.stage).toBe("getTransaction");
    expect(rpc.getCalls).toBeGreaterThan(0);
    expect(rpc.getAccountCalls).toBe(1);
    expect(rpc.sentXdrs).toHaveLength(1);
    const elapsed = clock.now() - start;
    // Contrato con la cola: nunca más de deadline + una llamada colgada…
    expect(elapsed).toBeLessThanOrEqual(config.jobDeadlineMs + config.rpcRequestTimeoutMs);
    // …y como ninguna llamada arranca sin presupuesto, ni siquiera el deadline.
    expect(elapsed).toBeLessThanOrEqual(config.jobDeadlineMs);
  });

  it("(6d) rebuild necesario sin presupuesto para getAccount+simulate+send → TX_TIMEOUT sin segunda getAccount", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending(), sendPending()];
    // El sobre no aparece y la red ya cerró un ledger posterior a su maxTime: toca reconstruir.
    const farFuture = Math.floor(Date.now() / 1000) + 3_600;
    rpc.getQueue = [getNotFound(farFuture), getSuccess()];
    const clock = fakeClock();
    // Cuatro llamadas de 12 s y un poll de 3 s: al saber que caducó quedan 19 s,
    // menos que los 3 × 15 s + 3 s (poll) que exige un rebuild.
    rpc.latencyMs = 12_000;
    rpc.tick = clock.advance;

    const e = await relayerError(submitTransaction(deps(rpc, clock), sorobanSpec(config.contracts.governance)));

    expect(e.code).toBe("TX_TIMEOUT");
    expect(e.details).toMatchObject({ txHash: null, txResult: "txTooLate" });
    expect(rpc.getAccountCalls).toBe(1);
    expect(rpc.simulated).toHaveLength(1);
    expect(rpc.sentXdrs).toHaveLength(1);
  });

  it("(6e) sin presupuesto antes de la primera llamada → TX_TIMEOUT stage getAccount con txHash null y sin tocar la red", async () => {
    const rpc = new FakeRpc();
    const clock = fakeClock();
    // La primera lectura del reloj fija startedAt; a partir de ahí el tiempo
    // ya ha saltado el deadline entero (p. ej. el job esperó en la cola).
    let reads = 0;
    const jumpedNow = () => (reads++ === 0 ? clock.now() : clock.now() + config.jobDeadlineMs);
    const slowDeps: SubmitDeps = { ...deps(rpc, clock), now: jumpedNow };

    const e = await relayerError(submitTransaction(slowDeps, sorobanSpec(config.contracts.governance)));
    expect(e.code).toBe("TX_TIMEOUT");
    expect(e.details).toEqual({ txHash: null, stage: "getAccount" });
    expect(rpc.getAccountCalls).toBe(0);
  });

  it("(6b) fallo de red en el poll no es definitivo: sigue consultando", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending()];
    rpc.getQueue = [new Error("timeout"), new Error("timeout"), getSuccess()];

    const result = await submitTransaction(deps(rpc), sorobanSpec(config.contracts.governance));
    expect(result.ledger).toBe(4_365_434);
    expect(rpc.getCalls).toBe(3);
  });

  it("(7) clásico: FAILED con paymentNoTrust → NO_TRUSTLINE, sin simulación", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending()];
    rpc.getQueue = [
      getFailed(
        txResult(
          xdr.TransactionResultResult.txFailed([
            xdr.OperationResult.opInner(xdr.OperationResultTr.payment(xdr.PaymentResult.paymentNoTrust())),
          ]),
        ),
      ),
    ];

    const e = await relayerError(submitTransaction(deps(rpc), classicSpec()));
    expect(e.code).toBe("NO_TRUSTLINE");
    expect(e.http).toBe(422);
    expect(e.details).toMatchObject({ opResult: "paymentNoTrust", txResult: "txFailed" });
    expect(rpc.simulated).toHaveLength(0);
    expect(rpc.sentXdrs).toHaveLength(1);
    expect(new Transaction(rpc.sentXdrs[0] ?? "", Networks.TESTNET).operations[0]?.type).toBe("payment");
  });

  it("(7b) clásico: send ERROR txFailed con paymentUnderfunded → FAUCET_EMPTY", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [
      sendError(
        txResult(
          xdr.TransactionResultResult.txFailed([
            xdr.OperationResult.opInner(xdr.OperationResultTr.payment(xdr.PaymentResult.paymentUnderfunded())),
          ]),
        ),
      ),
    ];

    const e = await relayerError(submitTransaction(deps(rpc), classicSpec()));
    expect(e.code).toBe("FAUCET_EMPTY");
    expect(rpc.getCalls).toBe(0);
  });

  it("(7c) soroban: FAILED on-chain con txFailed → TX_FAILED con txResult y txHash", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending()];
    rpc.getQueue = [getFailed(txResult(xdr.TransactionResultResult.txFailed([])))];

    const e = await relayerError(submitTransaction(deps(rpc), sorobanSpec(config.contracts.pool)));
    expect(e.code).toBe("TX_FAILED");
    expect(e.http).toBe(502);
    expect(e.details).toMatchObject({ txResult: "txFailed", txHash: hashOfXdr(rpc.sentXdrs[0] ?? "") });
  });

  it("(7d) send ERROR txBadAuth → UNAUTHORIZED_ADMIN no reintentable, con cuenta y firmante; sin rebuild ni poll", async () => {
    // La clave del relayer no es (o ya no es) un firmante válido de la cuenta
    // admin: la red rechaza el sobre de entrada. Reconstruir no arregla nada.
    for (const spec of [sorobanSpec(config.contracts.governance), classicSpec()]) {
      const rpc = new FakeRpc();
      rpc.sendQueue = [sendError(txResult(xdr.TransactionResultResult.txBadAuth())), sendPending()];
      rpc.getQueue = [getSuccess()];

      const e = await relayerError(submitTransaction(deps(rpc), spec));
      expect(e.code).toBe("UNAUTHORIZED_ADMIN");
      expect(e.http).toBe(502);
      expect(e.retryable).toBe(false);
      expect(e.message).toContain("no está autorizada para firmar por la cuenta admin");
      expect(e.details).toEqual({
        txResult: "txBadAuth",
        admin: admin.publicKey(),
        signer: signer.publicKey(),
        stage: "send",
        txHash: hashOfXdr(rpc.sentXdrs[0] ?? ""),
      });
      expect(rpc.getAccountCalls).toBe(1); // ni un rebuild
      expect(rpc.sentXdrs).toHaveLength(1); // ni un reenvío
      expect(rpc.getCalls).toBe(0);
    }
  });

  it("(7e) txFailed con opBadAuth (el peso del firmante no llega al umbral de la operación) → UNAUTHORIZED_ADMIN, en el send y en el poll", async () => {
    const opBadAuth = () => txResult(xdr.TransactionResultResult.txFailed([xdr.OperationResult.opBadAuth()]));

    // Rechazada al enviar (clásico): no cae en el TX_FAILED genérico de mapPaymentOpResult.
    const atSend = new FakeRpc();
    atSend.sendQueue = [sendError(opBadAuth())];
    const e1 = await relayerError(submitTransaction(deps(atSend), classicSpec()));
    expect(e1.code).toBe("UNAUTHORIZED_ADMIN");
    expect(e1.details).toMatchObject({ txResult: "txFailed", opResult: "opBadAuth", stage: "send" });
    expect(atSend.getCalls).toBe(0);

    // Aplicada con fallo (soroban): los firmantes cambiaron entre el envío y el cierre del ledger.
    const atApply = new FakeRpc();
    atApply.sendQueue = [sendPending()];
    atApply.getQueue = [getFailed(opBadAuth(), 4_365_480)];
    const e2 = await relayerError(submitTransaction(deps(atApply), sorobanSpec(config.contracts.pool)));
    expect(e2.code).toBe("UNAUTHORIZED_ADMIN");
    expect(e2.retryable).toBe(false);
    expect(e2.details).toEqual({
      txResult: "txFailed",
      opResult: "opBadAuth",
      admin: admin.publicKey(),
      signer: signer.publicKey(),
      txHash: hashOfXdr(atApply.sentXdrs[0] ?? ""),
      ledger: 4_365_480,
    });
    expect(atApply.getAccountCalls).toBe(1);
  });

  it("(7f) txBadAuth aplicada on-chain (poll FAILED) → UNAUTHORIZED_ADMIN, no TX_FAILED", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending()];
    rpc.getQueue = [getFailed(txResult(xdr.TransactionResultResult.txBadAuth()))];

    const e = await relayerError(submitTransaction(deps(rpc), sorobanSpec(config.contracts.governance)));
    expect(e.code).toBe("UNAUTHORIZED_ADMIN");
    expect(e.details).toMatchObject({ txResult: "txBadAuth", txHash: hashOfXdr(rpc.sentXdrs[0] ?? "") });
    expect(rpc.getAccountCalls).toBe(1);
  });

  it("(8) allowlist: contractId desconocido → INTERNAL sin tocar el RPC", async () => {
    const rpc = new FakeRpc();
    const unknownContract = StrKey.encodeContract(new Uint8Array(32).fill(7));

    const e = await relayerError(submitTransaction(deps(rpc), sorobanSpec(unknownContract)));
    expect(e.code).toBe("INTERNAL");
    expect(e.message).toContain("allowlist");
    expect(rpc.getAccountCalls).toBe(0);
    expect(rpc.simulated).toHaveLength(0);
    expect(rpc.sentXdrs).toHaveLength(0);
  });

  it("(8b) blend_pool está en rolesByAddress pero NO en la allowlist de invocación", async () => {
    const rpc = new FakeRpc();
    const blend = config.deployments.blend_pool;
    expect(blend).toBeDefined();
    const e = await relayerError(submitTransaction(deps(rpc), sorobanSpec(blend ?? "")));
    expect(e.code).toBe("INTERNAL");
    expect(rpc.getAccountCalls).toBe(0);
  });

  it("(9) getAccount con fallos de red transitorios se reintenta; permanente → RPC_UNREACHABLE", async () => {
    class FlakyRpc extends FakeRpc {
      failures = 0;
      override async getAccount(address: string): Promise<Account> {
        if (this.failures > 0) {
          this.failures -= 1;
          throw new Error("fetch failed");
        }
        return super.getAccount(address);
      }
    }
    const ok = new FlakyRpc();
    ok.failures = 2;
    ok.sendQueue = [sendPending()];
    ok.getQueue = [getSuccess()];
    await expect(submitTransaction(deps(ok), sorobanSpec(config.contracts.pool))).resolves.toMatchObject({
      ledger: 4_365_434,
    });

    const dead = new FlakyRpc();
    dead.failures = 100;
    const e = await relayerError(submitTransaction(deps(dead), sorobanSpec(config.contracts.pool)));
    expect(e.code).toBe("RPC_UNREACHABLE");
    expect(e.details).toMatchObject({ stage: "getAccount" });
    expect(dead.sentXdrs).toHaveLength(0);
  });
});

// ── Anti doble gasto: un ERROR que no prueba que el sobre no entrara ─────────

/**
 * Las tres respuestas de un envío que no prueban que la red no aceptara el sobre,
 * ni en el primer envío: son las que stellar-core puede dar a una SEGUNDA entrega
 * de un sobre que ya entró, si no lo tiene baneado (al que aplica lo banea 10
 * ledgers y contesta TRY_AGAIN_LATER). Mira el límite de la cola
 * (txInsufficientFee: sobre todo otro nodo, tras un failover, con la cola llena) y
 * el maxTime (txTooLate) antes que la secuencia, y la secuencia gastada da txBadSeq.
 */
const NOT_PROOF = [
  { code: "txBadSeq", answer: () => sendError(txResult(xdr.TransactionResultResult.txBadSeq())) },
  { code: "txTooLate", answer: () => sendError(txResult(xdr.TransactionResultResult.txTooLate())) },
  { code: "txInsufficientFee", answer: () => sendError(txResult(xdr.TransactionResultResult.txInsufficientFee())) },
];

describe("submitTransaction — un ERROR que no prueba que el sobre no entrara no reconstruye", () => {
  it("(9) red falla en el 1er send, el reenvío responde ERROR txBadSeq → poll del hash → SUCCESS, sin rebuild", async () => {
    // Escenario real: el 1er envío SÍ llegó a la red (el timeout fue de vuelta),
    // se aplicó y consumió la secuencia; el reenvío del mismo envelope recibe
    // txBadSeq. Reconstruir aquí = segundo faucet. Debe hacer poll y encontrar SUCCESS.
    const rpc = new FakeRpc();
    rpc.sendQueue = [new Error("socket hang up"), sendError(txResult(xdr.TransactionResultResult.txBadSeq()))];
    rpc.getQueue = [getSuccess(4_365_440)];
    const result = await submitTransaction(deps(rpc), sorobanSpec(config.contracts.governance));

    expect(result.ledger).toBe(4_365_440);
    expect(rpc.getAccountCalls).toBe(1); // ni un rebuild
    expect(rpc.sentXdrs).toHaveLength(2);
    expect(rpc.sentXdrs[0]).toBe(rpc.sentXdrs[1]); // mismo envelope reenviado
    expect(result.txHash).toBe(hashOfXdr(rpc.sentXdrs[0]!));
  });

  it.each(NOT_PROOF)("[TM-DUR-05] (10) ERROR $code en el PRIMER send tampoco reconstruye: el mismo POST pudo llegar dos veces y aquel primero entrar → poll del hash → SUCCESS", async ({ answer }) => {
    // Un balanceador que reintenta, o un proveedor de RPC con failover, entrega
    // dos veces el mismo POST: la primera entrega entró y se aplicó, y el relayer
    // solo ve la respuesta de la segunda. Reconstruir = doble gasto.
    const rpc = new FakeRpc();
    rpc.sendQueue = [answer()];
    rpc.getQueue = [getSuccess(4_365_441)];
    const result = await submitTransaction(deps(rpc), sorobanSpec(config.contracts.governance));

    expect(result.ledger).toBe(4_365_441);
    expect(rpc.getAccountCalls).toBe(1); // ni un rebuild
    expect(rpc.sentXdrs).toHaveLength(1);
    expect(result.txHash).toBe(hashOfXdr(rpc.sentXdrs[0] ?? ""));
  });

  it.each(NOT_PROOF)("[TM-DUR-05] (10b) ERROR $code en el PRIMER send de un sobre que no entró: se pregunta hasta que caduca y solo entonces se reconstruye", async ({ answer }) => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [answer(), sendPending()];
    const farFuture = Math.floor(Date.now() / 1000) + 3_600;
    rpc.getQueue = [getNotFound(1), getNotFound(farFuture), getSuccess(4_365_442)];
    const clock = fakeClock();

    const result = await submitTransaction(deps(rpc, clock), sorobanSpec(config.contracts.governance));

    expect(result.ledger).toBe(4_365_442);
    expect(rpc.getAccountCalls).toBe(2);
    expect(rpc.sentXdrs).toHaveLength(2);
    expect(rpc.sentXdrs[0]).not.toBe(rpc.sentXdrs[1]);
    expect(hashOfXdr(rpc.sentXdrs[1] ?? "")).toBe(result.txHash);
    // Dos consultas por el primer sobre antes de firmar el segundo.
    expect(clock.sleeps.slice(0, 2)).toEqual([3_000, 3_000]);
  });

  it.each(NOT_PROOF)("[TM-DUR-05] (10c) ERROR $code en el PRIMER send y el hash no aparece ni caduca antes del deadline → TX_TIMEOUT con ESE hash: puede aplicarse todavía", async ({ answer }) => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [answer()];
    rpc.getDefault = getNotFound(1);

    const e = await relayerError(submitTransaction(deps(rpc), sorobanSpec(config.contracts.governance)));

    expect(e.code).toBe("TX_TIMEOUT");
    expect(e.details?.txHash).toBe(hashOfXdr(rpc.sentXdrs[0] ?? ""));
    expect(rpc.getAccountCalls).toBe(1);
    expect(rpc.sentXdrs).toHaveLength(1);
  });
});

describe("submitTransaction — un estado de envío que el SDK no conoce no es un rechazo", () => {
  /** Lo que manda un RPC más nuevo que el SDK, o un intermediario fuera de la especificación: el SDK no valida `status`. */
  const sendOdd = (status: string): SendRes => ({ ...sendPending(), status }) as unknown as SendRes;

  it("(11) estado desconocido → poll del hash → SUCCESS, sin TX_FAILED ni rebuild", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendOdd("QUEUED")];
    rpc.getQueue = [getSuccess(4_365_443)];

    const result = await submitTransaction(deps(rpc), sorobanSpec(config.contracts.governance));

    expect(result.ledger).toBe(4_365_443);
    expect(result.txHash).toBe(hashOfXdr(rpc.sentXdrs[0] ?? ""));
    expect(rpc.getAccountCalls).toBe(1);
    expect(rpc.sentXdrs).toHaveLength(1);
  });

  it("(11b) estado desconocido y el hash no aparece → TX_TIMEOUT con ese hash, sin firmar otro sobre", async () => {
    for (const status of ["QUEUED", "", "error"]) {
      const rpc = new FakeRpc();
      rpc.sendQueue = [sendOdd(status)];
      rpc.getDefault = getNotFound(1);

      const e = await relayerError(submitTransaction(deps(rpc), sorobanSpec(config.contracts.governance)));

      expect(e.code, status).toBe("TX_TIMEOUT");
      expect(e.details?.txHash, status).toBe(hashOfXdr(rpc.sentXdrs[0] ?? ""));
      expect(rpc.getAccountCalls, status).toBe(1);
      expect(rpc.sentXdrs, status).toHaveLength(1);
    }
  });
});

// ── Diario de intentos: lo que submit.ts avisa, y cuándo ─────────────────────

type JournalEvent =
  | { type: "signed"; hash: string; envelopeXdr: string; sequence: string; maxTime: number; sentBefore: number }
  | { type: "settled"; hash: string; state: string; ledger?: number | undefined; txResult?: string | undefined };

/** Un diario que solo apunta lo que le avisan, con cuántos envíos había salido ya en ese momento. */
function recordingJournal(rpc: FakeRpc): { journal: AttemptJournal; events: JournalEvent[] } {
  const events: JournalEvent[] = [];
  return {
    events,
    journal: {
      signed: (a) => {
        events.push({ type: "signed", ...a, sentBefore: rpc.sentXdrs.length });
      },
      settled: (hash, o) => {
        events.push({ type: "settled", hash, ...o });
      },
    },
  };
}

const journaled = (rpc: FakeRpc, journal: AttemptJournal, clock = fakeClock()): SubmitDeps => ({ ...deps(rpc, clock), journal });
const kinds = (events: JournalEvent[]): string[] => events.map((e) => (e.type === "signed" ? "signed" : `settled:${e.state}`));

describe("submitTransaction — diario de intentos", () => {
  it("[TM-DUR-05] `signed` llega con el sobre ya firmado y ANTES del primer envío: hash, XDR, secuencia y maxTime son los del sobre que sale", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending()];
    rpc.getQueue = [getSuccess(4_365_434)];
    const { journal, events } = recordingJournal(rpc);

    const result = await submitTransaction(journaled(rpc, journal), sorobanSpec(config.contracts.governance));

    const [signed, settled] = events;
    if (signed?.type !== "signed") throw new Error("el primer aviso debía ser `signed`");
    expect(signed.sentBefore).toBe(0);
    expect(signed.envelopeXdr).toBe(rpc.sentXdrs[0]);
    const tx = new Transaction(signed.envelopeXdr, Networks.TESTNET);
    expect(tx.signatures).toHaveLength(1);
    expect(signed.hash).toBe(Buffer.from(tx.hash()).toString("hex"));
    expect(signed.hash).toBe(result.txHash);
    expect(signed.sequence).toBe(tx.sequence);
    expect(signed.sequence).toBe("1002");
    expect(signed.maxTime).toBe(Number(tx.timeBounds?.maxTime));
    expect(signed.maxTime).toBeGreaterThan(Math.floor(Date.now() / 1000));
    // Y el resultado, una sola vez, con su ledger.
    expect(settled).toEqual({ type: "settled", hash: result.txHash, state: "success", ledger: 4_365_434 });
    expect(events).toHaveLength(2);
  });

  it("[TM-DUR-05] si `signed` lanza, el sobre no sale: ni un envío, ni una consulta", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending()];
    const refused = new RelayerError("INTERNAL", "el diario no lo admite");
    const journal: AttemptJournal = {
      signed: () => {
        throw refused;
      },
      settled: () => {
        throw new Error("no hay nada que asentar");
      },
    };

    await expect(submitTransaction(journaled(rpc, journal), sorobanSpec(config.contracts.governance))).rejects.toBe(refused);
    expect(rpc.sentXdrs).toEqual([]);
    expect(rpc.getCalls).toBe(0);
  });

  it("aplicado con fallo: `failed` con su ledger y el nombre del resultado, antes de devolver el error", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending()];
    rpc.getQueue = [getFailed(txResult(xdr.TransactionResultResult.txFailed([])), 4_365_435)];
    const { journal, events } = recordingJournal(rpc);

    const e = await relayerError(submitTransaction(journaled(rpc, journal), sorobanSpec(config.contracts.governance)));
    expect(e.code).toBe("TX_FAILED");
    expect(kinds(events)).toEqual(["signed", "settled:failed"]);
    expect(events[1]).toMatchObject({ hash: e.details?.txHash, ledger: 4_365_435, txResult: "txFailed" });
  });

  it("[TM-DUR-05] `rejected` solo si el PRIMER envío devuelve un ERROR que prueba que el sobre no entró; el sobre reconstruido se avisa antes de salir, como el primero", async () => {
    // Un ERROR que la red da después de mirar la secuencia: el sobre no entró, y es definitivo.
    const refused = new FakeRpc();
    refused.sendQueue = [sendError(txResult(xdr.TransactionResultResult.txInsufficientBalance()))];
    const final = recordingJournal(refused);
    const e = await relayerError(submitTransaction(journaled(refused, final.journal), sorobanSpec(config.contracts.governance)));
    expect(e).toMatchObject({ code: "TX_FAILED", details: { txResult: "txInsufficientBalance" } });
    expect(kinds(final.events)).toEqual(["signed", "settled:rejected"]);
    expect(final.events[1]).toEqual({ type: "settled", hash: final.events[0]?.hash, state: "rejected", txResult: "txInsufficientBalance" });

    // Un txInsufficientFee no lo prueba: se pregunta por el hash, el sobre caduca y solo entonces sale otro.
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendError(txResult(xdr.TransactionResultResult.txInsufficientFee())), sendPending()];
    const farFuture = Math.floor(Date.now() / 1000) + 3_600;
    rpc.getQueue = [getNotFound(farFuture), getSuccess(4_365_441)];
    const { journal, events } = recordingJournal(rpc);

    const result = await submitTransaction(journaled(rpc, journal), sorobanSpec(config.contracts.governance));

    expect(kinds(events)).toEqual(["signed", "settled:expired", "signed", "settled:success"]);
    const [first, expired, second, done] = events;
    if (first?.type !== "signed" || second?.type !== "signed") throw new Error("se esperaban dos sobres");
    expect(expired).toEqual({ type: "settled", hash: first.hash, state: "expired", txResult: "txTooLate" });
    // El segundo sobre es otro, y también se anotó antes de enviarse.
    expect(second.hash).not.toBe(first.hash);
    expect(second.sentBefore).toBe(1);
    expect(second.envelopeXdr).toBe(rpc.sentXdrs[1]);
    expect(done).toMatchObject({ hash: second.hash, state: "success" });
    expect(result.txHash).toBe(second.hash);
  });

  it("[TM-DUR-05] un ERROR después de un reenvío no asienta nada: aquel primer envío pudo llegar", async () => {
    // txBadSeq tras un corte de red: se pasa a preguntar por el hash, y lo que se asienta es lo que diga la red.
    const rpc = new FakeRpc();
    rpc.sendQueue = [new Error("socket hang up"), sendError(txResult(xdr.TransactionResultResult.txBadSeq()))];
    rpc.getQueue = [getSuccess(4_365_440)];
    const recovered = recordingJournal(rpc);
    await submitTransaction(journaled(rpc, recovered.journal), sorobanSpec(config.contracts.governance));
    expect(kinds(recovered.events)).toEqual(["signed", "settled:success"]);

    // Un ERROR que no admite reconstrucción, tras un TRY_AGAIN_LATER: sale el error y el sobre queda sin resultado.
    const rpc2 = new FakeRpc();
    rpc2.sendQueue = [sendTryAgain(), sendError(txResult(xdr.TransactionResultResult.txInternalError()))];
    const unknown = recordingJournal(rpc2);
    const e = await relayerError(submitTransaction(journaled(rpc2, unknown.journal), sorobanSpec(config.contracts.governance)));
    expect(e).toMatchObject({ code: "TX_FAILED", details: { stage: "send", txResult: "txInternalError" } });
    expect(kinds(unknown.events)).toEqual(["signed"]);
  });

  it.each(NOT_PROOF)("[TM-DUR-05] un $code en el PRIMER envío no asienta `rejected`: puede ser la segunda entrega del mismo POST, con el sobre ya aplicado; se asienta lo que diga la red", async ({ answer }) => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [answer()];
    rpc.getQueue = [getSuccess(4_365_444)];
    const { journal, events } = recordingJournal(rpc);

    const result = await submitTransaction(journaled(rpc, journal), sorobanSpec(config.contracts.governance));

    expect(kinds(events)).toEqual(["signed", "settled:success"]);
    expect(events[1]).toMatchObject({ hash: events[0]?.hash, ledger: 4_365_444 });
    expect(result.txHash).toBe(events[0]?.hash);
  });

  it("[TM-DUR-05] un estado de envío que el SDK no conoce no asienta nada hasta que la red diga qué pasó con el sobre", async () => {
    const odd = (): SendRes => ({ ...sendPending(), status: "QUEUED" }) as unknown as SendRes;
    const rpc = new FakeRpc();
    rpc.sendQueue = [odd()];
    rpc.getQueue = [getSuccess(4_365_445)];
    const applied = recordingJournal(rpc);
    await submitTransaction(journaled(rpc, applied.journal), sorobanSpec(config.contracts.governance));
    expect(kinds(applied.events)).toEqual(["signed", "settled:success"]);

    // Y si no aparece: TX_TIMEOUT con su hash, y el sobre sigue pendiente.
    const rpc2 = new FakeRpc();
    rpc2.sendQueue = [odd()];
    rpc2.getDefault = getNotFound(1);
    const flying = recordingJournal(rpc2);
    const e = await relayerError(submitTransaction(journaled(rpc2, flying.journal), sorobanSpec(config.contracts.governance)));
    expect(e).toMatchObject({ code: "TX_TIMEOUT", details: { txHash: flying.events[0]?.hash } });
    expect(kinds(flying.events)).toEqual(["signed"]);
  });

  it("[TM-DUR-05] si se acaba el tiempo con el sobre en vuelo, o el RPC no deja enviarlo, no se asienta nada: sigue pendiente", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending()];
    rpc.getDefault = getNotFound(1);
    const flying = recordingJournal(rpc);
    const timeout = await relayerError(submitTransaction(journaled(rpc, flying.journal), sorobanSpec(config.contracts.governance)));
    expect(timeout.code).toBe("TX_TIMEOUT");
    expect(kinds(flying.events)).toEqual(["signed"]);
    expect(timeout.details?.txHash).toBe(flying.events[0]?.hash);

    const rpc2 = new FakeRpc();
    rpc2.sendQueue = Array.from({ length: 5 }, () => new Error("ECONNRESET"));
    const unsent = recordingJournal(rpc2);
    const unreachable = await relayerError(submitTransaction(journaled(rpc2, unsent.journal), sorobanSpec(config.contracts.governance)));
    expect(unreachable.code).toBe("RPC_UNREACHABLE");
    expect(rpc2.sentXdrs).toHaveLength(5);
    expect(kinds(unsent.events)).toEqual(["signed"]);
    expect(unreachable.details?.txHash).toBe(unsent.events[0]?.hash);
  });

  it("\"caducó\" (NOT_FOUND con un ledger posterior a maxTime) se avisa como `expired`; qué hacer con ello lo decide el diario", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending(), sendPending()];
    const farFuture = Math.floor(Date.now() / 1000) + 3_600;
    rpc.getQueue = [getNotFound(farFuture), getSuccess(4_365_450)];
    const { journal, events } = recordingJournal(rpc);

    await submitTransaction(journaled(rpc, journal), sorobanSpec(config.contracts.governance));
    expect(kinds(events)).toEqual(["signed", "settled:expired", "signed", "settled:success"]);
    expect(events[1]).toMatchObject({ hash: events[0]?.hash, txResult: "txTooLate" });
  });

  it("[TM-DUR-05] con el diario real ese \"caducó\" no basta: el segundo sobre no llega a firmarse y el primero sigue pendiente", async () => {
    // El mismo guion que el test anterior. submit.ts no mira si la historia del
    // RPC cubre la vida del sobre, así que su NOT_FOUND no prueba que no se aplicara.
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending(), sendPending()];
    const farFuture = Math.floor(Date.now() / 1000) + 3_600;
    rpc.getQueue = [getNotFound(farFuture), getSuccess(4_365_450)];
    const store = new Journal(freshDatabase());
    const jobId = store.accept({
      kind: "mint",
      scope: "mint",
      requestHash: "h1",
      payload: encodePayload({ address: "GABC" }),
      ttlMs: 86_400_000,
    });

    const e = await relayerError(submitTransaction(journaled(rpc, store.forJob(jobId)), sorobanSpec(config.contracts.governance)));

    expect(e).toMatchObject({ code: "TX_TIMEOUT", retryable: true, details: { txHash: null, stage: "pending" } });
    // Se llegó a pedir la secuencia y a simular, pero no salió un segundo sobre.
    expect(rpc.getAccountCalls).toBe(2);
    expect(rpc.sentXdrs).toHaveLength(1);
    expect(store.attempts(jobId)).toMatchObject([{ state: "pending", txHash: hashOfXdr(rpc.sentXdrs[0] ?? "") }]);
    expect(store.get(jobId)?.state).toBe("in_flight");
    expect(store.fail(jobId, e)).toBe(false);
  });
});

// ── La hora de la red sin getLatestLedger (D-18) ─────────────────────────────

describe("submitTransaction — la hora del último ledger (D-18)", () => {
  /** NOT_FOUND como lo manda un RPC que no incluye la hora del último ledger en la respuesta. */
  const notFoundWithoutTime = (): GetRes => ({ ...getNotFound(), latestLedgerCloseTime: undefined }) as unknown as GetRes;

  it("[D-18] el envío no usa `getLatestLedger`: aunque el SDK no sepa decodificar la cabecera del ledger, la transacción sale y se confirma", async () => {
    // Regresión del Protocolo 30 llevada al envío: con el SDK 17.0.1, getLatestLedger lanzaba este error en cada ledger.
    const rpc = new FakeRpc();
    rpc.latestLedgerError = new Error("StellarValue.ext.v: unknown enum value 3");
    rpc.sendQueue = [sendPending()];
    rpc.getQueue = [notFoundWithoutTime(), getNotFound(), getSuccess(4_365_434)];

    const result = await submitTransaction(deps(rpc), sorobanSpec(config.contracts.governance));

    expect(result.ledger).toBe(4_365_434);
    expect(rpc.latestLedgerCalls).toBe(0);
    // La hora que faltaba en la primera respuesta se pidió a getHealth (JSON plano, sin XDR).
    expect(rpc.healthCalls).toBe(1);
  });

  it("[D-18] `RpcLike` ya no tiene `getLatestLedger`: no se puede volver a llamar por descuido", () => {
    // @ts-expect-error — el método se retiró de la interfaz que usa submit.ts.
    type Removed = RpcLike["getLatestLedger"];
    const names: Array<keyof RpcLike> = ["getAccount", "simulateTransaction", "sendTransaction", "getTransaction", "getHealth"];
    expect(names).toHaveLength(5);
    const removed: Removed | undefined = undefined;
    expect(removed).toBeUndefined();
  });

  it("[D-18] si la respuesta no trae la hora, vale la de `getHealth`, que llega como texto: un sobre vencido se detecta igual", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending(), sendPending()];
    rpc.getQueue = [notFoundWithoutTime(), getSuccess(4_365_450)];
    rpc.healthCloseTime = String(Math.floor(Date.now() / 1000) + 3_600);
    const { journal, events } = recordingJournal(rpc);

    const result = await submitTransaction(journaled(rpc, journal), sorobanSpec(config.contracts.governance));

    expect(result.ledger).toBe(4_365_450);
    expect(rpc.healthCalls).toBe(1);
    expect(rpc.latestLedgerCalls).toBe(0);
    expect(kinds(events)).toEqual(["signed", "settled:expired", "signed", "settled:success"]);
  });

  it("[TM-DUR-05] sin la hora de la red (ni en la respuesta ni en `getHealth`, o con `getHealth` caído) no se declara vencido: manda el deadline", async () => {
    for (const prepare of [
      (_rpc: FakeRpc) => undefined,
      (rpc: FakeRpc) => {
        rpc.healthError = new Error("getHealth caído");
      },
      (rpc: FakeRpc) => {
        rpc.healthCloseTime = "no es una hora";
      },
    ]) {
      const rpc = new FakeRpc();
      prepare(rpc);
      rpc.sendQueue = [sendPending()];
      rpc.getDefault = notFoundWithoutTime();
      const { journal, events } = recordingJournal(rpc);

      const e = await relayerError(submitTransaction(journaled(rpc, journal), sorobanSpec(config.contracts.governance)));

      expect(e.code).toBe("TX_TIMEOUT");
      expect(e.details?.txHash).toBe(hashOfXdr(rpc.sentXdrs[0] ?? ""));
      expect(rpc.getAccountCalls).toBe(1);
      expect(rpc.sentXdrs).toHaveLength(1);
      expect(rpc.healthCalls).toBeGreaterThan(0);
      expect(kinds(events)).toEqual(["signed"]);
    }
  });

  it("sin presupuesto para preguntar a `getHealth` → TX_TIMEOUT con el hash en vuelo, antes de hacer la llamada", async () => {
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending()];
    rpc.getDefault = notFoundWithoutTime();
    const clock = fakeClock();
    // Cada llamada tarda 13 s: tras la cuarta consulta quedan 2 s, menos que el timeout HTTP de otra llamada.
    rpc.latencyMs = 13_000;
    rpc.tick = clock.advance;

    const e = await relayerError(submitTransaction(deps(rpc, clock), sorobanSpec(config.contracts.governance)));

    expect(e.code).toBe("TX_TIMEOUT");
    expect(e.details).toMatchObject({ txHash: hashOfXdr(rpc.sentXdrs[0] ?? ""), stage: "getHealth" });
  });
});

// ── createStellarService: preflights y orden cupo → cola ─────────────────────

describe("createStellarService — preflights del faucet y orden assertCapacity → afterPreflight → enqueue", () => {
  function makeService(rpc: FakeRpc, horizon: FakeHorizon, queue?: SerialQueue, signerAuthorized?: boolean | null) {
    return createStellarService({
      config,
      signerKeypair,
      logger,
      clients: { rpc: rpc as unknown as sdkRpc.Server, horizon: horizon as unknown as Horizon.Server },
      ...(queue ? { queue } : {}),
      ...(signerAuthorized !== undefined ? { signerAuthorized } : {}),
    });
  }

  /** Horizon con el admin fondeado (100 USDC) y `dest` con trustline autorizada. */
  function fundedHorizon(dest?: string): FakeHorizon {
    const horizon = new FakeHorizon();
    horizon.accounts.set(admin.publicKey(), [usdcLine("100.0000000")]);
    if (dest) horizon.accounts.set(dest, [usdcLine("0.0000000")]);
    return horizon;
  }

  it("(11) con la cola al cap, faucet rechaza QUEUE_FULL SIN invocar afterPreflight (el cupo no se quema)", async () => {
    const queue = new SerialQueue({ cap: 1, jobTimeoutMs: config.jobTimeoutMs, logger });
    let release!: () => void;
    const blocker = queue.enqueue(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      "bloqueo",
    );
    const dest = Keypair.random().publicKey();
    const rpc = new FakeRpc();
    const service = makeService(rpc, fundedHorizon(dest), queue);
    const afterPreflight = vi.fn();

    const e = await relayerError(service.faucet({ address: dest }, { afterPreflight }));
    expect(e.code).toBe("QUEUE_FULL");
    expect(e.http).toBe(503);
    expect(afterPreflight).not.toHaveBeenCalled();
    expect(queue.pending()).toBe(1);
    expect(rpc.getAccountCalls).toBe(0);

    release();
    await blocker;
    await queue.drain(); // el contador baja un microtask después de resolver el job
    expect(queue.pending()).toBe(0);
  });

  it("(11b) con sitio: afterPreflight se invoca una vez, tras los preflights y antes del submit; si lanza, no se encola nada", async () => {
    const dest = Keypair.random().publicKey();
    const rpc = new FakeRpc();
    rpc.sendQueue = [sendPending()];
    rpc.getQueue = [getSuccess(4_365_460)];
    const queue = new SerialQueue({ cap: 5, jobTimeoutMs: config.jobTimeoutMs, logger });
    const service = makeService(rpc, fundedHorizon(dest), queue);
    const seen: number[] = [];
    const afterPreflight = vi.fn(() => {
      seen.push(rpc.getAccountCalls); // 0: todavía no ha arrancado el submit
    });

    const result = await service.faucet({ address: dest }, { afterPreflight });
    expect(result.method).toBe("payment");
    expect(result.ledger).toBe(4_365_460);
    expect(afterPreflight).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([0]);

    // Hook que lanza (RATE_LIMITED): aborta sin encolar ni tocar el RPC.
    const rpc2 = new FakeRpc();
    const queue2 = new SerialQueue({ cap: 5, jobTimeoutMs: config.jobTimeoutMs, logger });
    const service2 = makeService(rpc2, fundedHorizon(dest), queue2);
    const e = await relayerError(
      service2.faucet(
        { address: dest },
        {
          afterPreflight: () => {
            throw new RelayerError("RATE_LIMITED", "cupo");
          },
        },
      ),
    );
    expect(e.code).toBe("RATE_LIMITED");
    expect(queue2.pending()).toBe(0);
    expect(rpc2.getAccountCalls).toBe(0);
  });

  it("(12) faucet a un C… no desplegado → 404 ACCOUNT_NOT_FOUND antes de mirar Horizon, sin cupo ni submit", async () => {
    const missing = StrKey.encodeContract(new Uint8Array(32).fill(9));
    const rpc = new FakeRpc();
    rpc.contractInstance = "missing";
    const horizon = fundedHorizon();
    const service = makeService(rpc, horizon);
    const afterPreflight = vi.fn();

    const e = await relayerError(service.faucet({ address: missing }, { afterPreflight }));
    expect(e.code).toBe("ACCOUNT_NOT_FOUND");
    expect(e.http).toBe(404);
    expect(e.message).toContain("smart account");
    expect(e.details).toEqual({ address: missing });
    expect(rpc.contractInstanceCalls).toEqual([missing]);
    expect(horizon.calls).toHaveLength(0);
    expect(afterPreflight).not.toHaveBeenCalled();
    expect(rpc.sentXdrs).toHaveLength(0);
  });

  it("(12b) faucet a un C… desplegado → pasa el preflight y envía el transfer del SAC (method sac_transfer)", async () => {
    const deployed = StrKey.encodeContract(new Uint8Array(32).fill(3));
    const rpc = new FakeRpc();
    rpc.contractInstance = "exists";
    rpc.sendQueue = [sendPending()];
    rpc.getQueue = [getSuccess(4_365_470)];
    const service = makeService(rpc, fundedHorizon());
    const afterPreflight = vi.fn();

    const result = await service.faucet({ address: deployed }, { afterPreflight });
    expect(result.method).toBe("sac_transfer");
    expect(result.ledger).toBe(4_365_470);
    expect(afterPreflight).toHaveBeenCalledTimes(1);
    expect(rpc.contractInstanceCalls).toEqual([deployed]);
    const tx = new Transaction(rpc.sentXdrs[0] ?? "", Networks.TESTNET);
    expect(tx.operations[0]?.type).toBe("invokeHostFunction");
  });

  it("(12c) RPC caído en getContractInstance → RPC_UNREACHABLE con solo { stage } (sin texto crudo de red)", async () => {
    const rpc = new FakeRpc();
    rpc.contractInstance = new Error("ECONNREFUSED 10.0.0.7:443 detalle-interno");
    const service = makeService(rpc, fundedHorizon());

    const e = await relayerError(service.faucet({ address: StrKey.encodeContract(new Uint8Array(32).fill(5)) }));
    expect(e.code).toBe("RPC_UNREACHABLE");
    expect(e.details).toEqual({ stage: "getContractInstance" });
    expect(JSON.stringify(e.toBody())).not.toContain("detalle-interno");
  });

  it("(12d) Horizon caído en el preflight de una G… → RPC_UNREACHABLE con solo { stage }", async () => {
    const horizon = new FakeHorizon();
    horizon.failWith = new Error("socket hang up host-interno");
    const service = makeService(new FakeRpc(), horizon);

    const e = await relayerError(service.faucet({ address: Keypair.random().publicKey() }));
    expect(e.code).toBe("RPC_UNREACHABLE");
    expect(e.details).toEqual({ stage: "horizon.loadAccount" });
    expect(JSON.stringify(e.toBody())).not.toContain("host-interno");
  });

  it("(13) register-merchant: get_merchant con restorePreamble = el comercio existe (archivado) → MERCHANT_EXISTS, no RESTORE_REQUIRED", async () => {
    const rpc = new FakeRpc();
    rpc.sim = {
      ...(simOk() as sdkRpc.Api.SimulateTransactionSuccessResponse),
      restorePreamble: { minResourceFee: "1", transactionData: new SorobanDataBuilder() },
    } as sdkRpc.Api.SimulateTransactionRestoreResponse;
    const service = makeService(rpc, fundedHorizon());
    const afterPreflight = vi.fn();

    const e = await relayerError(
      service.registerMerchant(
        {
          address: Keypair.random().publicKey(),
          name: "Cafe Archivado",
          barrioId: "ce".repeat(32),
          latE6: 10_421_500,
          lngE6: -75_547_800,
          category: "cafe",
        },
        { afterPreflight },
      ),
    );
    expect(e.code).toBe("MERCHANT_EXISTS");
    expect(e.http).toBe(409);
    expect(afterPreflight).not.toHaveBeenCalled();
    expect(rpc.simulated).toHaveLength(1); // solo la lectura get_merchant
    expect(rpc.sentXdrs).toHaveLength(0);
  });

  // ── health(): ¿la clave del relayer puede firmar por la cuenta admin? ──────

  /** Cuenta admin ya rotada: la maestra con peso 0 y el firmante del relayer con peso 1, umbrales 1/1/1. */
  const rotatedAccount = (): SignerAccountLike => ({
    signers: [
      { key: signer.publicKey(), weight: 1 },
      { key: admin.publicKey(), weight: 0 },
    ],
    thresholds: { low_threshold: 1, med_threshold: 1 },
  });

  it("(14) health(): signerAuthorized sigue al ledger — null sin verificar, true con peso suficiente, false si la cuenta retira al firmante", async () => {
    const horizon = fundedHorizon();
    const service = makeService(new FakeRpc(), horizon);

    // Horizon no trae signers/thresholds: no se puede verificar → "no verificado".
    expect((await service.health()).signerAuthorized).toBeNull();

    horizon.multisig.set(admin.publicKey(), rotatedAccount());
    expect(await service.health()).toEqual({
      protocolVersion: 28,
      latestLedger: 100,
      adminUsdcStroops: "1000000000",
      signerAuthorized: true,
    });

    // Una lectura que no se puede verificar NO degrada el último estado verificado.
    horizon.multisig.delete(admin.publicKey());
    expect((await service.health()).signerAuthorized).toBe(true);

    // La cuenta retira al firmante (p. ej. otra rotación sin redeploy del relayer).
    horizon.multisig.set(admin.publicKey(), {
      signers: [{ key: admin.publicKey(), weight: 1 }],
      thresholds: { low_threshold: 1, med_threshold: 1 },
    });
    expect((await service.health()).signerAuthorized).toBe(false);

    // …y lo vuelve a autorizar.
    horizon.multisig.set(admin.publicKey(), rotatedAccount());
    expect((await service.health()).signerAuthorized).toBe(true);

    // Siempre se consulta la CUENTA admin; la clave del firmante no es una cuenta.
    expect(new Set(horizon.calls)).toEqual(new Set([admin.publicKey()]));
  });

  it("(14b) health(): parte del resultado del arranque y lo conserva mientras no haya una lectura que lo confirme o lo desmienta", async () => {
    const verifiedAtBoot = makeService(new FakeRpc(), fundedHorizon(), undefined, true);
    expect((await verifiedAtBoot.health()).signerAuthorized).toBe(true);

    const unknownAtBoot = makeService(new FakeRpc(), fundedHorizon(), undefined, null);
    expect((await unknownAtBoot.health()).signerAuthorized).toBeNull();
  });

  it("(14c) health(): con Horizon caído sigue saliendo RPC_UNREACHABLE; la verificación del firmante no lanza ni cambia el error", async () => {
    const horizon = fundedHorizon();
    horizon.multisig.set(admin.publicKey(), rotatedAccount());
    const service = makeService(new FakeRpc(), horizon);
    expect((await service.health()).signerAuthorized).toBe(true);

    horizon.failWith = new Error("socket hang up host-interno");
    const e = await relayerError(service.health());
    expect(e.code).toBe("RPC_UNREACHABLE");
    expect(e.details).toEqual({ stage: "horizon.loadAccount" });

    // Al volver Horizon, el estado verificado sigue ahí.
    horizon.failWith = undefined;
    expect((await service.health()).signerAuthorized).toBe(true);
  });

  it("(14d) health(): no llama a getLatestLedger — un SDK que no sabe decodificar la cabecera del ledger no tumba el health", async () => {
    // Regresión del Protocolo 30: con el SDK 17.0.1, getLatestLedger lanzaba
    // este error en cada ledger de testnet y /v1/health respondía 503.
    const rpc = new FakeRpc();
    rpc.latestLedgerError = new Error("StellarValue.ext.v: unknown enum value 3");
    rpc.protocolVersion = "30";
    const service = makeService(rpc, fundedHorizon());

    expect(await service.health()).toMatchObject({ protocolVersion: 30, latestLedger: 100 });
    expect(rpc.latestLedgerCalls).toBe(0);
  });

  it("(14e) health(): si la red va por delante del protocolo verificado, sigue respondiendo y avisa UNA vez por protocolo", async () => {
    const warn = vi.fn();
    const spy = { ...logger, warn, info: vi.fn(), error: vi.fn() } as unknown as typeof logger;
    const rpc = new FakeRpc();
    const service = createStellarService({
      config,
      signerKeypair,
      logger: spy,
      clients: { rpc: rpc as unknown as sdkRpc.Server, horizon: fundedHorizon() as unknown as Horizon.Server },
    });
    const protocolWarnings = () => warn.mock.calls.filter(([fields]) => (fields as { verifiedProtocol?: number }).verifiedProtocol !== undefined);

    rpc.protocolVersion = String(VERIFIED_PROTOCOL);
    await service.health();
    expect(protocolWarnings()).toHaveLength(0);

    rpc.protocolVersion = String(VERIFIED_PROTOCOL + 1);
    expect((await service.health()).protocolVersion).toBe(VERIFIED_PROTOCOL + 1);
    await service.health();
    expect(protocolWarnings()).toHaveLength(1);
    expect(protocolWarnings()[0]?.[0]).toMatchObject({ protocolVersion: VERIFIED_PROTOCOL + 1, verifiedProtocol: VERIFIED_PROTOCOL });

    // Otro upgrade: otro aviso.
    rpc.protocolVersion = String(VERIFIED_PROTOCOL + 2);
    await service.health();
    expect(protocolWarnings()).toHaveLength(2);
  });
});
