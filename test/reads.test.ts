/**
 * networkInfo (la lectura de red de /v1/health) y la guarda de XDR del
 * protocolo vigente.
 *
 * Contexto: cuando testnet pasó al Protocolo 30, `/v1/health` empezó a
 * responder 503 `RPC_UNREACHABLE` con el RPC perfectamente sano. El health
 * llamaba a `rpc.getLatestLedger()`, el SDK decodifica ahí la cabecera del
 * ledger y el 17.0.1 no conocía la variante nueva de `StellarValue.ext`
 * (CAP-88). Estos tests fijan las tres defensas: el health ya no decodifica
 * XDR, el fallo se clasifica, y el SDK instalado entiende el Protocolo 30.
 */
import { Keypair, Networks, NotFoundError, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { RelayerError } from "../src/errors.js";
import type { Logger } from "../src/logger.js";
import {
  VERIFIED_PROTOCOL,
  chainHistory,
  networkInfo,
  type AccountEntriesRpcLike,
  type HorizonHistoryLike,
  type NetworkRpcLike,
} from "../src/stellar/reads.js";

const TESTNET = Networks.TESTNET;

function fakeRpc(overrides: Partial<Record<keyof NetworkRpcLike, () => Promise<unknown>>> = {}): NetworkRpcLike {
  return {
    getNetwork: async () => ({ passphrase: TESTNET, protocolVersion: "30" }),
    getHealth: async () => ({ status: "healthy", latestLedger: 6_132_347, oldestLedger: 6_011_388, ledgerRetentionWindow: 120_960 }),
    ...overrides,
  } as NetworkRpcLike;
}

function spyLogger(): { logger: Logger; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> } {
  const warn = vi.fn();
  const error = vi.fn();
  return { logger: { warn, error, info: vi.fn(), debug: vi.fn() } as unknown as Logger, warn, error };
}

async function failure(p: Promise<unknown>): Promise<RelayerError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RelayerError) return e;
    throw e;
  }
  throw new Error("se esperaba un RelayerError y la promesa resolvió");
}

describe("networkInfo — lectura de red de /v1/health", () => {
  it("devuelve protocolo y último ledger con getNetwork + getHealth (JSON plano), acepte el protocolo como string o número", async () => {
    expect(await networkInfo(fakeRpc(), TESTNET)).toEqual({ protocolVersion: 30, latestLedger: 6_132_347 });
    const numeric = fakeRpc({ getNetwork: async () => ({ passphrase: TESTNET, protocolVersion: 31 }) });
    expect((await networkInfo(numeric, TESTNET)).protocolVersion).toBe(31);
  });

  it("no necesita getLatestLedger: funciona con un RPC que solo tiene los dos métodos sin XDR", async () => {
    // El objeto NO tiene getLatestLedger. Si networkInfo volviera a llamarlo
    // (y con él a decodificar la cabecera del ledger), este test fallaría con
    // un TypeError en vez de pasar.
    const rpc = fakeRpc();
    expect("getLatestLedger" in rpc).toBe(false);
    await expect(networkInfo(rpc, TESTNET)).resolves.toMatchObject({ latestLedger: 6_132_347 });
  });

  it("RPC que no contesta (red, timeout, HTTP ≠ 2xx) → RPC_UNREACHABLE reason=network; el texto crudo solo va al log", async () => {
    const { logger, warn } = spyLogger();
    const rpc = fakeRpc({
      getHealth: async () => {
        throw new Error("connect ECONNREFUSED 10.0.0.7:8000 host-interno");
      },
    });
    const e = await failure(networkInfo(rpc, TESTNET, logger));
    expect(e.code).toBe("RPC_UNREACHABLE");
    expect(e.http).toBe(503);
    expect(e.details).toEqual({ stage: "networkInfo", reason: "network" });
    expect(e.message).toBe("El RPC de Stellar no responde.");
    expect(JSON.stringify(e.toBody())).not.toContain("host-interno");
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ stage: "networkInfo", reason: "network", err: expect.stringContaining("ECONNREFUSED") }),
      expect.any(String),
    );
  });

  it("error JSON-RPC (el SDK lo rechaza como objeto plano { code, message }) → reason=rpc_error, y el log lleva código y mensaje, no \"[object Object]\"", async () => {
    const { logger, warn } = spyLogger();
    const rpc = fakeRpc({
      // Lo que responde getHealth cuando el nodo va atrasado.
      getHealth: () => Promise.reject({ code: -32603, message: "latency (45s) since last known ledger closed is too high (>30s)" }),
    });
    const e = await failure(networkInfo(rpc, TESTNET, logger));
    expect(e.code).toBe("RPC_UNREACHABLE");
    expect(e.details).toEqual({ stage: "networkInfo", reason: "rpc_error" });
    expect(JSON.stringify(e.toBody())).not.toContain("latency");
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "rpc_error", rpcCode: -32603, err: expect.stringContaining("latency (45s)") }),
      expect.any(String),
    );
  });

  it("status distinto de \"healthy\" → reason=rpc_error (el nodo contestó, pero no está para operar)", async () => {
    const rpc = fakeRpc({ getHealth: async () => ({ status: "unhealthy", latestLedger: 6_132_347 }) });
    const e = await failure(networkInfo(rpc, TESTNET));
    expect(e.code).toBe("RPC_UNREACHABLE");
    expect(e.details).toEqual({ stage: "networkInfo", reason: "rpc_error" });
  });

  it.each([
    ["getHealth sin latestLedger", { getHealth: async () => ({ status: "healthy" }) }],
    ["latestLedger no entero", { getHealth: async () => ({ status: "healthy", latestLedger: "abc" }) }],
    ["latestLedger 0", { getHealth: async () => ({ status: "healthy", latestLedger: 0 }) }],
    ["getHealth sin status", { getHealth: async () => ({ latestLedger: 10 }) }],
    ["getHealth devuelve undefined (cuerpo sin result)", { getHealth: async () => undefined }],
    ["protocolVersion no numérico", { getNetwork: async () => ({ passphrase: TESTNET, protocolVersion: "treinta" }) }],
    ["getNetwork sin passphrase", { getNetwork: async () => ({ protocolVersion: "30" }) }],
    ["getNetwork devuelve null", { getNetwork: async () => null }],
  ])("respuesta con forma inesperada (%s) → reason=unexpected_response, registrado como error", async (_name, overrides) => {
    const { logger, error } = spyLogger();
    const e = await failure(networkInfo(fakeRpc(overrides), TESTNET, logger));
    expect(e.code).toBe("RPC_UNREACHABLE");
    expect(e.details).toEqual({ stage: "networkInfo", reason: "unexpected_response" });
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("RPC de OTRA red que NETWORK → INTERNAL reason=network_mismatch (despliegue mal hecho, no reintentable); el passphrase recibido solo va al log", async () => {
    const { logger, error } = spyLogger();
    const rpc = fakeRpc({ getNetwork: async () => ({ passphrase: Networks.PUBLIC, protocolVersion: "30" }) });
    const e = await failure(networkInfo(rpc, TESTNET, logger));
    expect(e.code).toBe("INTERNAL");
    expect(e.http).toBe(500);
    expect(e.toBody().error.retryable).toBe(false);
    expect(e.details).toEqual({ stage: "networkInfo", reason: "network_mismatch" });
    expect(JSON.stringify(e.toBody())).not.toContain("Public Global");
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "network_mismatch", expected: TESTNET, got: Networks.PUBLIC }),
      expect.any(String),
    );
  });
});

describe("guarda de XDR: el SDK instalado entiende el protocolo verificado", () => {
  /**
   * Cabecera de ledger SINTÉTICA de Protocolo 30 (bytes de relleno fijos; no es
   * un ledger real): `ledgerVersion = 30` y `scpValue.ext =
   * STELLAR_VALUE_SIGNED_MS` (3), la variante que añade CAP-88 y que llevan las
   * cabeceras desde el upgrade. Con @stellar/stellar-sdk 17.0.1 decodificarla
   * lanza "LedgerHeader.scpValue.ext.v: unknown enum value 3", que es justo lo
   * que tumbó el health. Si alguien baja el SDK por debajo de 17.3, este test
   * lo dice antes de desplegar. La decodificación contra ledgers REALES la hace
   * la sonda (`npm run sonda`).
   */
  const P30_HEADER =
    "AAAAHgEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAAAAAaxc5mAAAAAAAAAADAAABolK4+jsAAAAA0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzcAAABAxLNxA0wNWiN+SIzC7iUcJZIYA+QF/7NpO8nbQAvItnUdsysKf5CZwgY7XTvqGLG3MN+wl+myJ82Ocdl+cNvuAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQAXZJ7DeC2s6dkAAAAAAAAB1vNFQAAAAAAAAAAAAAAKgAAAGQATEtAAAAAZAUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIAAAAAA==";

  it("decodifica una cabecera con StellarValue.ext = STELLAR_VALUE_SIGNED_MS (Protocolo 30, CAP-88)", () => {
    const header = xdr.LedgerHeader.fromXdr(P30_HEADER, "base64");
    expect(header.ledgerVersion).toBe(30);
    expect(header.ledgerSeq).toBe(6_132_347);
    expect(header.scpValue.closeTime).toBe(1_796_684_184n);
    const ext = header.scpValue.ext;
    if (ext.type !== "stellarValueSignedMs") throw new Error(`ext inesperado: ${ext.type}`);
    // closeTime (s) == closeTimeMs / 1000: lo que fija CAP-88.
    expect(ext.signedMsValue.closeTimeMs).toBe(1_796_684_184_123n);
    // Ida y vuelta exacta: nada se pierde al reserializar.
    expect(header.toXdr("base64")).toBe(P30_HEADER);
  });

  it("VERIFIED_PROTOCOL no va por delante de lo que el SDK instalado sabe decodificar", () => {
    // Las dos variantes del Protocolo 30 existen en el XDR generado del SDK.
    expect(xdr.StellarValueType.fromValue(3).name).toBe("stellarValueSignedMs");
    expect(xdr.StellarValueType.fromValue(4).name).toBe("stellarValueEmptyTxSetMs");
    expect(VERIFIED_PROTOCOL).toBe(30);
  });
});

/**
 * Las dos lecturas de respaldo de la recuperación (src/journal/resolve.ts,
 * reglas 4 y 5). De ellas depende que un sobre se dé por "no aplicado": lo que
 * importa aquí es que "no existe" y "no pude preguntar" no se confundan nunca.
 */
describe("chainHistory — secuencia de la cuenta (RPC) y transacción por hash (Horizon)", () => {
  const account = Keypair.random().publicKey();
  const accountId = Keypair.fromPublicKey(account).xdrPublicKey();

  const accountEntry = (seqNum: bigint): xdr.LedgerEntryData =>
    xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId,
        balance: 1_000_000_000n,
        seqNum,
        numSubEntries: 0,
        inflationDest: null,
        flags: 0,
        homeDomain: "",
        thresholds: new Uint8Array([1, 0, 0, 0]),
        signers: [],
        ext: xdr.AccountEntryExt.v0(),
      }),
    );

  function entriesRpc(entries: xdr.LedgerEntryData[], latestLedger = 6_200_000) {
    const getLedgerEntries = vi.fn<AccountEntriesRpcLike["getLedgerEntries"]>(async () => ({
      entries: entries.map((val) => ({ val })),
      latestLedger,
    }));
    return { getLedgerEntries };
  }

  const noHorizon: HorizonHistoryLike = {
    transactions: () => {
      throw new Error("nadie debería llamar a Horizon en este test");
    },
  };
  const noRpc: AccountEntriesRpcLike = {
    getLedgerEntries: async () => {
      throw new Error("nadie debería llamar al RPC en este test");
    },
  };
  const horizonWith = (call: () => Promise<{ successful: boolean; ledger_attr: number }>) => {
    const transaction = vi.fn((_hash: string) => ({ call }));
    return { horizon: { transactions: () => ({ transaction }) } satisfies HorizonHistoryLike, transaction };
  };

  it("[TM-DUR-05] la secuencia sale de la entrada de ESA cuenta, con el ledger de la misma respuesta", async () => {
    const rpc = entriesRpc([accountEntry(5_001n)], 6_200_123);
    expect(await chainHistory(rpc, noHorizon).accountSequence(account)).toEqual({ sequence: "5001", ledger: 6_200_123 });

    expect(rpc.getLedgerEntries).toHaveBeenCalledTimes(1);
    const [key, ...rest] = rpc.getLedgerEntries.mock.calls[0] ?? [];
    expect(rest).toEqual([]);
    expect(key?.type).toBe("account");
    expect(key?.toXDR("base64")).toBe(xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })).toXDR("base64"));
  });

  it("una secuencia de 64 bits llega entera: no pasa por un número de JavaScript", async () => {
    const rpc = entriesRpc([accountEntry(9_007_199_254_740_993n)]);
    expect((await chainHistory(rpc, noHorizon).accountSequence(account)).sequence).toBe("9007199254740993");
  });

  it("si la cuenta no existe (o la entrada no es una cuenta) no hay secuencia, pero sí el ledger de la lectura", async () => {
    expect(await chainHistory(entriesRpc([], 77), noHorizon).accountSequence(account)).toEqual({ sequence: undefined, ledger: 77 });

    const other = xdr.LedgerEntryData.data(
      new xdr.DataEntry({ accountId, dataName: "x", dataValue: new Uint8Array([1]), ext: xdr.DataEntryExt.v0() }),
    );
    expect(await chainHistory(entriesRpc([other], 78), noHorizon).accountSequence(account)).toEqual({ sequence: undefined, ledger: 78 });
  });

  it("[TM-DUR-05] si el RPC no contesta, el fallo sube tal cual: no se convierte en \"la cuenta no existe\"", async () => {
    const boom = new Error("fetch failed");
    const rpc: AccountEntriesRpcLike = {
      getLedgerEntries: async () => {
        throw boom;
      },
    };
    await expect(chainHistory(rpc, noHorizon).accountSequence(account)).rejects.toBe(boom);
  });

  it("la transacción que Horizon conoce vuelve con su ledger, se aplicara con éxito o con fallo", async () => {
    const ok = horizonWith(async () => ({ successful: true, ledger_attr: 6_150_001 }));
    expect(await chainHistory(noRpc, ok.horizon).transaction("ab".repeat(32))).toEqual({ successful: true, ledger: 6_150_001 });
    expect(ok.transaction).toHaveBeenCalledWith("ab".repeat(32));

    const failed = horizonWith(async () => ({ successful: false, ledger_attr: 6_150_002 }));
    expect(await chainHistory(noRpc, failed.horizon).transaction("cd".repeat(32))).toEqual({ successful: false, ledger: 6_150_002 });
  });

  it("[TM-DUR-05] una respuesta de Horizon sin número de ledger, o sin decir si tuvo éxito, no prueba nada: cuenta como una lectura fallida", async () => {
    const answers: unknown[] = [
      { successful: true },
      { successful: true, ledger_attr: 0 },
      { successful: true, ledger_attr: "no es un número" },
      { successful: "true", ledger_attr: 6_150_001 },
      { ledger_attr: 6_150_001 },
    ];
    for (const answer of answers) {
      const odd = horizonWith(async () => answer as { successful: boolean; ledger_attr: number });
      await expect(chainHistory(noRpc, odd.horizon).transaction("ab".repeat(32))).rejects.toThrow(/sin `successful` o sin número de ledger/);
    }
    // El ledger puede llegar como texto: se acepta si es un entero.
    const text = horizonWith(async () => ({ successful: false, ledger_attr: "6150003" }) as unknown as { successful: boolean; ledger_attr: number });
    expect(await chainHistory(noRpc, text.horizon).transaction("ab".repeat(32))).toEqual({ successful: false, ledger: 6_150_003 });
  });

  it("un 404 de Horizon es \"no la conozco\": undefined", async () => {
    const sdk404 = horizonWith(async () => {
      throw new NotFoundError("Not Found", { status: 404 });
    });
    expect(await chainHistory(noRpc, sdk404.horizon).transaction("ab".repeat(32))).toBeUndefined();

    const plain404 = horizonWith(async () => {
      throw Object.assign(new Error("Request failed with status code 404"), { response: { status: 404 } });
    });
    expect(await chainHistory(noRpc, plain404.horizon).transaction("ab".repeat(32))).toBeUndefined();
  });

  it("[TM-DUR-05] cualquier otro fallo de Horizon sube tal cual: de un servicio que no contesta no se concluye nada", async () => {
    const down = new Error("connect ECONNREFUSED");
    const unreachable = horizonWith(async () => {
      throw down;
    });
    await expect(chainHistory(noRpc, unreachable.horizon).transaction("ab".repeat(32))).rejects.toBe(down);

    const busy = Object.assign(new Error("Request failed with status code 503"), { response: { status: 503 } });
    const overloaded = horizonWith(async () => {
      throw busy;
    });
    await expect(chainHistory(noRpc, overloaded.horizon).transaction("ab".repeat(32))).rejects.toBe(busy);
  });
});
