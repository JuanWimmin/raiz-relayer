/**
 * GET /v1/events y el resumen del índice en /v1/health.
 *
 * La app es la real, sobre una base de verdad; el índice se llena con el
 * indexador real contra el RPC de mentira, o escribiendo en el almacén cuando
 * hace falta dejar una fuente por detrás de otra.
 */
import { describe, expect, it } from "vitest";
import { EventIndexer } from "../../src/events/indexer.js";
import { eventSourcesFor } from "../../src/events/sources.js";
import type { NewEvent } from "../../src/events/store.js";
import { EVENT_LIST_DEFAULT } from "../../src/routes/events.js";
import { sqliteState } from "../../src/state.js";
import { fromIp, makeApp, testConfig } from "../helpers/app.js";
import { fakeClock, freshDatabase } from "../helpers/db.js";
import {
  FakeEventsRpc,
  type FakeRpcOptions,
  MERCHANT,
  POOL,
  TERRITORY_A,
  TERRITORY_B,
  TREASURY,
  VISITOR,
  brokenPaymentEvent,
  closedAt,
  endOfLedger,
  eventId,
  executionEvent,
  paymentEvent,
  realEvents,
  recordingLogger,
  txHashOf,
  visitorOf,
} from "../helpers/events.js";

const T0 = Date.UTC(2026, 11, 9, 15, 0, 0);
const SOURCES = eventSourcesFor(testConfig().deployments);
const [PAYMENTS, EXECUTIONS] = SOURCES as [(typeof SOURCES)[number], (typeof SOURCES)[number]];

interface EventsBody {
  ok: boolean;
  events: { id: string; kind: string; ledger: number; contractId: string; territoryId: string; payload: Record<string, string> }[];
  nextAfter: string | null;
  throughLedger: number | null;
  complete: boolean;
  sources: { kind: string; contractId: string; active: boolean; startLedger: number; lastLedger: number | null }[];
  gaps: { kind: string; fromLedger: number; toLedger: number; reason: string }[];
  gapCount: number;
}
type ErrorBody = { ok: boolean; error: { code: string; message: string } };

async function setup(opts: { rpc?: FakeRpcOptions; env?: Record<string, string>; startLedger?: number } = {}) {
  const clock = fakeClock(T0);
  const state = sqliteState(freshDatabase(), { now: clock.now });
  const app = await makeApp({ state, now: clock.now, ...(opts.env === undefined ? {} : { env: opts.env }) });
  const rpc = new FakeEventsRpc(opts.rpc);
  const indexer = new EventIndexer({ rpc, store: state.events, sources: SOURCES, startLedger: opts.startLedger, logger: recordingLogger().logger });
  const get = async (query = "", headers: Record<string, string> = {}) => {
    const res = await app.inject({ method: "GET", url: `/v1/events${query}`, headers });
    return { res, body: res.json() as EventsBody };
  };
  return { app, state, store: state.events, rpc, indexer, clock, get };
}

function stored(ledger: number, tx = 0, index = 0, over: Partial<NewEvent> = {}): NewEvent {
  return {
    id: eventId(ledger, tx, index),
    ledger,
    closedAt: closedAt(ledger),
    txHash: txHashOf(ledger, tx),
    territoryId: TERRITORY_A,
    payload: { merchant: MERCHANT, amount: "7500000", tip: "150000" },
    ...over,
  };
}

const ids = (body: EventsBody): string[] => body.events.map((e) => e.id);

describe("GET /v1/events", () => {
  it("las fuentes del índice son las del archivo de despliegue", () => {
    expect(SOURCES.map((s) => [s.kind, s.contractId])).toEqual([
      ["payment", POOL],
      ["execution", TREASURY],
    ]);
  });

  it("antes de la primera pasada: sin eventos, sin horizonte, y no dice estar completo", async () => {
    const { get } = await setup();
    const { res, body } = await get();
    expect(res.statusCode).toBe(200);
    expect(body).toEqual({ ok: true, events: [], nextAfter: null, throughLedger: null, complete: false, sources: [], gaps: [], gapCount: 0 });
  });

  it("[TM-EVT-01] devuelve los eventos en el orden de la cadena, con lo decodificado, las fuentes y el horizonte", async () => {
    const payment = paymentEvent({ ledger: 2_000, tx: 3, index: 1 }, { amount: 12_345_678n, tip: 246_913n });
    const execution = executionEvent({ ledger: 2_500 }, { proposalId: 42n, amount: 9_000_000n });
    const other = paymentEvent({ ledger: 3_000 }, { territory: TERRITORY_B });
    const { indexer, get } = await setup({ rpc: { latest: 5_000, events: [other, execution, payment] } });
    await indexer.tick();

    const { res, body } = await get();
    expect(res.statusCode).toBe(200);
    expect(body).toEqual({
      ok: true,
      events: [
        {
          id: payment.id,
          kind: "payment",
          schemaVersion: 1,
          contractId: POOL,
          ledger: 2_000,
          closedAt: closedAt(2_000) / 1_000,
          txHash: payment.txHash,
          eventIndex: 1,
          territoryId: TERRITORY_A,
          payload: { merchant: MERCHANT, amount: "12345678", tip: "246913" },
        },
        {
          id: execution.id,
          kind: "execution",
          schemaVersion: 1,
          contractId: TREASURY,
          ledger: 2_500,
          closedAt: closedAt(2_500) / 1_000,
          txHash: execution.txHash,
          eventIndex: 0,
          territoryId: TERRITORY_A,
          payload: { proposalId: "42", amount: "9000000", recipient: MERCHANT },
        },
        {
          id: other.id,
          kind: "payment",
          schemaVersion: 1,
          contractId: POOL,
          ledger: 3_000,
          closedAt: closedAt(3_000) / 1_000,
          txHash: other.txHash,
          eventIndex: 0,
          territoryId: TERRITORY_B,
          payload: { merchant: MERCHANT, amount: "7500000", tip: "150000" },
        },
      ],
      nextAfter: null,
      throughLedger: 5_000,
      complete: true,
      sources: [
        { kind: "payment", contractId: POOL, schemaVersion: 1, active: true, startLedger: 1_120, lastLedger: 5_000, updatedAt: T0 / 1_000 },
        { kind: "execution", contractId: TREASURY, schemaVersion: 1, active: true, startLedger: 1_120, lastLedger: 5_000, updatedAt: T0 / 1_000 },
      ],
      gaps: [],
      gapCount: 0,
    });
  });

  it("[TM-EVT-03] en la respuesta no aparece quién pagó, tampoco la de un pago real de testnet", async () => {
    const vector = realEvents().find((v) => v.kind === "payment")!;
    const real = {
      ...paymentEvent({ ledger: vector.ledger, tx: 1, index: vector.eventIndex }),
      txHash: vector.txHash,
      topic: vector.topic,
      value: vector.value,
    };
    const { indexer, get } = await setup({ rpc: { oldest: vector.ledger - 500, latest: vector.ledger + 500, events: [real, paymentEvent({ ledger: vector.ledger + 10 })] } });
    await indexer.tick();

    const { res, body } = await get();
    expect(body.events).toHaveLength(2);
    expect(body.events[0]).toMatchObject({ territoryId: vector.expected.territoryId, payload: vector.expected.payload });
    expect(Object.keys(body.events[0]!.payload).sort()).toEqual(["amount", "merchant", "tip"]);
    expect(res.body).not.toContain(visitorOf(vector));
    expect(res.body).not.toContain(VISITOR);
    expect(res.body).not.toContain(vector.value);
  });

  it("filtra por tipo y por territorio; el territorio se acepta en mayúsculas", async () => {
    const { indexer, get } = await setup({
      rpc: {
        latest: 5_000,
        events: [
          paymentEvent({ ledger: 2_000 }),
          paymentEvent({ ledger: 2_100 }, { territory: TERRITORY_B }),
          executionEvent({ ledger: 2_200 }, { territory: TERRITORY_B }),
          executionEvent({ ledger: 2_300 }),
        ],
      },
    });
    await indexer.tick();

    const payments = await get("?kind=payment");
    expect(ids(payments.body)).toEqual([eventId(2_000), eventId(2_100)]);
    // Las fuentes y el horizonte son los de ese tipo.
    expect(payments.body.sources.map((s) => s.kind)).toEqual(["payment"]);
    expect(ids((await get("?kind=execution")).body)).toEqual([eventId(2_200), eventId(2_300)]);
    expect(ids((await get(`?territoryId=${TERRITORY_B}`)).body)).toEqual([eventId(2_100), eventId(2_200)]);
    expect(ids((await get(`?territoryId=${TERRITORY_B.toUpperCase()}`)).body)).toEqual([eventId(2_100), eventId(2_200)]);
    expect(ids((await get(`?kind=execution&territoryId=${TERRITORY_B}`)).body)).toEqual([eventId(2_200)]);
    expect((await get(`?territoryId=${"00".repeat(32)}`)).body).toMatchObject({ events: [], nextAfter: null, complete: true, throughLedger: 5_000 });
  });

  it("[TM-EVT-01] se pagina con `after`: página a página salen todos, una sola vez y en orden", async () => {
    const events = Array.from({ length: 7 }, (_, i) => (i % 2 === 0 ? paymentEvent({ ledger: 2_000 + i * 100 }) : executionEvent({ ledger: 2_000 + i * 100 })));
    const { indexer, get } = await setup({ rpc: { latest: 5_000, events } });
    await indexer.tick();
    const all = events.map((e) => e.id).sort();

    const first = (await get("?limit=3")).body;
    expect(ids(first)).toEqual(all.slice(0, 3));
    expect(first.nextAfter).toBe(all[2]);
    const second = (await get(`?limit=3&after=${first.nextAfter}`)).body;
    expect(ids(second)).toEqual(all.slice(3, 6));
    expect(second.nextAfter).toBe(all[5]);
    const third = (await get(`?limit=3&after=${second.nextAfter}`)).body;
    expect(ids(third)).toEqual(all.slice(6));
    // Una página que no viene llena es la última por ahora.
    expect(third.nextAfter).toBeNull();

    // Si la última viene justo llena, la siguiente viene vacía.
    const exact = (await get(`?limit=1&after=${all[5]}`)).body;
    expect(exact.nextAfter).toBe(all[6]);
    expect((await get(`?limit=1&after=${all[6]}`)).body).toMatchObject({ events: [], nextAfter: null });
    // `after` no tiene que ser el id de un evento guardado: vale cualquier posición de la cadena.
    expect(ids((await get(`?after=${endOfLedger(2_450)}`)).body)).toEqual(all.slice(5));
  });

  it("sin `limit` devuelve 100; el máximo es 200", async () => {
    const events = Array.from({ length: 230 }, (_, i) => paymentEvent({ ledger: 2_000 + i }));
    const { indexer, get } = await setup({ rpc: { latest: 5_000, events } });
    await indexer.tick();
    const byDefault = (await get()).body;
    expect(EVENT_LIST_DEFAULT).toBe(100);
    expect(byDefault.events).toHaveLength(100);
    expect(byDefault.nextAfter).toBe(eventId(2_099));
    const most = (await get("?limit=200")).body;
    expect(most.events).toHaveLength(200);
    expect(most.nextAfter).toBe(eventId(2_199));
    expect((await get(`?limit=200&after=${most.nextAfter}`)).body).toMatchObject({ nextAfter: null, events: { length: 30 } });
  });

  it("[TM-EVT-01] una fuente que va por detrás marca el horizonte: quien pagina con `after` no se salta lo que ella todavía no leyó", async () => {
    const { store, get } = await setup();
    const payments = store.createSource(PAYMENTS, 1_000);
    const executions = store.createSource(EXECUTIONS, 1_000);
    // Los pagos están leídos hasta el 7000; las ejecuciones, solo hasta el 3500.
    store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(7_000), lastLedger: 7_000, events: [stored(2_000), stored(4_000), stored(6_000)] });
    store.commit(executions.id, { expectedCursor: null, cursor: endOfLedger(3_500), lastLedger: 3_500, events: [stored(3_000, 1)] });

    const early = (await get()).body;
    expect(early.throughLedger).toBe(3_500);
    // Los pagos del 4000 y el 6000 ya están en la base, pero todavía no se entregan.
    expect(ids(early)).toEqual([eventId(2_000), eventId(3_000, 1)]);
    expect(early.complete).toBe(true);
    expect(early.sources.map((s) => [s.kind, s.lastLedger])).toEqual([
      ["payment", 7_000],
      ["execution", 3_500],
    ]);
    const position = early.events[early.events.length - 1]!.id;

    // Las ejecuciones se ponen al día: había una en el 5000, entre los dos pagos retenidos.
    store.commit(executions.id, { expectedCursor: endOfLedger(3_500), cursor: endOfLedger(7_000), lastLedger: 7_000, events: [stored(5_000, 1)] });
    const later = (await get(`?after=${position}`)).body;
    expect(later.throughLedger).toBe(7_000);
    expect(ids(later)).toEqual([eventId(4_000), eventId(5_000, 1), eventId(6_000)]);
  });

  it("el horizonte de un tipo no depende de la fuente de otro", async () => {
    const { store, get } = await setup();
    const payments = store.createSource(PAYMENTS, 1_000);
    store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(7_000), lastLedger: 7_000, events: [stored(2_000), stored(4_000)] });
    // La fuente de ejecuciones todavía no existe: sin filtro no hay horizonte...
    expect((await get()).body).toMatchObject({ events: [], throughLedger: null, complete: false });
    // ...pero los pagos, por su cuenta, están leídos hasta el 7000.
    const onlyPayments = (await get("?kind=payment")).body;
    expect(onlyPayments).toMatchObject({ throughLedger: 7_000, complete: true });
    expect(ids(onlyPayments)).toEqual([eventId(2_000), eventId(4_000)]);
    expect((await get("?kind=execution")).body).toMatchObject({ events: [], throughLedger: null, complete: false, sources: [] });
  });

  it("una fuente que todavía no leyó nada aparece sin `lastLedger` ni fecha, y sin horizonte", async () => {
    // El punto de partida configurado está por delante de la cadena: la fuente existe y espera.
    const { indexer, get } = await setup({ startLedger: 9_000, rpc: { oldest: 1_000, latest: 5_000 } });
    await indexer.tick();
    const { body } = await get();
    expect(body).toMatchObject({ events: [], throughLedger: null, complete: false, gapCount: 0 });
    expect(body.sources).toEqual([
      { kind: "payment", contractId: POOL, schemaVersion: 1, active: true, startLedger: 9_000, lastLedger: null, updatedAt: null },
      { kind: "execution", contractId: TREASURY, schemaVersion: 1, active: true, startLedger: 9_000, lastLedger: null, updatedAt: null },
    ]);
  });

  it("[TM-EVT-02] con un hueco responde `complete: false` y dice qué rango falta y por qué", async () => {
    const { indexer, get } = await setup({
      startLedger: 10_000,
      rpc: { oldest: 50_000, latest: 60_000, events: [paymentEvent({ ledger: 55_000 }), brokenPaymentEvent({ ledger: 56_000 })] },
    });
    await indexer.tick();

    const { body } = await get();
    expect(body.complete).toBe(false);
    expect(body.throughLedger).toBe(60_000);
    expect(body.gapCount).toBe(3);
    expect(body.gaps).toEqual([
      { kind: "payment", contractId: POOL, fromLedger: 10_000, toLedger: 50_119, reason: "retention", detectedAt: T0 / 1_000 },
      { kind: "execution", contractId: TREASURY, fromLedger: 10_000, toLedger: 50_119, reason: "retention", detectedAt: T0 / 1_000 },
      { kind: "payment", contractId: POOL, fromLedger: 56_000, toLedger: 56_000, reason: "undecodable", detectedAt: T0 / 1_000 },
    ]);
    // Lo que sí se leyó se sigue entregando.
    expect(ids(body)).toEqual([eventId(55_000)]);
    expect(body.sources.map((s) => s.startLedger)).toEqual([10_000, 10_000]);

    const onlyExecutions = (await get("?kind=execution")).body;
    expect(onlyExecutions).toMatchObject({ complete: false, gapCount: 1 });
    expect(onlyExecutions.gaps.map((g) => g.kind)).toEqual(["execution"]);
  });

  it("[TM-EVT-02] un hueco en un tipo no hace incompleto al otro", async () => {
    const { indexer, get } = await setup({ rpc: { latest: 5_000, events: [brokenPaymentEvent({ ledger: 2_000 }), executionEvent({ ledger: 3_000 })] } });
    await indexer.tick();
    expect((await get()).body).toMatchObject({ complete: false, gapCount: 1 });
    expect((await get("?kind=payment")).body).toMatchObject({ complete: false, gapCount: 1 });
    expect((await get("?kind=execution")).body).toMatchObject({ complete: true, gapCount: 0, gaps: [] });
  });

  it("[TM-EVT-02] con más de 100 huecos devuelve los 100 primeros y el total", async () => {
    const { store, get } = await setup();
    const payments = store.createSource(PAYMENTS, 1_000);
    const executions = store.createSource(EXECUTIONS, 1_000);
    const gaps = Array.from({ length: 130 }, (_, i) => ({ fromLedger: 2_000 + i, toLedger: 2_000 + i, reason: "undecodable" as const }));
    store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(5_000), lastLedger: 5_000, events: [], gaps });
    store.commit(executions.id, { expectedCursor: null, cursor: endOfLedger(5_000), lastLedger: 5_000, events: [] });

    const { body } = await get();
    expect(body).toMatchObject({ complete: false, gapCount: 130 });
    expect(body.gaps).toHaveLength(100);
    expect(body.gaps.map((g) => g.fromLedger)).toEqual(Array.from({ length: 100 }, (_, i) => 2_000 + i));
  });

  it("una fuente de un despliegue anterior sigue entregando lo que tiene, marcada como inactiva, y no frena el horizonte", async () => {
    const { store, indexer, get } = await setup({ rpc: { latest: 5_000, events: [paymentEvent({ ledger: 2_000 })] } });
    await indexer.tick();
    // Un Pool anterior (aquí, cualquier otro contrato), que se leyó hasta el ledger 900 y ya no se lee.
    const old = store.createSource({ ...PAYMENTS, contractId: TREASURY }, 100);
    store.commit(old.id, { expectedCursor: null, cursor: endOfLedger(900), lastLedger: 900, events: [stored(500, 4)] });

    const { body } = await get();
    expect(body.throughLedger).toBe(5_000);
    expect(body.complete).toBe(true);
    expect(body.events.map((e) => [e.id, e.contractId])).toEqual([
      [eventId(500, 4), TREASURY],
      [eventId(2_000), POOL],
    ]);
    expect(body.sources.map((s) => [s.kind, s.contractId, s.active, s.lastLedger])).toEqual([
      ["payment", POOL, true, 5_000],
      ["execution", TREASURY, true, 5_000],
      ["payment", TREASURY, false, 900],
    ]);
  });

  it.each([
    ["un tipo que no existe", "?kind=transfer"],
    ["un tipo vacío", "?kind="],
    ["un tipo repetido", "?kind=payment&kind=execution"],
    ["un territorio corto", "?territoryId=abc"],
    ["un territorio que no es hexadecimal", `?territoryId=${"zz".repeat(32)}`],
    ["un `after` que no es un id", "?after=2000"],
    ["un `after` con otra forma", "?after=0026433805719961599_4294967295"],
    ["un límite cero", "?limit=0"],
    ["un límite negativo", "?limit=-1"],
    ["un límite por encima del máximo", "?limit=201"],
    ["un límite con decimales", "?limit=1.5"],
    ["un límite que no es un número", "?limit=muchos"],
    ["un parámetro que no existe", "?desde=2000"],
    ["un parámetro de más junto a uno válido", "?kind=payment&order=desc"],
  ])("rechaza %s con un 400, sin tocar el índice", async (_name, query) => {
    const { get } = await setup();
    const { res } = await get(query);
    expect(res.statusCode).toBe(400);
    expect((res.json() as ErrorBody).error.code).toBe("VALIDATION_ERROR");
    expect((res.json() as ErrorBody).ok).toBe(false);
  });

  it("es público, de solo lectura y sin CORS", async () => {
    const { app, get } = await setup();
    const { res } = await get("", { origin: "https://ejemplo.test" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    const preflight = await app.inject({
      method: "OPTIONS",
      url: "/v1/events",
      headers: { origin: "https://ejemplo.test", "access-control-request-method": "GET" },
    });
    expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
    expect(preflight.statusCode).toBe(404);
    for (const method of ["POST", "PUT", "DELETE"] as const) {
      expect((await app.inject({ method, url: "/v1/events", payload: {} })).statusCode).toBe(404);
    }
  });

  it("lo acota el limitador por IP, como al resto de la API", async () => {
    const { get } = await setup({ env: { RATE_PER_IP_PER_MINUTE: "2" } });
    const client = fromIp("203.0.113.10");
    expect((await get("", client)).res.statusCode).toBe(200);
    expect((await get("", client)).res.statusCode).toBe(200);
    const limited = await get("", client);
    expect(limited.res.statusCode).toBe(429);
    expect((limited.res.json() as ErrorBody).error.code).toBe("RATE_LIMITED");
    // Otra IP no paga por esa.
    expect((await get("", fromIp("203.0.113.11"))).res.statusCode).toBe(200);
  });

  it("con el estado en memoria (sin archivo) también responde", async () => {
    const app = await makeApp();
    const res = await app.inject({ method: "GET", url: "/v1/events" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, events: [], throughLedger: null, complete: false });
  });
});

describe("el índice en /v1/health", () => {
  type Health = { events: { enabled: boolean; throughLedger: number | null; gaps: number } };
  const health = async (app: Awaited<ReturnType<typeof setup>>["app"]): Promise<Health["events"]> =>
    ((await app.inject({ method: "GET", url: "/v1/health" })).json() as Health).events;

  it("dice si está encendido, hasta qué ledger están leídas todas las fuentes y cuántos huecos hay", async () => {
    const { app, store, rpc, indexer } = await setup({ rpc: { latest: 5_000, events: [brokenPaymentEvent({ ledger: 2_000 })] }, env: { HEALTH_CACHE_MS: "0" } });
    expect(await health(app)).toEqual({ enabled: true, throughLedger: null, gaps: 0 });

    await indexer.tick();
    expect(await health(app)).toEqual({ enabled: true, throughLedger: 5_000, gaps: 1 });

    // Cierran ledgers y el índice los lee: el número sube. Si deja de subir, el índice no está leyendo.
    rpc.close(7);
    await indexer.tick();
    expect(await health(app)).toEqual({ enabled: true, throughLedger: 5_007, gaps: 1 });

    // Es el de la fuente que va más atrás.
    const payments = store.source(POOL, "payment")!;
    store.commit(payments.id, { expectedCursor: payments.cursor, cursor: endOfLedger(5_050), lastLedger: 5_050, events: [] });
    expect(await health(app)).toEqual({ enabled: true, throughLedger: 5_007, gaps: 1 });
  });

  it("con EVENT_INDEX_ENABLED=false lo dice, y /v1/events sigue respondiendo con lo que hubiera", async () => {
    const { app, indexer, get } = await setup({ rpc: { latest: 5_000, events: [paymentEvent({ ledger: 2_000 })] }, env: { EVENT_INDEX_ENABLED: "false" } });
    await indexer.tick();
    expect(await health(app)).toEqual({ enabled: false, throughLedger: 5_000, gaps: 0 });
    expect(ids((await get()).body)).toEqual([eventId(2_000)]);
  });
});
