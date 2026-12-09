/**
 * La red de un relayer que corre en OTRO proceso: sus llamadas al RPC y a
 * Horizon viajan por el canal IPC de `fork` hasta el proceso del test, que las
 * contesta con una `FakeChain`.
 *
 * Sirve para matar al relayer con un SIGKILL de verdad sin perder "la red": lo
 * que pasó en la cadena vive en el proceso del test, que sigue ahí para
 * contárselo al relayer que arranque después.
 *
 * Las dos mitades están juntas a propósito: lo que una serializa, la otra lo
 * reconstruye.
 *   - `ipcClients()`      en el proceso hijo: los clientes que usa el servicio real.
 *   - `serveNetwork()`    en el proceso del test: contesta con la cadena.
 *
 * Por el canal solo pasa JSON. Los sobres y los resultados XDR van en base64.
 */
import type { ChildProcess } from "node:child_process";
import { Account, type Transaction, TransactionBuilder, rpc as sdkRpc, xdr } from "@stellar/stellar-sdk";
import type { FakeChain } from "./chain.js";
import { simFailed, simOk } from "./sim.js";

/** Una llamada del hijo a la red. */
export interface NetCall {
  type: "net";
  id: number;
  method: NetMethod;
  params: Record<string, string>;
}
/** La respuesta del test a esa llamada. */
export interface NetReply {
  type: "net-reply";
  id: number;
  value?: unknown;
  /** Si viene, la llamada falló: error de red, o un 404 de Horizon (`status`). */
  error?: { message: string; status?: number };
}

export type NetMethod =
  | "getAccount"
  | "getLedgerEntries"
  | "simulateTransaction"
  | "sendTransaction"
  | "getTransaction"
  | "getHealth"
  | "getNetwork"
  | "getContractInstance"
  | "horizon.loadAccount"
  | "horizon.transaction";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
export const isNetCall = (m: unknown): m is NetCall => isRecord(m) && m["type"] === "net";
const isNetReply = (m: unknown): m is NetReply => isRecord(m) && m["type"] === "net-reply";

// ─── Proceso hijo ────────────────────────────────────────────────────────────

/** Clientes de red para el servicio real: cada llamada se la hace al proceso padre y espera su respuesta. */
export function ipcClients(): { rpc: object; horizon: object } {
  if (process.send === undefined) throw new Error("ipcClients: este proceso no tiene canal IPC (no lo lanzó `fork`)");
  const send: (message: NetCall) => void = process.send.bind(process);
  const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (e: Error) => void }>();
  let nextId = 1;

  process.on("message", (message: unknown) => {
    if (!isNetReply(message)) return;
    const call = waiting.get(message.id);
    if (call === undefined) return;
    waiting.delete(message.id);
    if (message.error === undefined) {
      call.resolve(message.value);
      return;
    }
    const { message: text, status } = message.error;
    call.reject(Object.assign(new Error(text), status === undefined ? {} : { response: { status } }));
  });

  function call<T>(method: NetMethod, params: Record<string, string> = {}): Promise<T> {
    const id = nextId;
    nextId += 1;
    return new Promise<T>((resolve, reject) => {
      waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
      send({ type: "net", id, method, params });
    });
  }

  const rpc = {
    getAccount: async (address: string): Promise<Account> => {
      const { sequence } = await call<{ sequence: string }>("getAccount", { address });
      return new Account(address, sequence);
    },
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      const key = keys[0];
      if (key === undefined) throw new Error("ipcClients: getLedgerEntries sin llaves");
      const res = await call<{ entries: Array<{ key: string; val: string }>; latestLedger: number }>("getLedgerEntries", {
        key: key.toXDR("base64"),
      });
      return {
        entries: res.entries.map((e) => ({
          key: xdr.LedgerKey.fromXDR(e.key, "base64"),
          val: xdr.LedgerEntryData.fromXDR(e.val, "base64"),
        })),
        latestLedger: res.latestLedger,
      };
    },
    simulateTransaction: async (tx: Transaction) => {
      // De la simulación solo viaja si falló y con qué error: es lo único que mira el relayer de estos tests.
      const res = await call<{ error?: string }>("simulateTransaction", { envelope: tx.toXDR() });
      return res.error === undefined ? simOk() : simFailed(res.error);
    },
    sendTransaction: async (tx: Transaction) => {
      const res = await call<Record<string, unknown> & { errorResult?: string }>("sendTransaction", { envelope: tx.toXDR() });
      return res.errorResult === undefined ? res : { ...res, errorResult: xdr.TransactionResult.fromXDR(res.errorResult, "base64") };
    },
    getTransaction: async (hash: string) => {
      const res = await call<Record<string, unknown> & { resultXdr?: string }>("getTransaction", { hash });
      return res.resultXdr === undefined ? res : { ...res, resultXdr: xdr.TransactionResult.fromXDR(res.resultXdr, "base64") };
    },
    getHealth: () => call("getHealth"),
    getNetwork: () => call("getNetwork"),
    getContractInstance: (contractId: string) => call("getContractInstance", { contractId }),
  };
  const horizon = {
    loadAccount: (account: string) => call("horizon.loadAccount", { account }),
    transactions: () => ({
      transaction: (hash: string) => ({ call: () => call("horizon.transaction", { hash }) }),
    }),
  };
  return { rpc, horizon };
}

// ─── Proceso del test ────────────────────────────────────────────────────────

/**
 * Qué hacer con una llamada del hijo:
 *   deliver   llega a la red y la respuesta vuelve (lo normal)
 *   lose      no llega a la red, y el hijo se queda esperando
 *   swallow   llega a la red, pero la respuesta no vuelve nunca
 */
export type Fate = "deliver" | "lose" | "swallow";

export interface NetworkServer {
  /** Todas las llamadas que hizo este hijo, en orden. */
  readonly calls: NetCall[];
  /** Deja de contestarle. */
  stop(): void;
}

function param(call: NetCall, name: string): string {
  const value = call.params[name];
  if (typeof value !== "string") throw new Error(`ipcNetwork: a ${call.method} le falta "${name}"`);
  return value;
}

/** Hace la llamada contra la cadena y devuelve la respuesta ya en JSON. */
async function answer(chain: FakeChain, passphrase: string, call: NetCall): Promise<unknown> {
  switch (call.method) {
    case "getAccount": {
      const account = await chain.getAccount(param(call, "address"));
      return { sequence: account.sequenceNumber() };
    }
    case "getLedgerEntries": {
      const res = await chain.getLedgerEntries(xdr.LedgerKey.fromXDR(param(call, "key"), "base64"));
      return {
        entries: res.entries.map((e) => ({ key: e.key.toXDR("base64"), val: e.val.toXDR("base64") })),
        latestLedger: res.latestLedger,
      };
    }
    case "simulateTransaction": {
      const sim = await chain.simulateTransaction(TransactionBuilder.fromXDR(param(call, "envelope"), passphrase) as Transaction);
      return sdkRpc.Api.isSimulationError(sim) ? { error: sim.error } : {};
    }
    case "sendTransaction": {
      const res = await chain.sendTransaction(TransactionBuilder.fromXDR(param(call, "envelope"), passphrase) as Transaction);
      return res.errorResult === undefined ? res : { ...res, errorResult: res.errorResult.toXDR("base64") };
    }
    case "getTransaction": {
      const res = (await chain.getTransaction(param(call, "hash"))) as unknown as Record<string, unknown> & {
        resultXdr?: xdr.TransactionResult;
      };
      return res.resultXdr === undefined ? res : { ...res, resultXdr: res.resultXdr.toXDR("base64") };
    }
    case "getHealth":
      return chain.getHealth();
    case "getNetwork":
      return chain.getNetwork();
    case "getContractInstance":
      return chain.getContractInstance(param(call, "contractId"));
    case "horizon.loadAccount":
      return chain.horizon.loadAccount(param(call, "account"));
    case "horizon.transaction":
      return chain.horizon.transactions().transaction(param(call, "hash")).call();
  }
}

/**
 * Atiende con `chain` las llamadas de red de `child`. `fate` decide, llamada a
 * llamada, si llega y si vuelve; ahí es donde un test elige el instante exacto
 * en que mata al hijo.
 */
export function serveNetwork(
  chain: FakeChain,
  child: ChildProcess,
  passphrase: string,
  fate: (call: NetCall) => Fate = () => "deliver",
): NetworkServer {
  const calls: NetCall[] = [];
  let stopped = false;

  const reply = (message: NetReply): void => {
    // El hijo puede haber muerto entre la llamada y la respuesta: no es un error del test.
    if (stopped || !child.connected) return;
    child.send(message, () => undefined);
  };
  const onMessage = (message: unknown): void => {
    if (stopped || !isNetCall(message)) return;
    calls.push(message);
    const what = fate(message);
    if (what === "lose") return;
    answer(chain, passphrase, message).then(
      (value) => {
        if (what === "deliver") reply({ type: "net-reply", id: message.id, value });
      },
      (e: unknown) => {
        if (what !== "deliver") return;
        const status = isRecord(e) && isRecord(e["response"]) ? e["response"]["status"] : undefined;
        reply({
          type: "net-reply",
          id: message.id,
          error: { message: e instanceof Error ? e.message : String(e), ...(typeof status === "number" ? { status } : {}) },
        });
      },
    );
  };
  child.on("message", onMessage);
  return {
    calls,
    stop: () => {
      stopped = true;
      child.off("message", onMessage);
    },
  };
}
