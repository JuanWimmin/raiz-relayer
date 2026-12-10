/**
 * Los errores de los contratos con el esquema 2 (R2), y los textos que R1 dejó
 * para R2.
 *
 *  - Con el esquema 2, un `Error(Contract, #N)` se traduce con la copia de
 *    contracts/vectors/errors.json: N según el contrato que lo devolvió, y el
 *    mensaje y el código del relayer según su NOMBRE (`V2_CONTRACT_ERRORS`).
 *  - Con el esquema 1 no cambia ningún código: siguen las tablas de v1.
 *  - Los textos del activo nombran el de la configuración, y ninguno habla de la
 *    "cuenta admin": la que firma es la cuenta firmante (el operador en v2).
 *
 * Lo de extremo a extremo va por el servicio REAL (src/stellar) sobre una red de
 * mentira: así se prueba también que la traducción llega a la respuesta sin
 * tocar src/stellar/submit.ts.
 */
import { readFileSync } from "node:fs";
import {
  Account,
  type Horizon,
  Keypair,
  StrKey,
  type Transaction,
  rpc as sdkRpc,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { type Config, loadConfig } from "../src/config.js";
import { ERROR_VECTORS_FILE, V2_CONTRACTS, type V2Contract } from "../src/errorVectors.js";
import {
  type ContractRole,
  type ErrorCode,
  HTTP_BY_CODE,
  RelayerError,
  V2_CONTRACT_ERRORS,
  errorContext,
  mapContractError,
  mapPaymentOpResult,
  withErrorContext,
} from "../src/errors.js";
import { createLogger } from "../src/logger.js";
import { assertCanMintResident, merchantExists, territoryExists } from "../src/stellar/reads.js";
import { createStellarService } from "../src/stellar/service.js";
import type { RpcLike } from "../src/stellar/submit.js";
import type { StellarService } from "../src/types.js";
import { BARRIO, testConfig, testEnv } from "./helpers/app.js";
import { deploymentV2, newContract, sacOf, writeDeployments } from "./helpers/deployments.js";
import { type SimResponse, simFailed, simOk } from "./helpers/sim.js";
import { ScriptedRpc, realService } from "./helpers/stellar.js";

const logger = createLogger("silent");

/** Un relayer con un despliegue de esquema 2 (el activo, USDC) o con el de v1. */
function configOf(schema: 1 | 2): Config {
  return schema === 1 ? testConfig() : testConfig({ DEPLOYMENTS_FILE: writeDeployments(deploymentV2().json) });
}

/** La simulación falla con `Error(Contract, #code)`, y el evento de diagnóstico dice que lo devolvió `contractId`. */
function simContractError(contractId: string, code: number): SimResponse {
  const event = new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: new xdr.ContractId(StrKey.decodeContract(contractId)),
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceContract(code))],
          data: xdr.ScVal.scvVoid(),
        }),
      ),
    }),
  });
  return { _parsed: true, id: "1", latestLedger: 100, events: [event], error: `HostError: Error(Contract, #${code})` } as SimResponse;
}

/** Lo que responde el servicio real a un depósito en la bóveda cuya simulación devuelve ese error. */
async function viaService(config: Config, contractId: string, code: number): Promise<RelayerError> {
  const rpc = new ScriptedRpc();
  rpc.simQueue = [simContractError(contractId, code)];
  const error = await realService(config, logger, rpc)
    .vaultDeposit({ barrioId: BARRIO, amountStroops: 1_000n })
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(RelayerError);
  return error as RelayerError;
}

describe("la tabla de v2 y el archivo de vectores", () => {
  it("cada nombre del archivo tiene su entrada en la tabla TS, y en la tabla no sobra ninguna", () => {
    const file = JSON.parse(readFileSync(ERROR_VECTORS_FILE, "utf8")) as { contracts: Record<string, Array<{ name: string; code: number }>> };
    expect(Object.keys(file.contracts).sort()).toEqual([...V2_CONTRACTS].sort());
    expect(Object.keys(V2_CONTRACT_ERRORS).sort()).toEqual([...V2_CONTRACTS].sort());
    for (const contract of V2_CONTRACTS) {
      const inFile = (file.contracts[contract] ?? []).map((entry) => entry.name);
      const inTable = Object.keys(V2_CONTRACT_ERRORS[contract]);
      expect(
        { sinMensaje: inFile.filter((name) => !inTable.includes(name)), deMas: inTable.filter((name) => !inFile.includes(name)) },
        contract,
      ).toEqual({ sinMensaje: [], deMas: [] });
    }
  });

  it("cada entrada lleva un código del relayer y un mensaje en español que no habla del USDC ni de la cuenta admin", () => {
    for (const contract of V2_CONTRACTS) {
      for (const [name, spec] of Object.entries(V2_CONTRACT_ERRORS[contract])) {
        expect(HTTP_BY_CODE[spec.code], `${contract}.${name}`).toBeDefined();
        expect(spec.message.length, `${contract}.${name}`).toBeGreaterThan(10);
        expect(spec.message, `${contract}.${name}`).not.toMatch(/USDC|cuenta admin/);
      }
    }
  });

  it("los códigos propios: los que la API distingue; los demás, CONTRACT_ERROR", () => {
    const own = V2_CONTRACTS.flatMap((contract) =>
      Object.entries(V2_CONTRACT_ERRORS[contract])
        .filter(([, spec]) => spec.code !== "CONTRACT_ERROR")
        .map(([name, spec]) => [`${contract}.${name}`, spec.code, HTTP_BY_CODE[spec.code]]),
    );
    expect(own).toEqual([
      ["pool.TerritoryNotFound", "TERRITORY_NOT_FOUND", 404],
      ["pool.TerritoryExists", "TERRITORY_EXISTS", 409],
      ["pool.MerchantNotFound", "MERCHANT_NOT_FOUND", 404],
      ["pool.MerchantExists", "MERCHANT_EXISTS", 409],
      ["governance.Unauthorized", "NOT_ISSUING_AUTHORITY", 403],
      ["governance.AlreadyResident", "ALREADY_RESIDENT", 409],
      ["governance.NotAResident", "NOT_A_RESIDENT", 404],
    ]);
    for (const code of ["TERRITORY_NOT_FOUND", "TERRITORY_EXISTS", "MERCHANT_NOT_FOUND", "NOT_A_RESIDENT", "NOT_ISSUING_AUTHORITY"] as const) {
      expect(new RelayerError(code, "x").retryable, code).toBe(false);
    }
  });
});

describe("con el esquema 2, el número se lee según el contrato que lo devolvió", () => {
  const ONE_PER_CONTRACT: Array<[V2Contract, number, string, ErrorCode, number]> = [
    ["pool", 103, "TerritoryExists", "TERRITORY_EXISTS", 409],
    ["governance", 203, "NotAResident", "NOT_A_RESIDENT", 404],
    ["treasury", 301, "ProposalNotPassed", "CONTRACT_ERROR", 422],
    ["rewards", 404, "OutOfStock", "CONTRACT_ERROR", 422],
    ["yield_adapter", 502, "InsufficientShares", "CONTRACT_ERROR", 422],
  ];

  it.each(ONE_PER_CONTRACT)("%s #%i → %s (%s)", async (contract, number, name, code, http) => {
    const config = configOf(2);
    const contractId = config.contracts[contract];
    const e = await viaService(config, contractId, number);
    expect(e.code).toBe(code);
    expect(e.http).toBe(http);
    expect(e.message).toBe(V2_CONTRACT_ERRORS[contract][name]?.message);
    expect(e.details).toEqual({ contract, contractCode: number, contractId, name });
  });

  it("el mismo número devuelto por dos contratos distintos: el de Governance y el del Pool", async () => {
    const config = configOf(2);
    // #202 es AlreadyResident en Governance; el Pool no tiene ese número.
    const fromGovernance = await viaService(config, config.contracts.governance, 202);
    expect(fromGovernance).toMatchObject({ code: "ALREADY_RESIDENT", http: 409, details: { contract: "governance", name: "AlreadyResident" } });
    const fromPool = await viaService(config, config.contracts.pool, 202);
    expect(fromPool.code).toBe("CONTRACT_ERROR");
    expect(fromPool.message).toBe("El contrato pool devolvió el error #202.");
    expect(fromPool.details).toEqual({ contract: "pool", contractCode: 202, contractId: config.contracts.pool });
    // Y al revés: #103 es TerritoryExists en el Pool y nada en Governance.
    expect((await viaService(config, config.contracts.pool, 103)).code).toBe("TERRITORY_EXISTS");
    expect((await viaService(config, config.contracts.governance, 103)).details).toEqual({
      contract: "governance",
      contractCode: 103,
      contractId: config.contracts.governance,
    });
  });

  it("el mismo número con los dos esquemas: #5 de Governance es AlreadyResident en v1 y nada en v2", async () => {
    const v1 = configOf(1);
    expect((await viaService(v1, v1.contracts.governance, 5)).code).toBe("ALREADY_RESIDENT");
    const v2 = configOf(2);
    expect((await viaService(v2, v2.contracts.governance, 5)).code).toBe("CONTRACT_ERROR");
    // Y un número de v2 con el esquema 1 no se traduce: allí no existe.
    expect((await viaService(v1, v1.contracts.pool, 103)).details).not.toHaveProperty("name");
  });

  it("un contrato sin tabla (el pool de Blend) o desconocido: CONTRACT_ERROR con el número, con los dos esquemas", () => {
    for (const schema of [1, 2] as const) {
      const context = errorContext(configOf(schema));
      for (const role of ["blend_pool", "unknown"] as const) {
        const e = mapContractError(role, 103, undefined, context);
        expect(e.code).toBe("CONTRACT_ERROR");
        expect(e.details).toEqual({ contract: role, contractCode: 103 });
      }
    }
  });
});

describe("las lecturas previas leen el error por su nombre, con el esquema del despliegue", () => {
  /** Una lectura cuya simulación falla con `Error(Contract, #code)` del contrato invocado (sin eventos: cae al destino). */
  const failing = (code: number): RpcLike => {
    const rpc = new ScriptedRpc();
    rpc.simQueue = [simFailed(`HostError: Error(Contract, #${code})\n\nEvent log (newest first):\n`)];
    return rpc as unknown as RpcLike;
  };
  const passing = (): RpcLike => {
    const rpc = new ScriptedRpc();
    rpc.simQueue = [simOk()];
    return rpc as unknown as RpcLike;
  };

  it("get_merchant: \"no existe\" es MerchantNotFound, el #4 del Pool de v1 y el #104 del de v2; el número del otro esquema es un error", async () => {
    const v1 = configOf(1);
    const v2 = configOf(2);
    const merchant = Keypair.random().publicKey();
    expect(await merchantExists(failing(4), v1, merchant, logger)).toBe(false);
    expect(await merchantExists(failing(104), v2, merchant, logger)).toBe(false);
    expect(await merchantExists(passing(), v2, merchant, logger)).toBe(true);
    await expect(merchantExists(failing(104), v1, merchant, logger)).rejects.toMatchObject({
      code: "CONTRACT_ERROR",
      details: { contract: "pool", contractCode: 104, contractId: v1.contracts.pool },
    });
    await expect(merchantExists(failing(4), v2, merchant, logger)).rejects.toMatchObject({
      code: "CONTRACT_ERROR",
      details: { contract: "pool", contractCode: 4, contractId: v2.contracts.pool },
    });
    // Otro error del Pool sale traducido con el esquema: el #101 de v2 es Unauthorized.
    await expect(merchantExists(failing(101), v2, merchant, logger)).rejects.toMatchObject({ code: "CONTRACT_ERROR", details: { name: "Unauthorized" } });
  });

  it("get_territory (v2): TerritoryNotFound (#102) es que no existe; si la lectura pasa, existe; otro error se responde", async () => {
    const v2 = configOf(2);
    const id = "ab".repeat(32);
    expect(await territoryExists(failing(102), v2, id, logger)).toBe(false);
    expect(await territoryExists(passing(), v2, id, logger)).toBe(true);
    await expect(territoryExists(failing(101), v2, id, logger)).rejects.toMatchObject({ code: "CONTRACT_ERROR", details: { name: "Unauthorized" } });
    // Sin código de contrato, como cualquier simulación fallida.
    const broken = new ScriptedRpc();
    broken.simQueue = [simFailed("HostError: Error(WasmVm, InvalidAction)")];
    await expect(territoryExists(broken as unknown as RpcLike, v2, id, logger)).rejects.toMatchObject({ code: "TX_FAILED" });
  });

  it("la lectura previa del canje traduce con el esquema: el #202 de Governance es ALREADY_RESIDENT en v2, y el #5 en v1", async () => {
    const v2 = configOf(2);
    await expect(assertCanMintResident(failing(202), v2, [], logger)).rejects.toMatchObject({
      code: "ALREADY_RESIDENT",
      message: V2_CONTRACT_ERRORS.governance["AlreadyResident"]?.message,
      details: { contract: "governance", contractCode: 202, name: "AlreadyResident" },
    });
    const v1 = configOf(1);
    await expect(assertCanMintResident(failing(5), v1, [], logger)).rejects.toMatchObject({ code: "ALREADY_RESIDENT", details: { contractCode: 5 } });
    await expect(assertCanMintResident(failing(5), v2, [], logger)).rejects.toMatchObject({ code: "CONTRACT_ERROR", details: { contractCode: 5 } });
  });
});

describe("con el esquema 1, los códigos no cambian", () => {
  const C: ErrorCode = "CONTRACT_ERROR";
  /** Las tablas de v1, tal como estaban en la 0.4.0: rol → número → código. */
  const V1: Partial<Record<ContractRole, Record<number, ErrorCode>>> = {
    pool: { 1: C, 2: C, 3: "UNAUTHORIZED_ADMIN", 4: "NOT_FOUND", 5: C, 6: "BARRIO_NOT_FOUND", 7: C, 8: C, 9: C, 10: C, 11: C, 12: C },
    governance: {
      1: C,
      2: C,
      3: "UNAUTHORIZED_ADMIN",
      4: "BARRIO_ADMIN_NOT_SET",
      5: "ALREADY_RESIDENT",
      6: C,
      7: "NOT_FOUND",
      8: C,
      9: C,
      10: C,
      11: C,
      12: C,
    },
    yield_adapter: { 1: C, 2: C, 3: C, 4: C, 5: C },
    usdc_sac: {
      1: C,
      2: C,
      3: C,
      4: C,
      5: C,
      6: "ACCOUNT_NOT_FOUND",
      7: C,
      8: C,
      9: C,
      10: "FAUCET_EMPTY",
      11: "TRUSTLINE_DEAUTHORIZED",
      12: C,
      13: "NO_TRUSTLINE",
      14: C,
      15: C,
    },
  };
  const ROLES: ContractRole[] = ["pool", "governance", "treasury", "rewards", "yield_adapter", "usdc_sac", "blend_pool"];
  const NUMBERS = [...Array.from({ length: 16 }, (_, i) => i), 101, 102, 103, 104, 105, 202, 203, 301, 404, 502];

  it("cada error de contrato da el mismo código, con o sin el contexto del esquema 1, y lleva su nombre solo si está en la tabla de v1", () => {
    const context = errorContext(configOf(1));
    expect(context).toEqual({ schema: 1, assetCode: "USDC" });
    for (const role of ROLES) {
      for (const n of NUMBERS) {
        const expected = V1[role]?.[n] ?? "CONTRACT_ERROR";
        const plain = mapContractError(role, n, "C-de-prueba");
        const withContext = mapContractError(role, n, "C-de-prueba", context);
        expect([plain.code, withContext.code], `${role} #${n}`).toEqual([expected, expected]);
        expect(withContext.details, `${role} #${n}`).toEqual(plain.details);
        expect(withContext.details?.["name"] !== undefined, `${role} #${n}`).toBe(V1[role]?.[n] !== undefined);
      }
    }
  });

  it("los resultados de un pago clásico dan los mismos códigos", () => {
    const context = errorContext(configOf(1));
    for (const [name, code] of [
      ["paymentNoTrust", "NO_TRUSTLINE"],
      ["paymentUnderfunded", "FAUCET_EMPTY"],
      ["paymentNoDestination", "ACCOUNT_NOT_FOUND"],
      ["opNoAccount", "INTERNAL"],
      ["paymentNotAuthorized", "TRUSTLINE_DEAUTHORIZED"],
      ["paymentLineFull", "TX_FAILED"],
    ] as const) {
      expect([mapPaymentOpResult(name, "txFailed").code, mapPaymentOpResult(name, "txFailed", context).code], name).toEqual([code, code]);
      expect(mapPaymentOpResult(name, "txFailed", context).details, name).toEqual({ opResult: name, txResult: "txFailed" });
    }
  });

  it("volver a traducir con el contexto no toca nada más: otro error, o uno ya hecho, sale tal cual", () => {
    const context = errorContext(configOf(2));
    const other = new RelayerError("QUEUE_FULL", "lleno", { pending: 20 });
    expect(withErrorContext(other, context)).toBe(other);
    const notOurs = new Error("otra cosa");
    expect(withErrorContext(notOurs, context)).toBe(notOurs);
    // En un error del activo, el contexto cambia el texto, nunca el código ni los detalles.
    const first = mapContractError("usdc_sac", 13, "C-de-prueba");
    const again = withErrorContext(first, context);
    expect([again.code, again.details]).toEqual([first.code, first.details]);
    expect(withErrorContext(again, context).message).toBe(again.message);
  });
});

// ── Los textos que R1 dejó para R2 ───────────────────────────────────────────

/** Una red de mentira para el faucet: Horizon con las cuentas que se le den; el envío responde lo que diga `send`. */
class FaucetNetwork {
  sim: SimResponse = simOk();
  send: sdkRpc.Api.SendTransactionResponse | undefined;
  readonly balances = new Map<string, Horizon.HorizonApi.BalanceLine[]>();
  async getAccount(address: string): Promise<Account> {
    return new Account(address, "1000");
  }
  async simulateTransaction(_tx: Transaction): Promise<SimResponse> {
    return this.sim;
  }
  async sendTransaction(tx: Transaction): Promise<sdkRpc.Api.SendTransactionResponse> {
    return this.send ?? { status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex"), latestLedger: 100, latestLedgerCloseTime: 1 };
  }
  async getContractInstance(_contractId: string): Promise<unknown> {
    return { executable: { type: "contractExecutableWasm" } };
  }
  async loadAccount(accountId: string): Promise<{ balances: Horizon.HorizonApi.BalanceLine[] }> {
    const balances = this.balances.get(accountId);
    if (balances === undefined) throw Object.assign(new Error("Not Found"), { response: { status: 404 } });
    return { balances };
  }
}

const sendError = (result: xdr.TransactionResultResult): sdkRpc.Api.SendTransactionResponse =>
  ({
    status: "ERROR",
    hash: "",
    latestLedger: 100,
    latestLedgerCloseTime: 1,
    errorResult: new xdr.TransactionResult({ feeCharged: 100n, result, ext: xdr.TransactionResultExt.v0() }),
  }) as sdkRpc.Api.SendTransactionResponse;
const paymentFailed = (r: xdr.PaymentResult): sdkRpc.Api.SendTransactionResponse =>
  sendError(xdr.TransactionResultResult.txFailed([xdr.OperationResult.opInner(xdr.OperationResultTr.payment(r))]));

/** El relayer con el activo `code` (en v2, de un archivo de esquema 2; `USDC` con el de v1), su red y su servicio. */
function faucetSetup(code: "EURC" | "USDC"): { config: Config; net: FaucetNetwork; service: StellarService } {
  const signer = Keypair.random();
  let file: string | undefined;
  if (code === "EURC") {
    const v2 = deploymentV2();
    const { issuer } = v2.json.asset;
    file = writeDeployments({ ...v2.json, asset: { contract: sacOf("EURC", issuer), code: "EURC", issuer } });
  }
  const { config } = loadConfig(testEnv({ RELAYER_SIGNER_SECRET: signer.secret(), ...(file === undefined ? {} : { DEPLOYMENTS_FILE: file }) }));
  const net = new FaucetNetwork();
  const line = (balance: string, authorized = true) =>
    ({ asset_type: "credit_alphanum4", asset_code: config.asset.code, asset_issuer: config.asset.issuer, balance, is_authorized: authorized }) as unknown as Horizon.HorizonApi.BalanceLine;
  net.balances.set(config.signerAccount, [line("1000.0000000")]);
  const service = createStellarService({
    config,
    signerKeypair: signer,
    logger,
    clients: { rpc: net as unknown as sdkRpc.Server, horizon: net as unknown as Horizon.Server },
  });
  return { config, net, service };
}

/**
 * Cada error que habla del activo o de la cuenta que firma, como lo responde el
 * servicio: por el SAC (faucet a una C…, la simulación falla con el número) y
 * por la operación `payment` (faucet a una G…, la red rechaza el sobre).
 */
async function assetErrors(code: "EURC" | "USDC"): Promise<Array<[what: string, error: RelayerError]>> {
  const out: Array<[string, RelayerError]> = [];
  const viaSac = async (n: number): Promise<void> => {
    const { config, net, service } = faucetSetup(code);
    net.sim = { _parsed: true, id: "1", latestLedger: 100, events: [], error: `HostError: Error(Contract, #${n})\n\nEvent log (newest first):\n` } as SimResponse;
    const e = await service.faucet({ address: newContract() }).catch((err: unknown) => err);
    expect(e, `SAC #${n}`).toBeInstanceOf(RelayerError);
    expect((e as RelayerError).details, `SAC #${n}`).toMatchObject({ contract: "usdc_sac", contractCode: n, contractId: config.asset.contract });
    out.push([`SAC #${n}`, e as RelayerError]);
  };
  const viaPayment = async (what: string, response: sdkRpc.Api.SendTransactionResponse): Promise<void> => {
    const { config, net, service } = faucetSetup(code);
    const destination = Keypair.random().publicKey();
    net.balances.set(destination, [
      { asset_type: "credit_alphanum4", asset_code: config.asset.code, asset_issuer: config.asset.issuer, balance: "0.0000000", is_authorized: true } as unknown as Horizon.HorizonApi.BalanceLine,
    ]);
    net.send = response;
    const e = await service.faucet({ address: destination }).catch((err: unknown) => err);
    expect(e, what).toBeInstanceOf(RelayerError);
    out.push([what, e as RelayerError]);
  };
  await viaSac(10);
  await viaSac(11);
  await viaSac(13);
  await viaPayment("paymentNoTrust", paymentFailed(xdr.PaymentResult.paymentNoTrust()));
  await viaPayment("paymentUnderfunded", paymentFailed(xdr.PaymentResult.paymentUnderfunded()));
  await viaPayment("paymentNotAuthorized", paymentFailed(xdr.PaymentResult.paymentNotAuthorized()));
  await viaPayment("opNoAccount", sendError(xdr.TransactionResultResult.txFailed([xdr.OperationResult.opNoAccount()])));
  await viaPayment("txBadAuth", sendError(xdr.TransactionResultResult.txBadAuth()));
  return out;
}

describe("los textos del activo y de la cuenta firmante", () => {
  it("con un activo que no es USDC (EURC), cada error del activo lo nombra, y ninguno dice \"cuenta admin\"", async () => {
    const errors = await assetErrors("EURC");
    expect(errors.map(([what, e]) => [what, e.code])).toEqual([
      ["SAC #10", "FAUCET_EMPTY"],
      ["SAC #11", "TRUSTLINE_DEAUTHORIZED"],
      ["SAC #13", "NO_TRUSTLINE"],
      ["paymentNoTrust", "NO_TRUSTLINE"],
      ["paymentUnderfunded", "FAUCET_EMPTY"],
      ["paymentNotAuthorized", "TRUSTLINE_DEAUTHORIZED"],
      ["opNoAccount", "INTERNAL"],
      ["txBadAuth", "UNAUTHORIZED_ADMIN"],
    ]);
    for (const [what, e] of errors) {
      expect(e.message, what).not.toContain("cuenta admin");
      if (["opNoAccount", "txBadAuth"].includes(what)) {
        expect(e.message, what).toContain("cuenta firmante");
      } else {
        expect(e.message, what).toContain("EURC");
        expect(e.message, what).not.toContain("USDC");
      }
    }
    // Las dos que hablan de re-fondear dicen a qué cuenta.
    expect(errors.filter(([, e]) => e.code === "FAUCET_EMPTY").map(([, e]) => e.message)).toEqual([
      "El faucet no tiene EURC suficiente. Hay que re-fondear la cuenta firmante (el admin en v1, el operador en v2; ver el runbook).",
      "El faucet no tiene EURC suficiente. Hay que re-fondear la cuenta firmante (el admin en v1, el operador en v2; ver el runbook).",
    ]);
  });

  it("con el esquema 1 los mismos errores nombran el USDC, con los mismos códigos, y tampoco dicen \"cuenta admin\"", async () => {
    const errors = await assetErrors("USDC");
    expect(errors.map(([, e]) => e.code)).toEqual([
      "FAUCET_EMPTY",
      "TRUSTLINE_DEAUTHORIZED",
      "NO_TRUSTLINE",
      "NO_TRUSTLINE",
      "FAUCET_EMPTY",
      "TRUSTLINE_DEAUTHORIZED",
      "INTERNAL",
      "UNAUTHORIZED_ADMIN",
    ]);
    for (const [what, e] of errors) {
      expect(e.message, what).not.toContain("cuenta admin");
      if (!["opNoAccount", "txBadAuth"].includes(what)) expect(e.message, what).toContain("USDC");
    }
  });

  it("sin la configuración (quien llama directamente a submit.ts), el texto no nombra ningún activo: dice \"el activo del faucet\"", () => {
    expect(mapContractError("usdc_sac", 13).message).toContain("al activo del faucet");
    expect(mapPaymentOpResult("paymentNoTrust").message).toContain("al activo del faucet");
    for (const e of [mapContractError("usdc_sac", 10), mapContractError("usdc_sac", 11), mapPaymentOpResult("paymentUnderfunded")]) {
      expect(e.message).not.toMatch(/USDC|cuenta admin/);
    }
  });
});
