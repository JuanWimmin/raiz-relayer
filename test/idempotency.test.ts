/**
 * Lo que queda de la idempotencia dentro de un proceso (src/idempotency.ts):
 * compartir la promesa de una petición en curso y la forma canónica de un cuerpo.
 * La llave y el resultado viven en el diario de tareas: sus reglas (plazo,
 * reintento de una tarea en vuelo, liberación de la llave) se prueban en
 * test/journal/store.test.ts y test/journal/requests.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import { isRelayerError } from "../src/errors.js";
import { InFlightRequests, canonicalJson, hashBody } from "../src/idempotency.js";

/** Promesa que se resuelve desde fuera (para simular un job en vuelo). */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("hashBody", () => {
  it("es estable ante el orden de las claves y distinto para bodies distintos", () => {
    expect(hashBody({ a: 1, b: { c: [1, 2] } })).toBe(hashBody({ b: { c: [1, 2] }, a: 1 }));
    expect(hashBody({ a: 1 })).not.toBe(hashBody({ a: 2 }));
    expect(hashBody(undefined)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("canonicalJson", () => {
  it("ordena las claves en todos los niveles y escribe un bigint como texto decimal", () => {
    expect(canonicalJson({ b: 1, a: { d: [{ z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[{"y":2,"z":1}]},"b":1}');
    expect(canonicalJson({ amountStroops: 12_345_678_901_234_567_890n })).toBe('{"amountStroops":"12345678901234567890"}');
  });

  it("lo que no tiene forma en JSON sale como null, nunca como texto vacío", () => {
    expect(canonicalJson(undefined)).toBe("null");
    expect(canonicalJson({ a: undefined })).toBe("{}");
  });
});

describe("InFlightRequests", () => {
  it("comparte la promesa en curso: fn se llama 1 vez para 2 llamadas simultáneas", async () => {
    const inFlight = new InFlightRequests();
    const d = deferred<string>();
    const fn = vi.fn(() => d.promise);
    const h = hashBody({ x: 1 });

    const p1 = inFlight.run("faucet", "k1", h, fn);
    const p2 = inFlight.run("faucet", "k1", h, fn);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(inFlight.size()).toBe(1);

    d.resolve("tx");
    await expect(p1).resolves.toBe("tx");
    await expect(p2).resolves.toBe("tx");
  });

  it("cuando la petición termina la entrada se olvida: de ahí en adelante responde el diario", async () => {
    const inFlight = new InFlightRequests();
    const fn = vi.fn(async () => "tx");
    const h = hashBody({ x: 1 });
    await inFlight.run("faucet", "k1", h, fn);
    expect(inFlight.size()).toBe(0);
    await inFlight.run("faucet", "k1", h, fn);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("misma key con body distinto mientras la primera sigue en curso → IDEMPOTENCY_MISMATCH", async () => {
    const inFlight = new InFlightRequests();
    const d = deferred<string>();
    const first = inFlight.run("faucet", "k1", hashBody({ x: 1 }), () => d.promise);
    const other = vi.fn(async () => "b");
    await expect(inFlight.run("faucet", "k1", hashBody({ x: 2 }), other)).rejects.toSatisfy(
      (e: unknown) => isRelayerError(e) && e.code === "IDEMPOTENCY_MISMATCH" && e.http === 422,
    );
    expect(other).not.toHaveBeenCalled();
    d.resolve("a");
    await expect(first).resolves.toBe("a");
  });

  it("el scope separa las keys", async () => {
    const inFlight = new InFlightRequests();
    const d = deferred<string>();
    const h = hashBody({ x: 1 });
    const faucet = inFlight.run("faucet", "k1", h, () => d.promise);
    await expect(inFlight.run("mint", "k1", h, async () => "b")).resolves.toBe("b");
    d.resolve("a");
    await expect(faucet).resolves.toBe("a");
  });

  it("un error tampoco deja entrada: el siguiente intento vuelve a ejecutar fn", async () => {
    const inFlight = new InFlightRequests();
    const h = hashBody({});
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce("ok");
    await expect(inFlight.run("s", "k", h, fn)).rejects.toThrow("boom");
    expect(inFlight.size()).toBe(0);
    await expect(inFlight.run("s", "k", h, fn)).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("un throw síncrono de fn se trata como rechazo", async () => {
    const inFlight = new InFlightRequests();
    await expect(
      inFlight.run("s", "k", hashBody({}), () => {
        throw new Error("sync");
      }),
    ).rejects.toThrow("sync");
    expect(inFlight.size()).toBe(0);
  });
});
