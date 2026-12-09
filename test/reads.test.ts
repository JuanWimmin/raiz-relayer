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
import { Networks, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { RelayerError } from "../src/errors.js";
import type { Logger } from "../src/logger.js";
import { VERIFIED_PROTOCOL, networkInfo, type NetworkRpcLike } from "../src/stellar/reads.js";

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
