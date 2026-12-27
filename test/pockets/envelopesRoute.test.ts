/** Los bordes de `POST /v1/envelopes`, con un servicio de mentira. El camino entero va en gateway.test.ts. */
import { describe, expect, it, vi } from "vitest";
import { RelayerError } from "../../src/errors.js";
import type { PocketReading, PocketStatus } from "../../src/pockets/status.js";
import { ENVELOPES_ROUTE } from "../../src/routes/envelopes.js";
import { memoryState } from "../../src/state.js";
import type { StellarService } from "../../src/types.js";
import { TX, fakeService, freshAddr, makeApp, okWith, post } from "../helpers/app.js";
import { deploymentV2, newContract, writeDeployments } from "../helpers/deployments.js";
import { digestOf, newPocket } from "../helpers/envelopes.js";
import { pocketDeployment, writePocketDeployment } from "../helpers/pocket.js";

const LEDGER = 5_000;

/** Un relayer con `pocket`, un bolsillo suyo y un sobre. `chain` es lo que se lee del bolsillo: un test lo cambia. */
async function gateway(redeemEnvelope: StellarService["redeemEnvelope"] = okWith(TX)) {
  const v2 = deploymentV2();
  const contract = newContract();
  const pocket = newPocket(contract);
  const merchant = freshAddr();
  const envelope = pocket.envelope({ merchant });
  const chain: { read: () => PocketReading } = { read: () => ({ pocket: pocket.status, ledger: LEDGER }) };
  const service = fakeService({ pocketStatus: vi.fn(async () => chain.read()), redeemEnvelope: vi.fn(redeemEnvelope) });
  const state = memoryState();
  const env = { DEPLOYMENTS_FILE: writeDeployments(v2.json), POCKET_DEPLOYMENT_FILE: writePocketDeployment(pocketDeployment(v2.json, contract)) };
  const app = await makeApp({ service, state, env });
  const send = (body: unknown = envelope, headers: Record<string, string> = {}) => post(app, ENVELOPES_ROUTE, body, headers);
  return { service, state, pocket, merchant, envelope, chain, send };
}

describe("POST /v1/envelopes", () => {
  it("cobra el sobre y devuelve su digest y la transacción; en la tarea no queda más que de qué llave es", async () => {
    const { service, state, envelope, send } = await gateway();
    const response = await send();
    expect(response.statusCode).toBe(200);
    const digest = digestOf(envelope);
    expect(response.json()).toEqual({ ok: true, digest, ...TX });
    const { contract, pocketId, keyIndex, ...rest } = envelope;
    expect(service.redeemEnvelope).toHaveBeenCalledWith({ pocketId, keyIndex, ...rest, amount: BigInt(envelope.amount) }, expect.anything());
    expect(state.journal.list({ limit: 10 })).toMatchObject([{ kind: "pocket_redeem", idempotencyKey: digest, payload: JSON.stringify({ input: { contract, keyIndex, pocketId } }) }]);
    expect(state.quotas.size(), "cobrar no gasta ningún cupo diario").toBe(0);
  });

  it("el hexadecimal vale en mayúsculas: es el mismo sobre, también a la vez", async () => {
    let pay = (): void => undefined;
    const held = new Promise<void>((resolve) => (pay = resolve));
    const { service, envelope, send } = await gateway(async (input, hooks) => held.then(() => okWith(TX)(input, hooks)));
    const upper = { ...envelope, pocketId: envelope.pocketId.toUpperCase(), signature: envelope.signature.toUpperCase() };
    const responses = Promise.all([send(), send(upper)]);
    await vi.waitFor(() => expect(service.pocketStatus).toHaveBeenCalledTimes(2));
    pay();
    for (const response of await responses) expect(response.json()).toEqual({ ok: true, digest: digestOf(envelope), ...TX });
    expect(service.redeemEnvelope).toHaveBeenCalledOnce();
  });

  it("un cuerpo que no es un sobre es un 400, sin leer la cadena", async () => {
    const { service, envelope, send } = await gateway();
    const wrong: Record<string, unknown[]> = {
      contract: ["no", freshAddr()],
      pocketId: [envelope.pocketId.slice(2)],
      keyIndex: [-1, 1.5, 2 ** 32, "0"],
      merchant: ["no", envelope.merchant.slice(1)],
      amount: ["0", "01", "1.5", (1n << 127n).toString()],
      contribute: [undefined, 1],
      signature: [`${envelope.signature}00`, "zz".repeat(64)],
    };
    for (const [field, values] of Object.entries(wrong)) {
      for (const value of values) {
        const response = await send({ ...envelope, [field]: value });
        expect(response.statusCode, `${field}: ${String(value)}`).toBe(400);
        expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR", details: { issues: expect.stringMatching(`^${field}: `) } } });
      }
    }
    expect(service.pocketStatus).not.toHaveBeenCalled();
  });

  it("los valores más altos que admite el contrato llegan a compararse con el bolsillo", async () => {
    const { envelope, send } = await gateway();
    expect((await send({ ...envelope, keyIndex: 2 ** 32 - 1 })).json()).toMatchObject({ error: { details: { reason: "unknown_key" } } });
    expect((await send({ ...envelope, amount: ((1n << 127n) - 1n).toString() })).json()).toMatchObject({ error: { details: { reason: "amount_over_cap" } } });
  });

  it("un sobre que ya cobró se responde sin leer la cadena", async () => {
    const { service, chain, send } = await gateway();
    const first = await send();
    chain.read = () => {
      throw new RelayerError("RPC_UNREACHABLE", "El RPC no responde.");
    };
    expect((await send()).json()).toEqual(first.json());
    expect(service.pocketStatus).toHaveBeenCalledOnce();
  });

  it("la cabecera idempotency-key no cuenta: la llave es el sobre", async () => {
    const { service, pocket, merchant, send } = await gateway();
    const headers = { "idempotency-key": "la-misma" };
    const responses = [await send(pocket.envelope({ merchant }), headers), await send(pocket.envelope({ merchant, keyIndex: 1 }), headers)];
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200]);
    expect(service.redeemEnvelope).toHaveBeenCalledTimes(2);
  });

  it("una petición con la firma mala no hace fallar a las que llegan a la vez con la buena", async () => {
    const { service, envelope, send } = await gateway();
    const [bad, good] = await Promise.all([send({ ...envelope, signature: "11".repeat(64) }), send()]);
    expect(bad?.json()).toMatchObject({ error: { code: "ENVELOPE_REJECTED", details: { reason: "invalid_signature" } } });
    expect(good?.statusCode).toBe(200);
    expect(service.redeemEnvelope).toHaveBeenCalledOnce();
  });

  it("no existe sin un `pocket` configurado", async () => {
    const { envelope } = await gateway();
    const service = fakeService();
    const response = await post(await makeApp({ service, env: { DEPLOYMENTS_FILE: writeDeployments(deploymentV2().json) } }), ENVELOPES_ROUTE, envelope);
    expect(response.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(service.pocketStatus).not.toHaveBeenCalled();
  });
});

describe("si el envío falla, cómo quedó el sobre lo dice el bolsillo", () => {
  const failed = (ledger = LEDGER) => new RelayerError("TX_FAILED", "La transacción falló on-chain.", { txHash: TX.txHash, ledger });
  const used = new RelayerError("ENVELOPE_CONFLICT", "Esa llave ya pagó un sobre.", { contractCode: 608 });
  const expired = new RelayerError("ENVELOPE_EXPIRED", "El plazo ya pasó.", { contractCode: 610 });
  const unknown = new RelayerError("TX_OUTCOME_UNKNOWN", "No se sabe qué pasó.");
  type Key = PocketStatus["keys"][number];
  /** Cómo está el bolsillo al leerlo otra vez. */
  const now =
    (key: { state: "unused" } | { state: "redeemed"; digest: "este" | "otro" }, ledger = LEDGER) =>
    (pocket: PocketStatus, digest: string): PocketReading => {
      const state = key.state === "unused" ? key : { state: key.state, digest: key.digest === "este" ? digest : "bb".repeat(32) };
      return { pocket: { ...pocket, keys: pocket.keys.map((k, i) => (i === 0 ? ({ publicKey: k.publicKey, ...state } as Key) : k)) }, ledger };
    };
  const unused = now({ state: "unused" });
  const paid = now({ state: "redeemed", digest: "este" });
  const other = now({ state: "redeemed", digest: "otro" });
  const late = now({ state: "unused" }, 20_000);
  const down = (): never => {
    throw new RelayerError("RPC_UNREACHABLE", "El RPC no responde.");
  };

  it.each<[string, Error, (pocket: PocketStatus, digest: string) => PocketReading, number, string | undefined]>([
    ["falló y sigue sin cobrar: el fallo", failed(), unused, 502, "TX_FAILED"],
    ["falló en un ledger que esta lectura no vio: reintentar", failed(LEDGER + 1), unused, 503, "RPC_UNREACHABLE"],
    ["falló y lo cobró otro: pagado", failed(), paid, 200, undefined],
    ["falló y se cobró otro sobre: conflicto", failed(), other, 409, "ENVELOPE_CONFLICT"],
    ["falló y venció: vencido", failed(), late, 410, "ENVELOPE_EXPIRED"],
    ["falló y no se puede leer: reintentar", failed(), down, 503, "RPC_UNREACHABLE"],
    ["la llave estaba usada, por este sobre: pagado", used, paid, 200, undefined],
    ["la llave estaba usada, pero aún no se ve: reintentar", used, unused, 503, "RPC_UNREACHABLE"],
    ["estaba vencido, pero pagado: pagado", expired, paid, 200, undefined],
    ["estaba vencido, pero aún no se ve: reintentar", expired, unused, 503, "RPC_UNREACHABLE"],
    ["no se sabe qué pasó, y está pagado: pagado", unknown, paid, 200, undefined],
    ["no se sabe qué pasó, y sigue sin cobrar: eso mismo", unknown, unused, 503, "TX_OUTCOME_UNKNOWN"],
  ])("%s", async (_name, error, after, status, code) => {
    const { envelope, pocket, chain, send } = await gateway(async () => {
      chain.read = () => after(pocket.status, digestOf(envelope));
      throw error;
    });
    const response = await send();
    expect(response.statusCode).toBe(status);
    if (code === undefined) expect(response.json()).toEqual({ ok: true, digest: digestOf(envelope), txHash: null, ledger: null });
    else expect(response.json()).toMatchObject({ error: { code, retryable: code === "RPC_UNREACHABLE" } });
  });

  it("si no pudo cambiar nada en la cadena, no lo lee otra vez", async () => {
    for (const code of ["MERCHANT_NOT_FOUND", "RPC_UNREACHABLE", "QUEUE_FULL", "TX_TIMEOUT"] as const) {
      const { service, send } = await gateway(async () => Promise.reject(new RelayerError(code, "x")));
      expect((await send()).json()).toMatchObject({ error: { code } });
      expect(service.pocketStatus).toHaveBeenCalledOnce();
    }
    const { service, send } = await gateway(async () => Promise.reject(new Error("un fallo del programa")));
    expect((await send()).json()).toMatchObject({ error: { code: "INTERNAL" } });
    expect(service.pocketStatus).toHaveBeenCalledOnce();
  });
});
