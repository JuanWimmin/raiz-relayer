/**
 * El indexador de eventos (src/events/indexer.ts) contra un RPC de mentira que
 * se comporta como el de testnet en lo que el indexador usa (test/helpers/events.ts).
 *
 * Qué se comprueba:
 *  - TM-EVT-01  cada evento queda una sola vez: páginas, cortes a mitad de un
 *               ledger, la punta, dos procesos a la vez, un RPC que se contradice.
 *  - TM-EVT-02  lo que no se pudo leer queda anotado como hueco, con su rango.
 *  - TM-EVT-03  de un pago no se guarda quién pagó, ni en la base ni en el log.
 *  - TM-DUR-02  el cursor sobrevive a un reinicio.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { StrKey, type rpc as sdkRpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../../src/db/open.js";
import { EVENT_PAGE_LIMIT, EventIndexer, MAX_PAGES_PER_TICK, START_MARGIN_LEDGERS, type SourceReport, scheduleEventIndex } from "../../src/events/indexer.js";
import { eventSourcesFor } from "../../src/events/sources.js";
import { type EventSource, EventStore } from "../../src/events/store.js";
import { fakeClock, freshDatabase } from "../helpers/db.js";
import {
  FakeEventsRpc,
  type FakeRpcOptions,
  MERCHANT,
  POOL,
  SCAN_WINDOW,
  TREASURY,
  VISITOR,
  brokenPaymentEvent,
  endOfLedger,
  eventId,
  executionEvent,
  paymentEvent,
  realEvents,
  recordingLogger,
  visitorOf,
} from "../helpers/events.js";
import { advance, fakeTime } from "../helpers/relayer.js";
import { closing, tmpDir } from "../helpers/tmp.js";

type RawEvent = sdkRpc.Api.RawEventResponse;
type RawPage = sdkRpc.Api.RawGetEventsResponse;

const T0 = Date.UTC(2026, 11, 9, 15, 0, 0);
const SOURCES = eventSourcesFor({ pool: POOL, treasury: TREASURY });
const PAYMENT_TOPIC = xdr.ScVal.scvSymbol("payment").toXdr("base64");
const EXECUTION_TOPIC = xdr.ScVal.scvSymbol("execution").toXdr("base64");
const POOL_FILTERS = [{ type: "contract", contractIds: [POOL], topics: [[PAYMENT_TOPIC, "**"]] }];
const ALL = { throughLedger: 99_999_999, limit: 100_000 };

function setup(opts: { rpc?: FakeRpcOptions; startLedger?: number; dir?: string } = {}) {
  const db = freshDatabase(opts.dir);
  const clock = fakeClock(T0);
  const store = new EventStore(db, { now: clock.now });
  const rpc = new FakeEventsRpc(opts.rpc);
  const log = recordingLogger();
  const indexer = new EventIndexer({ rpc, store, sources: SOURCES, startLedger: opts.startLedger, logger: log.logger });
  return { db, clock, store, rpc, log, indexer };
}

const storedIds = (store: EventStore, kind?: string): string[] => store.list({ ...ALL, kind }).map((e) => e.id);
const chainIds = (rpc: FakeEventsRpc, contractId: string, fromLedger = 0): string[] =>
  rpc.chain
    .filter((e) => e.contractId === contractId && e.ledger >= fromLedger)
    .map((e) => e.id)
    .sort();
const report = (reports: SourceReport[], kind: string): SourceReport => reports.find((r) => r.kind === kind) as SourceReport;
const toPool = (request: sdkRpc.Api.GetEventsRequest): boolean => request.filters[0]?.contractIds?.[0] === POOL;
const failureCounts = (entries: { fields: Record<string, unknown> }[]): unknown[] =>
  entries.filter((e) => e.fields["failures"] !== undefined).map((e) => e.fields["failures"]);

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("ingesta: cada evento, una sola vez", () => {
  it("[TM-EVT-01] en una base vacía cada fuente empieza en lo más antiguo que conserva el RPC, con margen, y lee hasta la punta", async () => {
    const { store, rpc, indexer, log } = setup({
      rpc: {
        oldest: 1_000,
        latest: 25_000,
        events: [
          paymentEvent({ ledger: 1_050 }), // antes del punto de partida: el índice no lo promete
          paymentEvent({ ledger: 1_000 + START_MARGIN_LEDGERS }), // justo el primer ledger
          paymentEvent({ ledger: 12_000, tx: 3, index: 2 }),
          paymentEvent({ ledger: 25_000 }), // el último cerrado
          executionEvent({ ledger: 2_000 }),
          executionEvent({ ledger: 24_999 }),
        ],
      },
    });

    expect(await indexer.tick()).toEqual([
      { kind: "payment", outcome: "caught-up", pages: 3, inserted: 3, duplicates: 0, gaps: 0, lastLedger: 25_000 },
      { kind: "execution", outcome: "caught-up", pages: 3, inserted: 2, duplicates: 0, gaps: 0, lastLedger: 25_000 },
    ]);

    const common = { schemaVersion: 1, startLedger: 1_120, cursor: endOfLedger(25_000), lastLedger: 25_000, updatedAt: T0 };
    expect(store.sources()).toEqual([
      { id: 1, contractId: POOL, kind: "payment", ...common },
      { id: 2, contractId: TREASURY, kind: "execution", ...common },
    ]);
    expect(storedIds(store)).toEqual([eventId(1_120), eventId(2_000), eventId(12_000, 3, 2), eventId(24_999), eventId(25_000)]);
    expect(store.gapCount()).toBe(0);

    // Una pregunta a getHealth por fuente nueva, para saber desde dónde empezar. Ninguna más.
    expect(rpc.healthCalls).toBe(2);
    // La primera petición va por ledger; las siguientes, por cursor y sin ledger. Un filtro, un contrato.
    expect(rpc.requestsTo(POOL)).toStrictEqual([
      { filters: POOL_FILTERS, startLedger: 1_120, limit: EVENT_PAGE_LIMIT },
      { filters: POOL_FILTERS, cursor: endOfLedger(11_119), limit: EVENT_PAGE_LIMIT },
      { filters: POOL_FILTERS, cursor: endOfLedger(21_118), limit: EVENT_PAGE_LIMIT },
    ]);
    expect(rpc.requestsTo(TREASURY)[0]).toStrictEqual({
      filters: [{ type: "contract", contractIds: [TREASURY], topics: [[EXECUTION_TOPIC, "**"]] }],
      startLedger: 1_120,
      limit: EVENT_PAGE_LIMIT,
    });
    expect(log.of("info").filter((e) => e.message.includes("fuente nueva")).map((e) => e.fields)).toEqual([
      { kind: "payment", contractId: POOL, startLedger: 1_120 },
      { kind: "execution", contractId: TREASURY, startLedger: 1_120 },
    ]);
    expect(log.of("warn")).toEqual([]);
    expect(log.of("error")).toEqual([]);
  });

  it("[TM-EVT-01] lo que se guarda de un evento: su id, su ledger, su hora de cierre, su transacción y lo decodificado", async () => {
    const event = paymentEvent({ ledger: 2_000, tx: 7, index: 4 }, { amount: 12_345_678n, tip: 246_913n });
    const { store, indexer } = setup({ rpc: { latest: 5_000, events: [event] } });
    await indexer.tick();
    expect(store.list(ALL)).toEqual([
      {
        id: event.id,
        kind: "payment",
        schemaVersion: 1,
        contractId: POOL,
        ledger: 2_000,
        closedAt: Date.parse(event.ledgerClosedAt),
        txHash: event.txHash,
        eventIndex: 4,
        territoryId: "ce47120000000000000000000000000000000000000000000000000000000001",
        payload: { merchant: MERCHANT, amount: "12345678", tip: "246913" },
      },
    ]);
  });

  it("[TM-EVT-01] en la punta no escribe nada, y lo que cierra después entra una sola vez", async () => {
    const { db, store, rpc, indexer } = setup({ rpc: { latest: 5_000, events: [paymentEvent({ ledger: 3_000 })] } });
    await indexer.tick();
    const before = store.sources();

    // Nada nuevo en la cadena: el RPC repite el cursor.
    for (let i = 0; i < 3; i += 1) {
      expect(await indexer.tick()).toEqual([
        { kind: "payment", outcome: "caught-up", pages: 1, inserted: 0, duplicates: 0, gaps: 0, lastLedger: 5_000 },
        { kind: "execution", outcome: "caught-up", pages: 1, inserted: 0, duplicates: 0, gaps: 0, lastLedger: 5_000 },
      ]);
    }
    expect(store.sources()).toEqual(before);

    rpc.close(2);
    rpc.chain.push(paymentEvent({ ledger: 5_001 }), executionEvent({ ledger: 5_002 }));
    expect(await indexer.tick()).toEqual([
      { kind: "payment", outcome: "caught-up", pages: 1, inserted: 1, duplicates: 0, gaps: 0, lastLedger: 5_002 },
      { kind: "execution", outcome: "caught-up", pages: 1, inserted: 1, duplicates: 0, gaps: 0, lastLedger: 5_002 },
    ]);
    expect((await indexer.tick()).map((r) => r.inserted)).toEqual([0, 0]);
    expect(storedIds(store)).toEqual([eventId(3_000), eventId(5_001), eventId(5_002)]);
    expect(db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({ n: 3 });
  });

  it("[TM-EVT-01] una página que se llena a mitad de un ledger sigue donde quedó, sin repetir ni saltarse nada", async () => {
    // 450 pagos en el mismo ledger, de a tres por transacción: más de dos páginas.
    const burst = Array.from({ length: 450 }, (_, i) => paymentEvent({ ledger: 2_000, tx: Math.floor(i / 3), index: i % 3 }));
    const { store, rpc, indexer } = setup({
      rpc: { latest: 3_000, events: [paymentEvent({ ledger: 1_500 }), ...burst, paymentEvent({ ledger: 2_001 })] },
    });
    const seen: (EventSource | undefined)[] = [];
    rpc.onRequest = (request) => {
      if (toPool(request)) seen.push(store.source(POOL, "payment"));
    };

    const reports = await indexer.tick();
    expect(report(reports, "payment")).toEqual({ kind: "payment", outcome: "caught-up", pages: 3, inserted: 452, duplicates: 0, gaps: 0, lastLedger: 3_000 });
    // Con el cursor a mitad del ledger 2000, lo leído entero llega hasta el 1999.
    expect(seen.map((s) => [s?.cursor, s?.lastLedger])).toEqual([
      [null, null],
      [burst[198]!.id, 1_999],
      [burst[398]!.id, 1_999],
    ]);
    expect(storedIds(store, "payment")).toEqual(chainIds(rpc, POOL));
    expect(new Set(storedIds(store)).size).toBe(452);
  });

  it("[TM-EVT-01] una pasada tiene un tope de páginas por fuente; la siguiente continúa donde quedó", async () => {
    const latest = 1_000 + 30 * SCAN_WINDOW;
    const events = Array.from({ length: 30 }, (_, i) => paymentEvent({ ledger: 1_500 + i * SCAN_WINDOW }));
    const { store, rpc, indexer } = setup({ rpc: { oldest: 1_000, latest, events } });

    const first = await indexer.tick();
    expect(report(first, "payment")).toMatchObject({ outcome: "behind", pages: MAX_PAGES_PER_TICK, inserted: 20, duplicates: 0 });
    expect(report(first, "execution")).toMatchObject({ outcome: "behind", pages: MAX_PAGES_PER_TICK });
    expect(rpc.requestsTo(POOL)).toHaveLength(MAX_PAGES_PER_TICK);
    expect(report(first, "payment").lastLedger).toBeLessThan(latest);
    expect(store.source(POOL, "payment")?.lastLedger).toBe(report(first, "payment").lastLedger);

    const second = await indexer.tick();
    expect(report(second, "payment")).toMatchObject({ outcome: "caught-up", inserted: 10, duplicates: 0, lastLedger: latest });
    expect(storedIds(store, "payment")).toEqual(chainIds(rpc, POOL));
  });

  it("[TM-EVT-01] dos indexadores sobre la misma base: el que llega tarde no escribe, y nada queda dos veces", async () => {
    const dir = tmpDir();
    const events = [paymentEvent({ ledger: 2_000 }), paymentEvent({ ledger: 4_000 }), executionEvent({ ledger: 3_000 })];
    const a = setup({ dir, rpc: { latest: 5_000, events } });
    // El segundo proceso: otra conexión al mismo archivo y su propio cliente del RPC.
    const storeB = new EventStore(closing(openDatabase(join(dir, "relayer.db"))));
    const logB = recordingLogger();
    const b = new EventIndexer({ rpc: new FakeEventsRpc({ latest: 5_000, events }), store: storeB, sources: SOURCES, logger: logB.logger });

    // A pide su primera página de pagos y se queda esperando la respuesta.
    const asked = deferred();
    const held = deferred();
    a.rpc.onRequest = async () => {
      a.rpc.onRequest = undefined;
      asked.resolve();
      await held.promise;
    };
    const slow = a.indexer.tick();
    await asked.promise;

    // Mientras tanto, B lo lee todo.
    expect(await b.tick()).toMatchObject([
      { kind: "payment", outcome: "caught-up", inserted: 2 },
      { kind: "execution", outcome: "caught-up", inserted: 1 },
    ]);

    // La respuesta de A llega ahora: la pidió con un cursor que ya no es el de la fuente.
    held.resolve();
    const late = await slow;
    expect(report(late, "payment")).toMatchObject({ outcome: "failed", inserted: 0, duplicates: 0 });
    expect(report(late, "execution")).toMatchObject({ outcome: "caught-up", inserted: 0, duplicates: 0 });
    expect(storedIds(a.store)).toEqual([eventId(2_000), eventId(3_000), eventId(4_000)]);
    // No es algo que haya que revisar: basta con releer el cursor. Un aviso, ningún error.
    expect(a.log.of("warn").map((e) => e.fields["kind"])).toEqual(["payment"]);
    expect(a.log.of("error")).toEqual([]);

    // En la pasada siguiente A sigue desde el cursor que dejó B.
    expect(report(await a.indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 0, duplicates: 0, lastLedger: 5_000 });
    expect(a.db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({ n: 3 });
  });

  it("[TM-EVT-01] si el RPC devuelve un evento ya guardado con otro contenido, esa fuente se detiene y la otra sigue", async () => {
    const { store, rpc, indexer, log } = setup({ rpc: { latest: 5_000, events: [paymentEvent({ ledger: 2_000 }, { amount: 7_500_000n })] } });
    await indexer.tick();
    const stored = store.list(ALL);

    // El mismo id con otro monto, como si el RPC contara otra historia.
    const rewritten = paymentEvent({ ledger: 2_000 }, { amount: 9_999_999n });
    expect(rewritten.id).toBe(stored[0]!.id);
    rpc.tamper = (page, request) => (toPool(request) ? { ...page, events: [rewritten, ...page.events] } : page);
    rpc.close(10);
    rpc.chain.push(paymentEvent({ ledger: 5_005 }), executionEvent({ ledger: 5_006 }));

    const reports = await indexer.tick();
    expect(report(reports, "payment")).toMatchObject({ outcome: "failed", inserted: 0, duplicates: 0 });
    expect(report(reports, "execution")).toMatchObject({ outcome: "caught-up", inserted: 1, lastLedger: 5_010 });
    // De esa página no quedó nada, tampoco el evento nuevo que venía con ella, y el cursor no se movió.
    expect(store.list({ ...ALL, kind: "payment" })).toEqual(stored);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: endOfLedger(5_000), lastLedger: 5_000 });
    expect(log.of("error")).toHaveLength(1);
    expect(log.of("error")[0]).toMatchObject({ fields: { kind: "payment", code: "EVENT_CONFLICT", failures: 1 } });

    // Sigue igual mientras el RPC lo siga devolviendo. El error no se repite en cada pasada: 1, 2, 4...
    await indexer.tick();
    await indexer.tick();
    await indexer.tick();
    expect(failureCounts(log.of("error"))).toEqual([1, 2, 4]);
    expect(failureCounts(log.of("debug"))).toEqual([3]);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: endOfLedger(5_000), lastLedger: 5_000 });

    // Cuando deja de devolverlo, la fuente sigue sola.
    rpc.tamper = undefined;
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 1, lastLedger: 5_010 });
  });

  it("lo que el RPC devuelva de otro contrato, con otro tema o de otro tipo no entra en la fuente", async () => {
    const { store, rpc, indexer } = setup({ rpc: { latest: 5_000, events: [paymentEvent({ ledger: 2_000 })] } });
    const foreign: RawEvent[] = [
      executionEvent({ ledger: 2_100 }), // otro contrato
      { ...paymentEvent({ ledger: 2_200 }), topic: [xdr.ScVal.scvSymbol("tally").toXdr("base64")] }, // otro tema
      { ...paymentEvent({ ledger: 2_300 }), type: "system" }, // otro tipo
    ];
    const noTopics: RawEvent = paymentEvent({ ledger: 2_400 });
    delete noTopics.topic;
    rpc.tamper = (page, request) => (toPool(request) ? { ...page, events: [...foreign, noTopics, ...page.events] } : page);

    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 1, gaps: 0 });
    expect(storedIds(store, "payment")).toEqual([eventId(2_000)]);
    expect(store.gapCount()).toBe(0);
  });

  it("una respuesta sin lista de eventos es una página vacía", async () => {
    const { store, rpc, indexer } = setup({ rpc: { latest: 5_000 } });
    rpc.tamper = (page) => {
      const { events: _events, ...rest } = page;
      return rest as typeof page;
    };
    expect((await indexer.tick()).map((r) => [r.outcome, r.inserted])).toEqual([
      ["caught-up", 0],
      ["caught-up", 0],
    ]);
    expect(store.source(POOL, "payment")).toMatchObject({ lastLedger: 5_000 });
  });

  it("el hash de la transacción se guarda en minúsculas, lo escriba como lo escriba el RPC", async () => {
    const event = paymentEvent({ ledger: 2_000 });
    const { store, rpc, indexer } = setup({ rpc: { latest: 5_000, events: [{ ...event, txHash: event.txHash.toUpperCase() }] } });
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 1 });
    expect(store.list(ALL)[0]!.txHash).toBe(event.txHash);
    // Y si después llega en minúsculas, es el mismo evento.
    rpc.tamper = (page, request) => (toPool(request) ? { ...page, events: [event] } : page);
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 0, duplicates: 1 });
  });
});

describe("desde dónde empieza una fuente", () => {
  it("con un punto de partida configurado empieza ahí, incluido ese ledger, sin preguntar el rango", async () => {
    const { store, rpc, indexer } = setup({
      startLedger: 2_000,
      rpc: { oldest: 1_000, latest: 5_000, events: [paymentEvent({ ledger: 1_999 }), paymentEvent({ ledger: 2_000 }), paymentEvent({ ledger: 4_000 })] },
    });
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 2, gaps: 0 });
    expect(store.sources().map((s) => s.startLedger)).toEqual([2_000, 2_000]);
    expect(storedIds(store)).toEqual([eventId(2_000), eventId(4_000)]);
    expect(rpc.healthCalls).toBe(0);
    expect(rpc.requestsTo(POOL)[0]).toStrictEqual({ filters: POOL_FILTERS, startLedger: 2_000, limit: EVENT_PAGE_LIMIT });
  });

  it("si la cadena tiene menos ledgers que el margen, empieza en el último", async () => {
    const { store, indexer } = setup({ rpc: { oldest: 1_000, latest: 1_050 } });
    expect((await indexer.tick()).map((r) => r.outcome)).toEqual(["caught-up", "caught-up"]);
    expect(store.sources().map((s) => [s.startLedger, s.lastLedger])).toEqual([
      [1_050, 1_050],
      [1_050, 1_050],
    ]);
  });

  it("el punto de partida configurado no cambia una fuente que ya existe, y se avisa una vez", async () => {
    const dir = tmpDir();
    const first = setup({ dir, rpc: { latest: 5_000 } });
    await first.indexer.tick();
    expect(first.store.sources().map((s) => s.startLedger)).toEqual([1_120, 1_120]);

    // El mismo relayer arranca después con EVENT_INDEX_START_LEDGER=3000.
    const log = recordingLogger();
    const second = new EventIndexer({ rpc: first.rpc, store: first.store, sources: SOURCES, startLedger: 3_000, logger: log.logger });
    await second.tick();
    await second.tick();
    expect(first.store.sources().map((s) => s.startLedger)).toEqual([1_120, 1_120]);
    expect(log.of("warn").map((e) => e.fields)).toEqual([
      { kind: "payment", startLedger: 1_120, configured: 3_000 },
      { kind: "execution", startLedger: 1_120, configured: 3_000 },
    ]);
    expect(first.store.gapCount()).toBe(0);
  });

  it("un punto de partida que la cadena todavía no alcanzó: espera a que llegue, sin hueco", async () => {
    const { store, rpc, indexer, log } = setup({ startLedger: 9_000, rpc: { oldest: 1_000, latest: 5_000 } });
    expect(await indexer.tick()).toEqual([
      { kind: "payment", outcome: "waiting", pages: 0, inserted: 0, duplicates: 0, gaps: 0, lastLedger: null },
      { kind: "execution", outcome: "waiting", pages: 0, inserted: 0, duplicates: 0, gaps: 0, lastLedger: null },
    ]);
    expect(store.sources().map((s) => [s.startLedger, s.cursor, s.lastLedger])).toEqual([
      [9_000, null, null],
      [9_000, null, null],
    ]);
    expect(store.gapCount()).toBe(0);
    expect(log.of("warn")).toEqual([]);

    rpc.latest = 9_500;
    rpc.chain.push(paymentEvent({ ledger: 9_000 }));
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 1, lastLedger: 9_500 });
  });
});

describe("huecos: lo que no se pudo leer queda anotado", () => {
  it("[TM-EVT-02] un punto de partida anterior a lo que conserva el RPC: el tramo que falta queda anotado y se lee desde lo más antiguo", async () => {
    const { store, rpc, indexer, log } = setup({
      startLedger: 10_000,
      rpc: {
        oldest: 50_000,
        latest: 60_000,
        events: [
          paymentEvent({ ledger: 50_050 }), // dentro del margen: queda en el hueco
          paymentEvent({ ledger: 50_000 + START_MARGIN_LEDGERS }),
          paymentEvent({ ledger: 55_000 }),
          executionEvent({ ledger: 59_000 }),
        ],
      },
    });

    expect(await indexer.tick()).toEqual([
      { kind: "payment", outcome: "caught-up", pages: 1, inserted: 2, duplicates: 0, gaps: 1, lastLedger: 60_000 },
      { kind: "execution", outcome: "caught-up", pages: 1, inserted: 1, duplicates: 0, gaps: 1, lastLedger: 60_000 },
    ]);
    // El índice sigue diciendo desde dónde debería estar completo, y qué le falta.
    expect(store.sources().map((s) => [s.kind, s.startLedger, s.lastLedger])).toEqual([
      ["payment", 10_000, 60_000],
      ["execution", 10_000, 60_000],
    ]);
    expect(store.gaps()).toEqual([
      { kind: "payment", contractId: POOL, fromLedger: 10_000, toLedger: 50_119, detectedAt: T0, reason: "retention" },
      { kind: "execution", contractId: TREASURY, fromLedger: 10_000, toLedger: 50_119, detectedAt: T0, reason: "retention" },
    ]);
    expect(storedIds(store)).toEqual([eventId(50_120), eventId(55_000), eventId(59_000)]);

    // Pidió lo que tocaba, falló, miró el rango y pidió desde lo más antiguo con margen.
    expect(rpc.requestsTo(POOL)).toStrictEqual([
      { filters: POOL_FILTERS, startLedger: 10_000, limit: EVENT_PAGE_LIMIT },
      { filters: POOL_FILTERS, startLedger: 50_120, limit: EVENT_PAGE_LIMIT },
    ]);
    expect(rpc.healthCalls).toBe(2);
    expect(log.of("warn").map((e) => e.fields)).toEqual([
      { kind: "payment", fromLedger: 10_000, toLedger: 50_119, oldestLedger: 50_000 },
      { kind: "execution", fromLedger: 10_000, toLedger: 50_119, oldestLedger: 50_000 },
    ]);

    // El hueco se anota una vez: las pasadas siguientes no lo repiten.
    await indexer.tick();
    expect(store.gapCount()).toBe(2);
  });

  it("[TM-EVT-02] el relayer estuvo parado más que la retención: queda un hueco entre lo último que leyó y lo más antiguo que queda", async () => {
    const { store, rpc, indexer, clock } = setup({ rpc: { oldest: 1_000, latest: 5_000, events: [paymentEvent({ ledger: 3_000 })] } });
    await indexer.tick();

    // Vuelve mucho después: el RPC ya solo conserva del 200.000 en adelante.
    clock.advance(86_400_000);
    rpc.oldest = 200_000;
    rpc.latest = 230_000;
    rpc.chain.push(paymentEvent({ ledger: 100_000 }), paymentEvent({ ledger: 200_050 }), paymentEvent({ ledger: 215_000 }));
    const before = rpc.requestsTo(POOL).length;

    expect(report(await indexer.tick(), "payment")).toEqual({ kind: "payment", outcome: "caught-up", pages: 3, inserted: 1, duplicates: 0, gaps: 1, lastLedger: 230_000 });
    expect(rpc.requestsTo(POOL).slice(before, before + 2)).toStrictEqual([
      { filters: POOL_FILTERS, cursor: endOfLedger(5_000), limit: EVENT_PAGE_LIMIT },
      { filters: POOL_FILTERS, startLedger: 200_120, limit: EVENT_PAGE_LIMIT },
    ]);
    expect(store.gaps("payment")).toEqual([
      { kind: "payment", contractId: POOL, fromLedger: 5_001, toLedger: 200_119, detectedAt: T0 + 86_400_000, reason: "retention" },
    ]);
    // Lo que cayó en el hueco no está, y consta que puede faltar.
    expect(storedIds(store, "payment")).toEqual([eventId(3_000), eventId(215_000)]);
    await indexer.tick();
    expect(store.gapCount()).toBe(2);

    // Si vuelve a pasar, es otro hueco.
    rpc.oldest = 500_000;
    rpc.latest = 505_000;
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", gaps: 1, lastLedger: 505_000 });
    expect(store.gaps("payment").map((g) => [g.fromLedger, g.toLedger])).toEqual([
      [5_001, 200_119],
      [230_001, 500_119],
    ]);
  });

  it("[TM-EVT-02] un evento de la fuente que no se puede decodificar: su ledger queda como hueco, lo demás se guarda y el cursor avanza", async () => {
    const broken = brokenPaymentEvent({ ledger: 2_300 });
    const { store, indexer, log } = setup({
      rpc: { latest: 5_000, events: [paymentEvent({ ledger: 2_200 }), broken, paymentEvent({ ledger: 2_300, tx: 1 }), paymentEvent({ ledger: 2_400 })] },
    });

    expect(report(await indexer.tick(), "payment")).toEqual({ kind: "payment", outcome: "caught-up", pages: 1, inserted: 3, duplicates: 0, gaps: 1, lastLedger: 5_000 });
    expect(storedIds(store)).toEqual([eventId(2_200), eventId(2_300, 1), eventId(2_400)]);
    expect(store.gaps()).toEqual([{ kind: "payment", contractId: POOL, fromLedger: 2_300, toLedger: 2_300, detectedAt: T0, reason: "undecodable" }]);

    // El aviso dice qué evento y por qué. No lleva sus datos.
    const [warning] = log.of("warn");
    expect(warning!.fields).toEqual({ kind: "payment", eventId: broken.id, ledger: 2_300, reason: "la tupla trae 1 datos y se esperaban 4" });
    expect(JSON.stringify(log.entries)).not.toContain(broken.value);

    await indexer.tick();
    expect(store.gapCount()).toBe(1);
    expect(log.of("warn")).toHaveLength(1);
  });

  it("[TM-EVT-02] un evento con más temas de los esperados también llega, y queda anotado en vez de perderse", async () => {
    // El filtro pide `[símbolo, "**"]`: cualquier número de temas. Si el contrato emitiera otra forma, se ve.
    const extra = paymentEvent({ ledger: 2_300 });
    extra.topic = [...(extra.topic as string[]), xdr.ScVal.scvSymbol("v2").toXdr("base64")];
    const { store, indexer } = setup({ rpc: { latest: 5_000, events: [extra] } });
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 0, gaps: 1 });
    expect(store.gaps().map((g) => [g.fromLedger, g.reason])).toEqual([[2_300, "undecodable"]]);
  });

  it("[TM-EVT-02] con el cursor a mitad de un ledger que el RPC ya no conserva, el hueco empieza en ese ledger", async () => {
    const burst = Array.from({ length: 250 }, (_, i) => paymentEvent({ ledger: 2_000, tx: i }));
    const { store, rpc, indexer } = setup({ rpc: { latest: 3_000, events: burst } });
    rpc.onRequest = () => {
      if (rpc.requests.length === 2) indexer.stop();
    };
    await indexer.tick();
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: burst[199]!.id, lastLedger: 1_999 });

    // Otro relayer arranca cuando el RPC ya no conserva el ledger 2000.
    rpc.onRequest = undefined;
    rpc.oldest = 2_001;
    rpc.latest = 9_000;
    const later = new EventIndexer({ rpc, store, sources: SOURCES, logger: recordingLogger().logger });
    expect(report(await later.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 0, gaps: 1, lastLedger: 9_000 });
    // Del ledger 2000 se guardaron 200 eventos y faltan 50: el hueco lo dice.
    expect(store.gaps("payment").map((g) => [g.fromLedger, g.toLedger, g.reason])).toEqual([[2_000, 2_120, "retention"]]);
    expect(storedIds(store, "payment")).toHaveLength(200);
  });

  it("si el cursor quedó justo antes de lo más antiguo y no se perdió ningún ledger, no se anota hueco", async () => {
    const { store, rpc, indexer, log } = setup({ rpc: { oldest: 1_000, latest: 5_000 } });
    await indexer.tick();
    // El RPC conserva un solo ledger, el siguiente al último leído: el cursor ya no sirve, pero no falta nada.
    rpc.oldest = 5_001;
    rpc.latest = 5_001;
    rpc.chain.push(paymentEvent({ ledger: 5_001 }));
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 1, gaps: 0, lastLedger: 5_001 });
    expect(store.gapCount()).toBe(0);
    expect(log.of("warn")).toEqual([]);
  });

  it("[TM-EVT-02] el borde de la retención: un fallo con el cursor en el ledger más antiguo que queda no es un hueco; un ledger antes, sí", async () => {
    const { store, rpc, indexer } = setup({ rpc: { oldest: 1_000, latest: 5_000 } });
    await indexer.tick();
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: endOfLedger(5_000), lastLedger: 5_000 });

    // El ledger del cursor es justo el más antiguo que conserva el RPC: lo pedido sigue ahí, así que un fallo es solo un fallo.
    rpc.oldest = 5_000;
    rpc.latest = 9_000;
    rpc.fail(new Error("timeout of 15000ms exceeded"));
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "failed", inserted: 0, gaps: 0 });
    expect(store.gapCount()).toBe(0);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: endOfLedger(5_000), lastLedger: 5_000 });
    // Y al reintentar se sigue desde ese mismo cursor, sin perder nada.
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", gaps: 0, lastLedger: 9_000 });
    expect(store.gapCount()).toBe(0);

    // Un ledger más y el del cursor ya no está: ahora sí falta un tramo, el que va del siguiente al margen.
    rpc.oldest = 9_001;
    rpc.latest = 12_000;
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", gaps: 1, lastLedger: 12_000 });
    expect(store.gaps("payment").map((g) => [g.fromLedger, g.toLedger, g.reason])).toEqual([[9_001, 9_120, "retention"]]);
  });

  it("el RPC va por detrás de lo que ya se leyó: se espera, sin hueco y sin aviso", async () => {
    const { store, rpc, indexer, log } = setup({ rpc: { oldest: 1_000, latest: 5_000 } });
    await indexer.tick();

    // Detrás de un balanceador, el nodo que contesta ahora va diez ledgers por detrás.
    rpc.latest = 4_990;
    expect(await indexer.tick()).toEqual([
      { kind: "payment", outcome: "waiting", pages: 0, inserted: 0, duplicates: 0, gaps: 0, lastLedger: 5_000 },
      { kind: "execution", outcome: "waiting", pages: 0, inserted: 0, duplicates: 0, gaps: 0, lastLedger: 5_000 },
    ]);
    expect(store.gapCount()).toBe(0);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: endOfLedger(5_000), lastLedger: 5_000 });
    expect(log.of("warn")).toEqual([]);
    expect(log.of("error")).toEqual([]);

    rpc.latest = 5_010;
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", lastLedger: 5_010 });
  });
});

describe("cuando el RPC falla o contesta mal", () => {
  const network = (): Error => new Error("timeout of 15000ms exceeded");

  it("un fallo de red no escribe nada ni anota huecos; se reintenta, y el aviso no sale en cada pasada", async () => {
    const { store, rpc, indexer, log } = setup({ rpc: { latest: 5_000 } });
    await indexer.tick();
    rpc.close(5);
    rpc.chain.push(paymentEvent({ ledger: 5_003 }));

    for (let failures = 1; failures <= 5; failures += 1) {
      rpc.fail(network());
      const reports = await indexer.tick();
      expect(report(reports, "payment")).toEqual({ kind: "payment", outcome: "failed", pages: 0, inserted: 0, duplicates: 0, gaps: 0, lastLedger: null });
      // La otra fuente no se entera.
      expect(report(reports, "execution").outcome).toBe("caught-up");
    }
    expect(failureCounts(log.of("warn"))).toEqual([1, 2, 4]);
    expect(failureCounts(log.of("debug"))).toEqual([3, 5]);
    expect(log.of("error")).toEqual([]);
    expect(store.gapCount()).toBe(0);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: endOfLedger(5_000), lastLedger: 5_000 });

    // Cuando el RPC vuelve, entra lo que cerró mientras tanto. Y la cuenta de fallos empieza de cero.
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 1, lastLedger: 5_005 });
    rpc.fail(network());
    await indexer.tick();
    expect(failureCounts(log.of("warn"))).toEqual([1, 2, 4, 1]);
  });

  it("si tampoco contesta getHealth, la fuente falla en esa pasada y no se decide nada", async () => {
    const { store, rpc, indexer } = setup({ rpc: { latest: 5_000 } });
    await indexer.tick();
    // Falla getEvents y, al ir a mirar el rango, falla getHealth.
    rpc.fail(network(), network());
    expect((await indexer.tick()).map((r) => r.outcome)).toEqual(["failed", "caught-up"]);
    expect(store.gapCount()).toBe(0);

    // Una fuente nueva que no puede preguntar el rango no se crea con un punto de partida inventado.
    const fresh = setup();
    fresh.rpc.fail(network());
    expect((await fresh.indexer.tick()).map((r) => r.outcome)).toEqual(["failed", "caught-up"]);
    expect(fresh.store.sources().map((s) => s.kind)).toEqual(["execution"]);
    expect((await fresh.indexer.tick()).map((r) => r.outcome)).toEqual(["caught-up", "caught-up"]);
  });

  it.each<[string, { latestLedger?: number; oldestLedger?: number }]>([
    ["sin rango", {}],
    ["sin el más antiguo", { latestLedger: 5_000 }],
    ["sin el último", { oldestLedger: 1_000 }],
    ["con el rango al revés", { oldestLedger: 6_000, latestLedger: 5_000 }],
    ["con un cero", { oldestLedger: 0, latestLedger: 5_000 }],
    ["con decimales", { oldestLedger: 1_000.5, latestLedger: 5_000 }],
  ])("si getHealth responde %s, no se crea ninguna fuente con eso", async (_name, answer) => {
    const { store, rpc, indexer, log } = setup();
    rpc.healthAnswer = () => answer;
    expect((await indexer.tick()).map((r) => r.outcome)).toEqual(["failed", "failed"]);
    expect(store.sources()).toEqual([]);
    expect(rpc.requests).toEqual([]);
    expect(log.of("error")[0]).toMatchObject({ fields: { kind: "payment", code: "RANGE_UNKNOWN" } });
  });

  it("un fallo al leer por cursor, con el rango desconocido, tampoco se convierte en un hueco", async () => {
    const { store, rpc, indexer } = setup({ rpc: { latest: 5_000 } });
    await indexer.tick();
    rpc.oldest = 200_000;
    rpc.latest = 230_000;
    rpc.healthAnswer = () => ({});
    expect((await indexer.tick()).map((r) => r.outcome)).toEqual(["failed", "failed"]);
    expect(store.gapCount()).toBe(0);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: endOfLedger(5_000), lastLedger: 5_000 });
  });

  it.each<[string, unknown]>([
    ["con otra forma", "ledger:5000"],
    ["vacío", ""],
    ["ausente", undefined],
    ["numérico", 21_474_836_480],
  ])("un cursor %s detiene la fuente: de esa página no se guarda nada", async (_name, cursor) => {
    const { store, rpc, indexer, log } = setup({ rpc: { latest: 5_000, events: [paymentEvent({ ledger: 2_000 })] } });
    rpc.tamper = (page) => ({ ...page, cursor: cursor as string });
    expect((await indexer.tick()).map((r) => r.outcome)).toEqual(["failed", "failed"]);
    expect(store.list(ALL)).toEqual([]);
    expect(store.sources().map((s) => [s.cursor, s.lastLedger])).toEqual([
      [null, null],
      [null, null],
    ]);
    expect(log.of("error")[0]).toMatchObject({ fields: { kind: "payment", code: "CURSOR_FORMAT" } });
  });

  it("un cursor guardado que no tiene la forma esperada no se le manda al RPC", async () => {
    const { db, store, rpc, indexer, log } = setup({ rpc: { latest: 5_000 } });
    await indexer.tick();
    const before = rpc.requestsTo(POOL).length;
    db.prepare("UPDATE event_sources SET cursor = 'a mano' WHERE kind = 'payment'").run();
    expect((await indexer.tick()).map((r) => r.outcome)).toEqual(["failed", "caught-up"]);
    expect(rpc.requestsTo(POOL)).toHaveLength(before);
    expect(log.of("error")[0]).toMatchObject({ fields: { kind: "payment", code: "CURSOR_FORMAT" } });
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: "a mano", lastLedger: 5_000 });
  });

  it("un cursor que retrocede detiene la fuente", async () => {
    const { store, rpc, indexer, log } = setup({ rpc: { latest: 5_000 } });
    await indexer.tick();
    rpc.close(10);
    rpc.chain.push(paymentEvent({ ledger: 5_005 }));
    rpc.tamper = (page) => ({ ...page, cursor: endOfLedger(4_000) });
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "failed", inserted: 0 });
    expect(log.of("error")[0]).toMatchObject({ fields: { code: "CURSOR_REGRESSED" } });
    expect(store.list(ALL)).toEqual([]);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: endOfLedger(5_000), lastLedger: 5_000 });
  });

  it("una fuente guardada con otra versión del formato se detiene sin pedir nada: no se le aplica el decodificador de otra versión", async () => {
    const { store, rpc, indexer, log } = setup({ rpc: { latest: 5_000, events: [paymentEvent({ ledger: 2_000 }), executionEvent({ ledger: 2_100 })] } });
    // La de pagos de este Pool ya estaba en la base, con la versión 2 de su formato (como si el despliegue fuera otro).
    store.createSource({ ...SOURCES[0]!, schemaVersion: 2, topic: "payment_v2" }, 1_000);

    const reports = await indexer.tick();
    expect(report(reports, "payment")).toMatchObject({ outcome: "failed", inserted: 0, pages: 0 });
    expect(report(reports, "execution")).toMatchObject({ outcome: "caught-up", inserted: 1 });
    expect(rpc.requestsTo(POOL)).toEqual([]);
    expect(storedIds(store, "payment")).toEqual([]);
    expect(store.source(POOL, "payment")).toMatchObject({ schemaVersion: 2, cursor: null, lastLedger: null });
    expect(log.of("error")).toHaveLength(1);
    expect(log.of("error")[0]).toMatchObject({ fields: { kind: "payment", code: "SOURCE_MISMATCH", failures: 1 } });
    expect(log.of("error")[0]?.message).toBe("índice de eventos: la fuente no avanza hasta que alguien lo revise");
  });

  it.each<[string, (page: RawPage) => RawPage, string]>([
    ["sin decir cuál es su último ledger", (page) => ({ ...page, latestLedger: undefined }) as unknown as RawPage, "RANGE_UNKNOWN"],
    ["con el cursor por delante del último ledger que dice tener", (page) => ({ ...page, cursor: endOfLedger(page.latestLedger + 1) }), "CURSOR_AHEAD"],
  ])("una respuesta de getEvents %s detiene la fuente: de esa página no se guarda nada", async (_name, tamper, code) => {
    const { store, rpc, indexer, log } = setup({ rpc: { latest: 5_000, events: [paymentEvent({ ledger: 2_000 })] } });
    rpc.tamper = (page, request) => (toPool(request) ? tamper(page) : page);
    const reports = await indexer.tick();
    expect(report(reports, "payment")).toMatchObject({ outcome: "failed", inserted: 0 });
    expect(report(reports, "execution").outcome).toBe("caught-up");
    expect(store.list(ALL)).toEqual([]);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: null, lastLedger: null });
    expect(log.of("error")[0]).toMatchObject({ fields: { kind: "payment", code } });

    // Control: con la respuesta tal como la da el RPC, la misma página entra.
    rpc.tamper = undefined;
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 1 });
  });

  const good = paymentEvent({ ledger: 2_000 });
  it.each<[string, Record<string, unknown>]>([
    ["sin el hash de su transacción", { txHash: "" }],
    ["con un hash que no es hexadecimal de 64", { txHash: "XYZ" }],
    ["con un hash que no es texto", { txHash: 7 }],
    ["sin hora de cierre", { ledgerClosedAt: "" }],
    ["con una hora que no es una fecha", { ledgerClosedAt: "ayer" }],
    ["con una hora sin zona", { ledgerClosedAt: "2026-12-09T15:00:00" }],
    ["con una hora que no existe", { ledgerClosedAt: "2026-13-45T99:00:00Z" }],
    ["con el id de otro ledger", { id: eventId(2_001) }],
    ["con un id con otra forma", { id: "2000-0" }],
    ["sin id", { id: undefined }],
    ["con el ledger como texto", { ledger: "2000" }],
    ["con el ledger cero", { ledger: 0 }],
  ])("un evento %s detiene la fuente: de esa página no se guarda nada", async (_name, change) => {
    const { store, rpc, indexer, log } = setup({ rpc: { latest: 5_000, events: [paymentEvent({ ledger: 1_900 }), good] } });
    rpc.tamper = (page, request) =>
      toPool(request) ? { ...page, events: page.events.map((event) => (event.id === good.id ? ({ ...event, ...change } as RawEvent) : event)) } : page;

    const reports = await indexer.tick();
    expect(report(reports, "payment")).toMatchObject({ outcome: "failed", inserted: 0 });
    expect(report(reports, "execution").outcome).toBe("caught-up");
    // Ni siquiera el evento válido que venía antes en la misma página.
    expect(store.list(ALL)).toEqual([]);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: null, lastLedger: null });
    expect(log.of("error")[0]).toMatchObject({ fields: { kind: "payment", code: "EVENT_MALFORMED" } });
  });
});

describe("parar y no solaparse", () => {
  it("stop() a mitad de una llamada: lo que vuelve después no se guarda", async () => {
    const latest = 1_000 + 5 * SCAN_WINDOW;
    const events = Array.from({ length: 5 }, (_, i) => paymentEvent({ ledger: 1_500 + i * SCAN_WINDOW }));
    const { store, rpc, indexer } = setup({ rpc: { latest, events } });
    // Se para justo cuando la tercera petición ya salió.
    rpc.onRequest = () => {
      if (rpc.requests.length === 3) indexer.stop();
    };

    const reports = await indexer.tick();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ kind: "payment", outcome: "stopped", pages: 2, inserted: 2 });
    // Quedaron las dos primeras páginas; la tercera llegó y no se escribió.
    const source = store.source(POOL, "payment");
    expect(source?.lastLedger).toBe(reports[0]!.lastLedger);
    expect(storedIds(store)).toEqual([eventId(1_500), eventId(11_500)]);
    expect(store.source(TREASURY, "execution")).toBeUndefined();

    // Después de parar no pide ni escribe nada más.
    expect(await indexer.tick()).toEqual([]);
    expect(rpc.requests).toHaveLength(3);
    expect(store.source(POOL, "payment")).toEqual(source);
  });

  it("stop() entre dos páginas: la siguiente no se pide", async () => {
    const latest = 1_000 + 5 * SCAN_WINDOW;
    const { store, rpc, indexer } = setup({ rpc: { latest, events: [paymentEvent({ ledger: 1_500 })] } });
    // Se para justo después de confirmar la primera página.
    const commit = store.commit.bind(store);
    store.commit = (sourceId, page) => {
      const result = commit(sourceId, page);
      indexer.stop();
      return result;
    };
    expect(await indexer.tick()).toMatchObject([{ kind: "payment", outcome: "stopped", pages: 1, inserted: 1 }]);
    expect(rpc.requests).toHaveLength(1);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: endOfLedger(11_119), lastLedger: 11_119 });
  });

  it("stop() mientras se pregunta el rango: la fuente no llega a crearse", async () => {
    const { store, rpc, indexer } = setup();
    rpc.onHealth = () => indexer.stop();
    expect(await indexer.tick()).toMatchObject([{ kind: "payment", outcome: "stopped", pages: 0 }]);
    expect(store.sources()).toEqual([]);
    expect(rpc.requests).toEqual([]);
  });

  it("tick() mientras otra pasada sigue en curso devuelve la misma: no corren dos a la vez", async () => {
    const { rpc, indexer } = setup({ rpc: { latest: 5_000 } });
    const asked = deferred();
    const held = deferred();
    rpc.onRequest = async () => {
      rpc.onRequest = undefined;
      asked.resolve();
      await held.promise;
    };
    const first = indexer.tick();
    await asked.promise;
    const second = indexer.tick();
    expect(second).toBe(first);
    held.resolve();
    expect(await second).toHaveLength(2);
    // Una petición por fuente: la segunda llamada no lanzó otra pasada.
    expect(rpc.requests).toHaveLength(2);
    // Terminada esa, la siguiente sí es una pasada nueva.
    expect(indexer.tick()).not.toBe(first);
  });

  it("un logger que lanza no deja la pasada como una promesa rechazada", async () => {
    const { rpc, store } = setup({ rpc: { latest: 5_000 } });
    const errors: unknown[] = [];
    const indexer = new EventIndexer({
      rpc,
      store,
      sources: SOURCES,
      startLedger: 2_000,
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => {
          throw new Error("el destino del log está roto");
        },
        error: (fields: unknown) => {
          errors.push(fields);
        },
      } as never,
    });
    rpc.fail(new Error("timeout"));
    await expect(indexer.tick()).resolves.toEqual([]);
    expect(errors).toHaveLength(1);
    expect(await indexer.tick()).toMatchObject([{ outcome: "caught-up" }, { outcome: "caught-up" }]);
  });

  it("scheduleEventIndex: una pasada al arrancar y otra cada intervalo, contado desde que termina la anterior", async () => {
    fakeTime();
    const { rpc, indexer } = setup({ rpc: { latest: 5_000 } });
    const loop = scheduleEventIndex(indexer, 10_000);
    await advance(1_000);
    // La primera pasada: una petición por fuente.
    expect(rpc.requests).toHaveLength(2);
    await advance(8_000);
    expect(rpc.requests).toHaveLength(2);
    await advance(2_000);
    expect(rpc.requests).toHaveLength(4);

    // Una pasada que tarda 25 s: mientras tanto no arranca otra.
    rpc.onRequest = async () => {
      rpc.onRequest = undefined;
      await new Promise((resolve) => setTimeout(resolve, 25_000));
    };
    await advance(10_000);
    expect(rpc.requests).toHaveLength(5);
    await advance(20_000);
    expect(rpc.requests).toHaveLength(5);
    // Termina a los 25 s (pide la otra fuente) y la siguiente sale 10 s después.
    await advance(6_000);
    expect(rpc.requests).toHaveLength(6);
    await advance(10_000);
    expect(rpc.requests).toHaveLength(8);

    loop.stop();
    await advance(60_000);
    expect(rpc.requests).toHaveLength(8);
  });

  it("scheduleEventIndex: stop() con una pasada en curso la deja sin escribir y no programa otra", async () => {
    fakeTime();
    const { store, rpc, indexer } = setup({ rpc: { latest: 5_000, events: [paymentEvent({ ledger: 2_000 })] } });
    rpc.onRequest = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    };
    const loop = scheduleEventIndex(indexer, 10_000);
    await advance(1_000);
    expect(rpc.requests).toHaveLength(1);
    loop.stop();
    await advance(120_000);
    expect(rpc.requests).toHaveLength(1);
    expect(store.list(ALL)).toEqual([]);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: null, lastLedger: null });
  });
});

describe("reinicio", () => {
  it("[TM-DUR-02] tras reiniciar sigue desde el cursor guardado: ni repite ni se salta nada", async () => {
    const dir = tmpDir();
    const latest = 1_000 + 30 * SCAN_WINDOW;
    const events = [
      ...Array.from({ length: 30 }, (_, i) => paymentEvent({ ledger: 1_500 + i * SCAN_WINDOW })),
      ...Array.from({ length: 30 }, (_, i) => executionEvent({ ledger: 2_500 + i * SCAN_WINDOW })),
    ];

    // Primer relayer: una pasada, que no alcanza la punta. Se apaga.
    const first = setup({ dir, rpc: { latest, events } });
    expect((await first.indexer.tick()).map((r) => r.outcome)).toEqual(["behind", "behind"]);
    const saved = first.store.sources();
    expect(saved.every((s) => s.cursor !== null && (s.lastLedger as number) < latest)).toBe(true);
    first.indexer.stop();
    first.db.close();

    // Segundo relayer sobre el mismo archivo, con un cliente nuevo del RPC.
    const store = new EventStore(closing(openDatabase(join(dir, "relayer.db"))));
    const rpc = new FakeEventsRpc({ latest, events });
    const indexer = new EventIndexer({ rpc, store, sources: SOURCES, logger: recordingLogger().logger });
    expect(store.sources()).toEqual(saved);

    const reports = await indexer.tick();
    expect(reports).toMatchObject([
      { kind: "payment", outcome: "caught-up", inserted: 10, duplicates: 0, gaps: 0, lastLedger: latest },
      { kind: "execution", outcome: "caught-up", inserted: 10, duplicates: 0, gaps: 0, lastLedger: latest },
    ]);
    // Siguió por cursor: no volvió a preguntar desde dónde empezar ni pidió por ledger.
    expect(rpc.healthCalls).toBe(0);
    expect(rpc.requestsTo(POOL)[0]).toStrictEqual({ filters: POOL_FILTERS, cursor: saved[0]!.cursor as string, limit: EVENT_PAGE_LIMIT });
    expect(rpc.requests.every((request) => request.startLedger === undefined)).toBe(true);
    expect(storedIds(store, "payment")).toEqual(chainIds(rpc, POOL));
    expect(storedIds(store, "execution")).toEqual(chainIds(rpc, TREASURY));
    expect(store.sources().map((s) => s.startLedger)).toEqual([1_120, 1_120]);
  });

  it("[TM-DUR-02] también si se apagó con el cursor a mitad de un ledger", async () => {
    const dir = tmpDir();
    const burst = Array.from({ length: 450 }, (_, i) => paymentEvent({ ledger: 2_000, tx: i }));
    const first = setup({ dir, rpc: { latest: 3_000, events: burst } });
    first.rpc.onRequest = () => {
      if (first.rpc.requests.length === 2) first.indexer.stop();
    };
    expect(await first.indexer.tick()).toMatchObject([{ kind: "payment", outcome: "stopped", pages: 1, inserted: 200 }]);
    expect(first.store.source(POOL, "payment")).toMatchObject({ cursor: burst[199]!.id, lastLedger: 1_999 });
    first.db.close();

    const store = new EventStore(closing(openDatabase(join(dir, "relayer.db"))));
    const rpc = new FakeEventsRpc({ latest: 3_000, events: burst });
    const indexer = new EventIndexer({ rpc, store, sources: SOURCES, logger: recordingLogger().logger });
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 250, duplicates: 0, lastLedger: 3_000 });
    expect(storedIds(store, "payment")).toEqual(chainIds(rpc, POOL));
  });
});

describe("lo que no se guarda", () => {
  /** Todo lo que SQLite dejó en la carpeta: la base, el WAL y lo que haya. */
  const everyByte = (dir: string): Buffer => Buffer.concat(readdirSync(dir).map((name) => readFileSync(join(dir, name))));

  it("[TM-EVT-03] de un pago real de testnet queda el comercio, el monto y la propina; quien pagó no queda ni en la base ni en el log", async () => {
    const vector = realEvents().find((v) => v.kind === "payment")!;
    // Quién pagó se saca del XDR del evento: no está escrito en claro en el repo.
    const visitor = visitorOf(vector);
    const visitorKey = Buffer.from(StrKey.decodeEd25519PublicKey(visitor));
    const merchantKey = Buffer.from(StrKey.decodeEd25519PublicKey(vector.expected.payload["merchant"]!));

    const real: RawEvent = {
      type: "contract",
      ledger: vector.ledger,
      ledgerClosedAt: new Date(vector.closedAt * 1_000).toISOString().replace(".000Z", "Z"),
      contractId: vector.contractId,
      id: eventId(vector.ledger, 1, vector.eventIndex),
      operationIndex: 0,
      transactionIndex: 1,
      txHash: vector.txHash,
      topic: vector.topic,
      value: vector.value,
    };
    // Y uno inventado, con la cuenta de prueba como visitante.
    const invented = paymentEvent({ ledger: vector.ledger + 10 });
    const dir = tmpDir();
    const { db, store, indexer, log } = setup({ dir, rpc: { oldest: vector.ledger - 500, latest: vector.ledger + 500, events: [real, invented] } });

    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 2, gaps: 0 });
    expect(store.list(ALL)[0]).toMatchObject({
      id: real.id,
      ledger: vector.ledger,
      closedAt: vector.closedAt * 1_000,
      txHash: vector.txHash,
      territoryId: vector.expected.territoryId,
      payload: vector.expected.payload,
    });

    db.close();
    const bytes = everyByte(dir);
    // Control: lo que sí se guarda está, así que la búsqueda sirve.
    expect(bytes.includes(Buffer.from(vector.expected.payload["merchant"]!, "ascii"))).toBe(true);
    expect(bytes.includes(Buffer.from(vector.txHash, "ascii"))).toBe(true);
    for (const [address, key] of [
      [visitor, visitorKey],
      [VISITOR, Buffer.from(StrKey.decodeEd25519PublicKey(VISITOR))],
    ] as const) {
      expect(bytes.includes(Buffer.from(address, "ascii")), "la dirección en texto").toBe(false);
      expect(bytes.includes(key), "la clave en bytes").toBe(false);
      expect(bytes.includes(Buffer.from(key.toString("hex"), "ascii")), "la clave en hexadecimal").toBe(false);
      expect(bytes.includes(Buffer.from(key.toString("base64"), "ascii")), "la clave en base64").toBe(false);
      expect(JSON.stringify(log.entries)).not.toContain(address);
    }
    // El XDR del evento tampoco está: ahí va la dirección.
    expect(bytes.includes(Buffer.from(vector.value, "ascii"))).toBe(false);
    expect(bytes.includes(Buffer.from(vector.value, "base64"))).toBe(false);
    // La clave del comercio no se guarda en bytes, solo su dirección: sirve de control de que no hay XDR crudo.
    expect(bytes.includes(merchantKey)).toBe(false);
  });
});
