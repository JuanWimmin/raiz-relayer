/**
 * Una red Stellar de mentira para levantar el servicio REAL (src/stellar) en un
 * test: la cuenta admin existe, todo envío se acepta y se confirma, y las
 * simulaciones responden lo que diga el guion.
 */
import { Account, type Horizon, Networks, SorobanDataBuilder, type Transaction, rpc as sdkRpc, xdr } from "@stellar/stellar-sdk";
import type { Config } from "../../src/config.js";
import type { Logger } from "../../src/logger.js";
import { createStellarService } from "../../src/stellar/service.js";
import type { StellarService } from "../../src/types.js";
import { testSigner } from "./app.js";

type SimResponse = sdkRpc.Api.SimulateTransactionResponse;

export const simOk = (): SimResponse =>
  ({
    _parsed: true,
    id: "1",
    latestLedger: 100,
    events: [],
    transactionData: new SorobanDataBuilder(),
    minResourceFee: "100",
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
  }) as sdkRpc.Api.SimulateTransactionSuccessResponse;

export const simFailed = (error: string): SimResponse =>
  ({ _parsed: true, id: "1", latestLedger: 100, events: [], error }) as sdkRpc.Api.SimulateTransactionErrorResponse;

/** Lo que responde `get_merchant` cuando el comercio no existe (Pool #4). */
export const simMerchantNotFound = (): SimResponse => simFailed("HostError: Error(Contract, #4)\n\nEvent log (newest first):\n");

export class ScriptedRpc {
  /** Respuestas de `simulateTransaction`, en el orden en que se piden. */
  simQueue: SimResponse[] = [];
  /** Hash (hex) de cada transacción enviada. */
  sent: string[] = [];
  private accountReads = 0;

  async getAccount(address: string): Promise<Account> {
    this.accountReads += 1;
    return new Account(address, String(1_000 + this.accountReads));
  }
  async simulateTransaction(_tx: Transaction): Promise<SimResponse> {
    const next = this.simQueue.shift();
    if (next === undefined) throw new Error("ScriptedRpc: el guion no tiene más simulaciones");
    return next;
  }
  async sendTransaction(tx: Transaction): Promise<sdkRpc.Api.SendTransactionResponse> {
    this.sent.push(Buffer.from(tx.hash()).toString("hex"));
    return { status: "PENDING", hash: "", latestLedger: 100, latestLedgerCloseTime: 1 };
  }
  async getTransaction(_hash: string): Promise<sdkRpc.Api.GetTransactionResponse> {
    return {
      status: sdkRpc.Api.GetTransactionStatus.SUCCESS,
      txHash: "",
      ledger: 4_365_434,
      latestLedger: 4_365_434,
      latestLedgerCloseTime: 1,
    } as unknown as sdkRpc.Api.GetTransactionResponse;
  }
  async getLatestLedger(): Promise<sdkRpc.Api.GetLatestLedgerResponse> {
    return { id: "x", sequence: 100, protocolVersion: "28", closeTime: "1" } as unknown as sdkRpc.Api.GetLatestLedgerResponse;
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

/** El servicio real sobre la red de mentira. Horizon no hace falta para registrar un comercio. */
export function realService(config: Config, logger: Logger, rpc: ScriptedRpc): StellarService {
  const horizon = {
    loadAccount: async () => {
      throw new Error("Horizon de mentira: nadie debería llamarlo en este test");
    },
  };
  return createStellarService({
    config,
    signerKeypair: testSigner,
    logger,
    clients: { rpc: rpc as unknown as sdkRpc.Server, horizon: horizon as unknown as Horizon.Server },
  });
}
