/** La lista de revocación: se descarga entera o no se afirma nada. */
import { describe, expect, it } from "vitest";
import { REVOCATION_LIST_URL, fetchRevocationList, parseRevocationList } from "../../src/attest/revocation.js";

const unavailable = expect.objectContaining({ name: "AttestationError", code: "revocation_list_unavailable" }) as Error;
const parse = (json: unknown) => parseRevocationList(Buffer.from(JSON.stringify(json)));
const REVOKED = { status: "REVOKED", reason: "KEY_COMPROMISE" };
/** Un `fetch` que da siempre esa respuesta y apunta qué se le pidió. */
const answer = (body: string | ReadableStream<Uint8Array> | null, init?: ResponseInit) => {
  const calls: [string, RequestInit | undefined][] = [];
  const fake = (async (url: string, options?: RequestInit) => {
    calls.push([url, options]);
    return new Response(body, init);
  }) as typeof fetch;
  return { fetch: fake, calls };
};

describe("la lista", () => {
  it("encuentra un número de serie como lo da Node: en mayúsculas y con un cero delante", () => {
    const list = parse({ entries: { c422027a: REVOKED, "6681152659205225093": REVOKED } });
    expect(list.size).toBe(2);
    expect(["0C422027A", "C422027A", "c422027a", "00c422027a", "6681152659205225093"].map((serial) => list.has(serial))).toEqual([true, true, true, true, true]);
    expect(["C422027B", "01", "0"].map((serial) => list.has(serial))).toEqual([false, false, false]);
  });

  it("lo suspendido también cuenta", () => {
    expect(parse({ entries: { a1: { status: "SUSPENDED" } } }).has("A1")).toBe(true);
  });

  it("un número de serie que no se puede buscar no se da por bueno", () => {
    expect(["-01", "", "0x1"].map((serial) => parse({ entries: { a1: REVOKED } }).has(serial))).toEqual([true, true, true]);
  });

  it.each([
    ["sin `entries`", {}],
    ["vacía", { entries: {} }],
    ["con las entradas en una lista", { entries: [] }],
    ["con una entrada que no es hexadecimal", { entries: { a1: REVOKED, "serie 7": REVOKED } }],
    ["con una entrada sin estado", { entries: { a1: {} } }],
    ["con una entrada que no es un objeto", { entries: { a1: null } }],
    ["que no es un objeto", null],
  ])("%s no vale", (_, json) => {
    expect(() => parse(json)).toThrow(unavailable);
  });

  it("que no es JSON no vale", () => {
    expect(() => parseRevocationList(Buffer.from("<html>"))).toThrow(unavailable);
  });
});

describe("la descarga", () => {
  it("la pide a Google, sin seguir redirecciones y con un plazo", async () => {
    const { fetch, calls } = answer(JSON.stringify({ entries: { a1: REVOKED } }));
    expect((await fetchRevocationList({ fetch })).has("A1")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe(REVOCATION_LIST_URL);
    expect(calls[0]?.[1]).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal) as AbortSignal });
  });

  it("se pide de nuevo en cada verificación", async () => {
    const { fetch, calls } = answer(JSON.stringify({ entries: { a1: REVOKED } }));
    await fetchRevocationList({ fetch });
    await fetchRevocationList({ fetch });
    expect(calls).toHaveLength(2);
  });

  it.each([
    ["un error del servidor, aunque traiga una lista", answer(JSON.stringify({ entries: { a1: REVOKED } }), { status: 503 })],
    ["una respuesta vacía", answer(null, { status: 204 })],
    ["una lista cortada", answer('{"entries":{"a1":')],
  ])("con %s no hay lista", async (_, { fetch }) => {
    await expect(fetchRevocationList({ fetch })).rejects.toThrow(unavailable);
  });

  it("sin red no hay lista", async () => {
    const offline = (() => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
    await expect(fetchRevocationList({ fetch: offline })).rejects.toThrow(unavailable);
  });

  it("una respuesta sin fin se corta", async () => {
    const endless = new ReadableStream<Uint8Array>({ pull: (controller) => controller.enqueue(new Uint8Array(1024 * 1024)) });
    await expect(fetchRevocationList({ fetch: answer(endless).fetch })).rejects.toThrow("mide más de");
  });
});
