/**
 * La cuenta firmante (D-19): la cuenta por la que firma el relayer. En v1 es el
 * admin; en v2, el operador. De ella sale el origen de cada transacción, contra
 * ella se verifica el firmante (al arrancar y en /v1/health), desde ella se
 * simulan las lecturas previas, de ella sale el saldo que enciende el faucet y
 * con ella se forma la audiencia que firma el operador.
 *
 * Todo con el servicio y el envío REALES (src/stellar) sobre un RPC y un Horizon
 * de mentira que apuntan qué cuenta se les pidió.
 */
import { readFileSync } from "node:fs";
import {
  Account,
  Address,
  Contract,
  type Horizon,
  Keypair,
  Networks,
  type Operation,
  StrKey,
  type Transaction,
  TransactionBuilder,
  rpc as sdkRpc,
} from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { type Config, loadConfig } from "../src/config.js";
import { RelayerError } from "../src/errors.js";
import { createLogger } from "../src/logger.js";
import { createStellarService } from "../src/stellar/service.js";
import { operatorAudience } from "../src/operator/auth.js";
import { sqliteState } from "../src/state.js";
import { type SignerAccountLike, type SignerHorizonLike, verifySignerAuthority } from "../src/stellar/signer.js";
import { submitTransaction } from "../src/stellar/submit.js";
import { makeApp, testEnv } from "./helpers/app.js";
import { freshDatabase } from "./helpers/db.js";
import { deploymentV2, sacOf, writeDeployments } from "./helpers/deployments.js";
import { OPERATOR_ENV, operatorRequest } from "./helpers/operator.js";
import { drive, fakeTime } from "./helpers/relayer.js";
import { simOk } from "./helpers/sim.js";

const logger = createLogger("silent");
const V1 = JSON.parse(readFileSync(new URL("../config/deployments.testnet.json", import.meta.url), "utf8")) as Record<string, string>;

interface Setup {
  config: Config;
  signer: Keypair;
  /** La cuenta por la que debe firmar: el admin en v1, el operador en v2. */
  expected: string;
  /** En v2, la cuenta admin: no debe ser nunca el origen de nada. */
  admin: string | undefined;
}

/** El relayer configurado con cada esquema, con un firmante que no es la maestra de la cuenta (como tras una rotación). */
function setup(schema: 1 | 2, extra: Record<string, string> = {}): Setup {
  const signer = Keypair.random();
  if (schema === 1) {
    const admin = Keypair.random().publicKey();
    const { config } = loadConfig(testEnv({ ...extra, DEPLOYMENTS_FILE: writeDeployments({ ...V1, admin }), RELAYER_SIGNER_SECRET: signer.secret() }));
    return { config, signer, expected: admin, admin: undefined };
  }
  const v2 = deploymentV2();
  // Un activo que no es USDC: lo que paga el faucet sale del archivo, no del USDC de v1.
  const { issuer } = v2.json.asset;
  const json = { ...v2.json, asset: { contract: sacOf("EURC", issuer), code: "EURC", issuer } };
  const { config } = loadConfig(testEnv({ ...extra, DEPLOYMENTS_FILE: writeDeployments(json), RELAYER_SIGNER_SECRET: signer.secret() }));
  return { config, signer, expected: v2.operator.publicKey(), admin: v2.admin.publicKey() };
}

/** RPC de mentira que apunta qué cuenta se le pidió y qué sobres recibió; todo envío se confirma. */
class RecordingRpc {
  readonly accounts: string[] = [];
  readonly simulated: Transaction[] = [];
  readonly sent: Transaction[] = [];
  async getAccount(address: string): Promise<Account> {
    this.accounts.push(address);
    return new Account(address, "1000");
  }
  async simulateTransaction(tx: Transaction): Promise<sdkRpc.Api.SimulateTransactionResponse> {
    this.simulated.push(tx);
    return simOk();
  }
  async sendTransaction(tx: Transaction): Promise<sdkRpc.Api.SendTransactionResponse> {
    this.sent.push(tx);
    return { status: "PENDING", hash: "", latestLedger: 100, latestLedgerCloseTime: 1 };
  }
  async getTransaction(_hash: string): Promise<sdkRpc.Api.GetTransactionResponse> {
    return {
      status: sdkRpc.Api.GetTransactionStatus.SUCCESS,
      txHash: "",
      ledger: 200,
      latestLedger: 200,
      latestLedgerCloseTime: 1,
    } as unknown as sdkRpc.Api.GetTransactionResponse;
  }
  async getNetwork(): Promise<{ passphrase: string; protocolVersion: string }> {
    return { passphrase: Networks.TESTNET, protocolVersion: "28" };
  }
  async getHealth(): Promise<{ status: string; latestLedger: number }> {
    return { status: "healthy", latestLedger: 100 };
  }
  async getContractInstance(_contractId: string): Promise<unknown> {
    return { executable: { type: "contractExecutableWasm" } };
  }
}

/** Horizon de mentira: cuentas con sus saldos y, si se dan, sus firmantes. Una cuenta que no tiene, 404. */
class RecordingHorizon {
  readonly calls: string[] = [];
  readonly balances = new Map<string, Horizon.HorizonApi.BalanceLine[]>();
  readonly signers = new Map<string, SignerAccountLike>();
  async loadAccount(accountId: string): Promise<{ balances: Horizon.HorizonApi.BalanceLine[] } & Partial<SignerAccountLike>> {
    this.calls.push(accountId);
    const balances = this.balances.get(accountId);
    if (balances === undefined) throw Object.assign(new Error("Not Found"), { response: { status: 404 } });
    return { balances, ...this.signers.get(accountId) };
  }
}

/** Una línea de saldo de un activo de cuatro letras (código y emisor). */
function balanceLine(code: string, issuer: string, balance: string, authorized = true): Horizon.HorizonApi.BalanceLine {
  return {
    asset_type: "credit_alphanum4",
    asset_code: code,
    asset_issuer: issuer,
    balance,
    is_authorized: authorized,
  } as unknown as Horizon.HorizonApi.BalanceLine;
}

/** Una línea de saldo del activo de la configuración (código y emisor). */
function assetLine(config: Config, balance: string): Horizon.HorizonApi.BalanceLine {
  return balanceLine(config.asset.code, config.asset.issuer, balance);
}

/** El nombre de la función y el primer argumento (una dirección) de la llamada a un contrato de un sobre. */
function contractCall(tx: Transaction | undefined): { fn: string; firstArg: string } {
  const op = tx?.operations[0];
  if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw new Error("no es una llamada a un contrato");
  const call = op.func.invokeContract;
  const [first] = call.args;
  if (first === undefined) throw new Error("la llamada no tiene argumentos");
  return { fn: call.functionName.toString(), firstArg: Address.fromScVal(first).toString() };
}

function service(s: Setup, rpc: RecordingRpc, horizon: RecordingHorizon) {
  return createStellarService({
    config: s.config,
    signerKeypair: s.signer,
    logger,
    clients: { rpc: rpc as unknown as sdkRpc.Server, horizon: horizon as unknown as Horizon.Server },
  });
}

/** La cuenta con el firmante dado, con peso suficiente. */
const accountSignedBy = (signer: Keypair): SignerAccountLike => ({
  signers: [{ key: signer.publicKey(), weight: 1 }],
  thresholds: { low_threshold: 1, med_threshold: 1 },
});

describe.each([
  [1, "el admin, como en la 0.4.0"],
  [2, "el operador"],
] as const)("esquema %i: la cuenta firmante es %s", (schema: 1 | 2, _who: string) => {
  it("el origen del sobre es la cuenta firmante y la única firma es la de la clave del relayer", async () => {
    const s = setup(schema);
    const rpc = new RecordingRpc();
    let t = 1_700_000_000_000;
    const pool = s.config.contracts.pool;
    await submitTransaction(
      { rpc, keypair: s.signer, config: s.config, logger, now: () => t, sleep: async (ms) => void (t += ms) },
      {
        kind: "soroban",
        contractId: pool,
        label: "list_barrios",
        build: (account) =>
          new TransactionBuilder(account, { fee: "500000", networkPassphrase: Networks.TESTNET })
            .addOperation(new Contract(pool).call("list_barrios"))
            .setTimeout(30)
            .build(),
      },
    );

    expect(rpc.accounts).toEqual([s.expected]);
    const [tx, ...more] = rpc.sent;
    expect(more).toEqual([]);
    expect(tx?.source).toBe(s.expected);
    expect(tx?.signatures).toHaveLength(1);
    const [sig] = tx?.signatures ?? [];
    expect(Buffer.from(sig!.hint.toBytes()).equals(Buffer.from(s.signer.signatureHint()))).toBe(true);
    expect(s.signer.verify(tx!.hash(), sig!.signature)).toBe(true);
  });

  it("la verificación del firmante (al arrancar y en /v1/health) lee la cuenta firmante en Horizon", async () => {
    const s = setup(schema);
    const horizon = new RecordingHorizon();
    horizon.balances.set(s.expected, []);
    horizon.signers.set(s.expected, accountSignedBy(s.signer));

    expect(await verifySignerAuthority(horizon as unknown as SignerHorizonLike, s.config, { sleep: async () => undefined })).toMatchObject({
      status: "authorized",
    });
    expect(horizon.calls).toEqual([s.expected]);
  });

  it("si la clave no firma por la cuenta firmante, el motivo dice \"cuenta firmante\" y nombra las dos claves públicas", async () => {
    const s = setup(schema);
    const horizon = new RecordingHorizon();
    horizon.balances.set(s.expected, []);
    horizon.signers.set(s.expected, accountSignedBy(Keypair.random()));

    const authority = await verifySignerAuthority(horizon as unknown as SignerHorizonLike, s.config, { sleep: async () => undefined });
    expect(authority).toMatchObject({ status: "unauthorized", reason: "not_a_signer" });
    const { message } = authority as { message: string };
    expect(message).toContain("cuenta firmante");
    expect(message).toContain(s.expected);
    expect(message).toContain(s.signer.publicKey());
  });

  it("el health lee el saldo del activo y los firmantes en la cuenta firmante", async () => {
    const s = setup(schema);
    const horizon = new RecordingHorizon();
    horizon.balances.set(s.expected, [assetLine(s.config, "341.2750000")]);
    horizon.signers.set(s.expected, accountSignedBy(s.signer));

    expect(await service(s, new RecordingRpc(), horizon).health()).toEqual({
      protocolVersion: 28,
      latestLedger: 100,
      signerAssetStroops: "3412750000",
      signerAuthorized: true,
    });
    expect(new Set(horizon.calls)).toEqual(new Set([s.expected]));
  });

  it("el faucet a una G…: un pago del activo de la configuración, desde la cuenta firmante", async () => {
    fakeTime();
    const s = setup(schema);
    const rpc = new RecordingRpc();
    const horizon = new RecordingHorizon();
    const destination = Keypair.random().publicKey();
    horizon.balances.set(s.expected, [assetLine(s.config, "100.0000000")]);
    horizon.balances.set(destination, [assetLine(s.config, "0.0000000")]);

    const result = await drive(service(s, rpc, horizon).faucet({ address: destination }));
    expect(result).toMatchObject({ asset: `${s.config.asset.code}:${s.config.asset.issuer}`, method: "payment" });
    const [tx] = rpc.sent;
    expect(tx?.source).toBe(s.expected);
    const op = tx?.operations[0] as Operation.Payment;
    expect(op.type).toBe("payment");
    expect(op.asset.getCode()).toBe(s.config.asset.code);
    expect(op.asset.getIssuer()).toBe(s.config.asset.issuer);
    expect(rpc.accounts).toEqual([s.expected]);
  });

  it("el faucet a una C…: `transfer` del contrato del activo, desde la cuenta firmante", async () => {
    fakeTime();
    const s = setup(schema);
    const rpc = new RecordingRpc();
    const horizon = new RecordingHorizon();
    horizon.balances.set(s.expected, [assetLine(s.config, "100.0000000")]);
    const destination = StrKey.encodeContract(Buffer.alloc(32, 9));

    const result = await drive(service(s, rpc, horizon).faucet({ address: destination }));
    expect(result).toMatchObject({ method: "sac_transfer" });
    const [tx] = rpc.sent;
    expect(tx?.source).toBe(s.expected);
    const op = tx?.operations[0];
    if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw new Error("no es una llamada a un contrato");
    const call = op.func.invokeContract;
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(s.config.asset.contract);
    expect(call.functionName.toString()).toBe("transfer");
    const [from] = call.args;
    expect(from && Address.fromScVal(from).toString()).toBe(s.expected);
  });

  it("sin saldo del activo en la cuenta firmante, el faucet responde FAUCET_EMPTY con ese saldo en details, sin gastar cupo", async () => {
    const s = setup(schema);
    const rpc = new RecordingRpc();
    const horizon = new RecordingHorizon();
    const destination = Keypair.random().publicKey();
    horizon.balances.set(s.expected, [assetLine(s.config, "1.0000000")]);
    horizon.balances.set(destination, [assetLine(s.config, "0.0000000")]);
    const afterPreflight = vi.fn();

    const error = await service(s, rpc, horizon)
      .faucet({ address: destination }, { afterPreflight })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RelayerError);
    expect((error as RelayerError).code).toBe("FAUCET_EMPTY");
    expect((error as RelayerError).details).toEqual({ signerAssetStroops: "10000000", amountStroops: "200000000" });
    expect(afterPreflight).not.toHaveBeenCalled();
    expect(rpc.sent).toEqual([]);
  });

  it("el saldo del faucet es el de la línea con el código del activo, aunque antes venga otra del mismo emisor: en el health y en FAUCET_EMPTY", async () => {
    const s = setup(schema);
    const { code, issuer } = s.config.asset;
    const horizon = new RecordingHorizon();
    // Primero otro activo del mismo emisor, con saldo de sobra; después el del faucet, con 1 unidad.
    horizon.balances.set(s.expected, [balanceLine(code === "USDC" ? "EURC" : "USDC", issuer, "1000.0000000"), assetLine(s.config, "1.0000000")]);
    horizon.signers.set(s.expected, accountSignedBy(s.signer));
    const destination = Keypair.random().publicKey();
    horizon.balances.set(destination, [assetLine(s.config, "0.0000000")]);
    const svc = service(s, new RecordingRpc(), horizon);

    const app = await makeApp({ config: s.config, service: svc });
    const health = (await app.inject({ method: "GET", url: "/v1/health" })).json() as { faucet: Record<string, unknown> };
    expect(health.faucet).toMatchObject({ enabled: false, signerAssetStroops: "10000000" });

    const error = await svc.faucet({ address: destination }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RelayerError);
    expect((error as RelayerError).code).toBe("FAUCET_EMPTY");
    expect((error as RelayerError).details).toEqual({ signerAssetStroops: "10000000", amountStroops: "200000000" });
  });

  it("sin trustline al activo, o con ella desautorizada, el faucet lo dice con el activo de la configuración", async () => {
    const s = setup(schema);
    const { code, issuer } = s.config.asset;
    const horizon = new RecordingHorizon();
    horizon.balances.set(s.expected, [assetLine(s.config, "100.0000000")]);
    const withoutLine = Keypair.random().publicKey();
    horizon.balances.set(withoutLine, []);
    const deauthorized = Keypair.random().publicKey();
    horizon.balances.set(deauthorized, [balanceLine(code, issuer, "0.0000000", false)]);
    const svc = service(s, new RecordingRpc(), horizon);

    for (const [address, expected] of [
      [withoutLine, "NO_TRUSTLINE"],
      [deauthorized, "TRUSTLINE_DEAUTHORIZED"],
    ] as const) {
      const error = await svc.faucet({ address }).catch((e: unknown) => e);
      expect(error, expected).toBeInstanceOf(RelayerError);
      expect((error as RelayerError).code).toBe(expected);
      expect((error as RelayerError).message, expected).toContain(code);
      // En v2 el activo de estos tests es EURC: el mensaje no habla de USDC.
      if (code !== "USDC") expect((error as RelayerError).message, expected).not.toContain("USDC");
    }
  });

  it("las lecturas previas se simulan desde la cuenta firmante", async () => {
    const s = setup(schema);
    const rpc = new RecordingRpc();
    const stop = new Error("aquí se corta: solo interesa la lectura previa");
    const afterPreflight = vi.fn(() => {
      throw stop;
    });

    await expect(
      service(s, rpc, new RecordingHorizon()).mintResident({ address: Keypair.random().publicKey(), barrioId: "ab".repeat(32) }, { afterPreflight }),
    ).rejects.toBe(stop);
    expect(rpc.simulated).toHaveLength(1);
    expect(rpc.simulated[0]?.source).toBe(s.expected);
    expect(rpc.accounts).toEqual([s.expected]);
    expect(rpc.sent).toEqual([]);
  });

  it("las rutas del operador exigen la audiencia de la red y la cuenta firmante; en v2, la del admin ya no vale", async () => {
    const s = setup(schema, OPERATOR_ENV);
    const state = sqliteState(freshDatabase());
    state.operatorKeys.sync(s.config.operatorKeys);
    const app = await makeApp({ config: s.config, state });
    const list = (account: string) =>
      operatorRequest(app, "GET", "/v1/operator/invites", undefined, { audience: operatorAudience("testnet", account) });

    expect((await list(s.expected)).statusCode).toBe(200);
    expect((await list(s.admin ?? Keypair.random().publicKey())).statusCode).toBe(401);
  });
});

// Con el esquema 2 siguen montadas las rutas de v1 que llaman a `mint_resident` y a la bóveda: sus
// versiones de v2 llegan con R3 y R4. Mientras tanto, el argumento con el que el relayer actúa en el
// contrato es la cuenta firmante (el operador), nunca la del admin. R4 cambiará el canje a
// `issue_credential`, y estos tests se ajustarán entonces.
describe("esquema 2: mint_resident y la bóveda pasan como argumento la cuenta firmante, no la del admin", () => {
  it("mint_resident: en la lectura previa y en el sobre que se envía", async () => {
    fakeTime();
    const s = setup(2);
    const rpc = new RecordingRpc();
    await drive(service(s, rpc, new RecordingHorizon()).mintResident({ address: Keypair.random().publicKey(), barrioId: "ab".repeat(32) }));

    // Dos simulaciones (la lectura previa y la del envío) y un sobre.
    expect(rpc.simulated.map(contractCall)).toEqual([
      { fn: "mint_resident", firstArg: s.expected },
      { fn: "mint_resident", firstArg: s.expected },
    ]);
    expect(rpc.sent.map(contractCall)).toEqual([{ fn: "mint_resident", firstArg: s.expected }]);
    expect(s.expected).not.toBe(s.admin);
  });

  it.each([
    ["vaultDeposit", "deposit_idle_to_vault"],
    ["vaultRedeem", "redeem_from_vault"],
  ] as const)("%s: %s, en el sobre que se envía", async (method, fn) => {
    fakeTime();
    const s = setup(2);
    const rpc = new RecordingRpc();
    const svc = service(s, rpc, new RecordingHorizon());
    const barrioId = "ab".repeat(32);
    await drive(method === "vaultDeposit" ? svc.vaultDeposit({ barrioId, amountStroops: 1_000n }) : svc.vaultRedeem({ barrioId, shares: 1_000n }));

    expect(rpc.sent.map(contractCall)).toEqual([{ fn, firstArg: s.expected }]);
    expect(s.expected).not.toBe(s.admin);
  });
});
