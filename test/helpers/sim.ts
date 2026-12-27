/**
 * Respuestas de `simulateTransaction` para los tests.
 *
 * Módulo aparte y sin efectos secundarios: también lo carga el proceso auxiliar
 * de test/journal/sigkill.test.ts, que muere de un SIGKILL y no puede limpiar
 * nada de lo que creara al importarlo.
 */
import { SorobanDataBuilder, rpc as sdkRpc, xdr } from "@stellar/stellar-sdk";

export type SimResponse = sdkRpc.Api.SimulateTransactionResponse;

export const simOk = (): SimResponse =>
  ({
    _parsed: true,
    id: "1",
    latestLedger: 100,
    events: [],
    transactionData: new SorobanDataBuilder().setResourceFee(100),
    minResourceFee: "100",
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
  }) as sdkRpc.Api.SimulateTransactionSuccessResponse;

export const simFailed = (error: string): SimResponse =>
  ({ _parsed: true, id: "1", latestLedger: 100, events: [], error }) as sdkRpc.Api.SimulateTransactionErrorResponse;

/** Lo que responde `get_merchant` cuando el comercio no existe (Pool #4). */
export const simMerchantNotFound = (): SimResponse => simFailed("HostError: Error(Contract, #4)\n\nEvent log (newest first):\n");
