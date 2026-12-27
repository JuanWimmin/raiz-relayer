/**
 * El contrato `pocket` de la red de mentira (helpers/chain.ts): los bolsillos
 * que hay y los sobres que pagó.
 *
 * Rechaza lo mismo que el contrato y en el mismo orden
 * (contracts/pocket/src/lib.rs, `redeem`): que el bolsillo exista (601), el
 * plazo (610), el tope (609), que la llave exista (607) y no se haya usado
 * (608), la firma (la red aborta, sin código) y que el Pool tenga al comercio
 * (104, con el evento del Pool). El mensaje y la firma se comprueban con el
 * código del relayer, que test/pockets/envelope.test.ts fija con los vectores.
 */
import { Address, Networks, type Transaction, rpc as sdkRpc, scValToNative } from "@stellar/stellar-sdk";
import { type SignedEnvelope, envelopeDigest, envelopeMessage, isSignedBy } from "../../src/pockets/envelope.js";
import type { PocketRef } from "../../src/pockets/ref.js";
import type { PocketStatus } from "../../src/pockets/status.js";
import { statusScVal } from "./pocket.js";
import { type SimResponse, simFailed, simOk } from "./sim.js";

export interface RedeemCall extends SignedEnvelope {
  contract: string;
  pocketId: string;
}

/** Un pago que hizo el contrato. `hash` es `undefined` si lo envió otra cuenta. */
export interface EnvelopePayment {
  digest: string;
  merchant: string;
  amount: bigint;
  hash: string | undefined;
}

const hex = (value: unknown): string => Buffer.from(value as Uint8Array).toString("hex");
const contractError = (code: number, contract?: string): string =>
  `HostError: Error(Contract, #${code})\n\nEvent log (newest first):\n` +
  (contract === undefined ? "" : `   0: [Diagnostic Event] contract:${contract}, topics:[error, Error(Contract, #${code})], data:"escalating"\n`);

const refOf = ({ contract, pocketId }: RedeemCall): PocketRef => ({ networkPassphrase: Networks.TESTNET, contract, pocketId: Buffer.from(pocketId, "hex") });

/** Si la transacción llama a `status(bolsillo)` o a `redeem(…)`, con qué. */
function callOf(tx: Transaction): { fn: "status"; pocketId: string } | ({ fn: "redeem" } & RedeemCall) | undefined {
  const op = tx.operations[0];
  if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") return undefined;
  const { contractAddress, functionName, args } = op.func.invokeContract;
  const fn = functionName.toString();
  if (fn !== "status" && fn !== "redeem") return undefined;
  const values = args.map((arg) => scValToNative(arg) as unknown);
  const pocketId = hex(values[0]);
  if (fn === "status") return { fn, pocketId };
  return {
    fn,
    contract: Address.fromScAddress(contractAddress).toString(),
    pocketId,
    keyIndex: values[1] as number,
    merchant: values[2] as string,
    amount: values[3] as bigint,
    contribute: values[4] as boolean,
    signature: hex(values[5]),
  };
}

/** Si la transacción cobra un sobre, cuál. */
export function redeemCallOf(tx: Transaction): RedeemCall | undefined {
  const call = callOf(tx);
  return call?.fn === "redeem" ? call : undefined;
}

export class FakePocket {
  /** Bolsillos: id (hex) → cómo están. Un test pone los que hagan falta. */
  readonly pockets = new Map<string, PocketStatus>();
  /** Todo lo que pagó el contrato, en orden, lo enviara quien lo enviara. */
  readonly payments: EnvelopePayment[] = [];
  /** El Pool, para que su error diga que es suyo. */
  pool: string | undefined;

  /** El error con el que el contrato rechazaría ese cobro, o `undefined` si lo paga. */
  private refusal(call: RedeemCall, ledger: number, merchants: ReadonlyMap<string, unknown>): string | undefined {
    const pocket = this.pockets.get(call.pocketId);
    if (pocket === undefined) return contractError(601);
    if (ledger > pocket.redeemUntil) return contractError(610);
    if (call.amount > pocket.cap) return contractError(609);
    const key = pocket.keys[call.keyIndex];
    if (key === undefined) return contractError(607);
    if (key.state !== "unused") return contractError(608);
    if (!isSignedBy(key.publicKey, envelopeMessage(refOf(call), call), call.signature)) return "HostError: Error(Crypto, InvalidInput)\n\nEvent log (newest first):\n";
    return merchants.has(call.merchant) ? undefined : contractError(104, this.pool);
  }

  /** Lo que contesta el RPC si la transacción es una llamada a `pocket`. */
  simulate(tx: Transaction, ledger: number, merchants: ReadonlyMap<string, unknown>): SimResponse | undefined {
    const call = callOf(tx);
    if (call === undefined) return undefined;
    const ok = { ...(simOk() as sdkRpc.Api.SimulateTransactionSuccessResponse), latestLedger: ledger };
    if (call.fn === "status") {
      const pocket = this.pockets.get(call.pocketId);
      return pocket === undefined ? simFailed(contractError(601)) : { ...ok, result: { auth: [], retval: statusScVal(pocket) } };
    }
    const refusal = this.refusal(call, ledger, merchants);
    return refusal === undefined ? ok : simFailed(refusal);
  }

  /** Cobra el sobre en ese ledger, si el contrato lo paga. Devuelve si lo pagó. Sin `hash`, lo envió otra cuenta. */
  redeem(call: RedeemCall, ledger: number, merchants: ReadonlyMap<string, unknown>, hash?: string): boolean {
    const pocket = this.pockets.get(call.pocketId);
    if (pocket === undefined || this.refusal(call, ledger, merchants) !== undefined) return false;
    const digest = envelopeDigest(refOf(call), call);
    const contribution = call.contribute ? (call.amount * 200n) / 10_000n : 0n;
    this.pockets.set(call.pocketId, {
      ...pocket,
      remaining: pocket.remaining - call.amount - contribution,
      keys: pocket.keys.map((key, i) => (i === call.keyIndex ? { publicKey: key.publicKey, state: "redeemed", digest } : key)),
    });
    this.payments.push({ digest, merchant: call.merchant, amount: call.amount, hash });
    return true;
  }
}
