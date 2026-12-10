/**
 * Almacén del índice de eventos (src/events/store.ts): fuentes, páginas
 * confirmadas de una vez, huecos y la lista que sirve la API.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Db, openDatabase } from "../../src/db/open.js";
import { transaction } from "../../src/db/tx.js";
import { eventSourcesFor } from "../../src/events/sources.js";
import {
  EVENT_GAPS_MAX,
  EventIndexError,
  type EventIndexErrorCode,
  type EventSource,
  EventStore,
  type NewEvent,
  readThrough,
} from "../../src/events/store.js";
import { fakeClock, freshDatabase } from "../helpers/db.js";
import { MERCHANT, POOL, TERRITORY_A, TERRITORY_B, TREASURY, closedAt, endOfLedger, eventId, txHashOf } from "../helpers/events.js";
import { closing, tmpDir } from "../helpers/tmp.js";

const T0 = Date.UTC(2026, 11, 9, 15, 0, 0);
const [PAYMENTS, EXECUTIONS] = eventSourcesFor({ pool: POOL, treasury: TREASURY }) as [
  ReturnType<typeof eventSourcesFor>[number],
  ReturnType<typeof eventSourcesFor>[number],
];
const ALL = { throughLedger: 9_999_999, limit: 1_000 };

function payment(ledger: number, tx = 0, index = 0, over: Partial<NewEvent> = {}): NewEvent {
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

function execution(ledger: number, tx = 0, index = 0, over: Partial<NewEvent> = {}): NewEvent {
  return payment(ledger, tx, index, { payload: { proposalId: "8", amount: "500000", recipient: MERCHANT }, ...over });
}

function setup(): { db: Db; store: EventStore; clock: ReturnType<typeof fakeClock>; payments: EventSource; executions: EventSource } {
  const db = freshDatabase();
  const clock = fakeClock(T0);
  const store = new EventStore(db, { now: clock.now });
  return { db, store, clock, payments: store.createSource(PAYMENTS, 1_000), executions: store.createSource(EXECUTIONS, 1_000) };
}

function failsWith(fn: () => unknown, code: EventIndexErrorCode): EventIndexError {
  let thrown: unknown;
  try {
    fn();
  } catch (e) {
    thrown = e;
  }
  expect(thrown, `se esperaba un EventIndexError ${code}`).toBeInstanceOf(EventIndexError);
  expect((thrown as EventIndexError).code).toBe(code);
  return thrown as EventIndexError;
}

const count = (db: Db, table: "events" | "event_gaps"): number =>
  (table === "events" ? db.prepare<{ n: number }>("SELECT count(*) AS n FROM events") : db.prepare<{ n: number }>("SELECT count(*) AS n FROM event_gaps")).get()!.n;

describe("las fuentes", () => {
  it("una fuente se crea una vez, con su punto de partida, y crearla de nuevo no lo cambia", () => {
    const db = freshDatabase();
    const store = new EventStore(db);
    expect(store.source(POOL, "payment")).toBeUndefined();
    expect(store.sources()).toEqual([]);

    const created = store.createSource(PAYMENTS, 1_000);
    expect(created).toEqual({ id: 1, contractId: POOL, kind: "payment", schemaVersion: 1, startLedger: 1_000, cursor: null, lastLedger: null, updatedAt: null });
    // El punto de partida se decide una sola vez.
    expect(store.createSource(PAYMENTS, 5_000)).toEqual(created);
    expect(store.source(POOL, "payment")).toEqual(created);

    const other = store.createSource(EXECUTIONS, 2_000);
    expect(other).toMatchObject({ id: 2, contractId: TREASURY, kind: "execution", startLedger: 2_000 });
    expect(store.sources()).toEqual([created, other]);
    expect(store.sources("execution")).toEqual([other]);
    expect(store.sources("otro")).toEqual([]);
    // El mismo tipo de evento de otro contrato es otra fuente.
    expect(store.createSource({ ...PAYMENTS, contractId: TREASURY }, 3_000).id).toBe(3);
    expect(store.source(TREASURY, "payment")).toMatchObject({ id: 3, startLedger: 3_000 });
  });
});

describe("crear una fuente dentro de una transacción", () => {
  it("si la transacción de quien llama se deshace, la fuente no queda", () => {
    const db = freshDatabase();
    const store = new EventStore(db);
    expect(() =>
      transaction(db, () => {
        expect(store.createSource(PAYMENTS, 1_000)).toMatchObject({ id: 1, startLedger: 1_000 });
        throw new Error("algo más falló");
      }),
    ).toThrow("algo más falló");
    expect(store.sources()).toEqual([]);
  });
});

describe("confirmar una página", () => {
  it("[TM-EVT-01] los eventos y el cursor nuevo quedan juntos", () => {
    const { store, payments, clock } = setup();
    const first = payment(1_200, 3, 1);
    const second = payment(1_480);
    clock.advance(5_000);
    expect(store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(1_500), lastLedger: 1_500, events: [first, second] })).toEqual({
      inserted: 2,
      duplicates: 0,
      gaps: 0,
    });

    expect(store.source(POOL, "payment")).toEqual({ ...payments, cursor: endOfLedger(1_500), lastLedger: 1_500, updatedAt: T0 + 5_000 });
    expect(store.list(ALL)).toEqual([
      { ...first, kind: "payment", schemaVersion: 1, contractId: POOL, eventIndex: 1 },
      { ...second, kind: "payment", schemaVersion: 1, contractId: POOL, eventIndex: 0 },
    ]);
  });

  it("[TM-EVT-01] una página vacía también mueve el cursor", () => {
    const { store, payments } = setup();
    expect(store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(10_999), lastLedger: 10_999, events: [] })).toEqual({ inserted: 0, duplicates: 0, gaps: 0 });
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: endOfLedger(10_999), lastLedger: 10_999 });
    // En la punta el RPC repite el cursor: confirmar lo mismo otra vez no es un error.
    store.commit(payments.id, { expectedCursor: endOfLedger(10_999), cursor: endOfLedger(10_999), lastLedger: 10_999, events: [] });
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: endOfLedger(10_999), lastLedger: 10_999 });
  });

  it("[TM-EVT-01] un evento que llega repetido, idéntico, no se duplica", () => {
    const { db, store, payments } = setup();
    const first = payment(1_200);
    const second = payment(1_300);
    store.commit(payments.id, { expectedCursor: null, cursor: second.id, lastLedger: 1_299, events: [first, second] });

    const third = payment(1_300, 1);
    expect(store.commit(payments.id, { expectedCursor: second.id, cursor: endOfLedger(1_400), lastLedger: 1_400, events: [second, third] })).toEqual({
      inserted: 1,
      duplicates: 1,
      gaps: 0,
    });
    expect(count(db, "events")).toBe(3);
    expect(store.list(ALL).map((e) => e.id)).toEqual([first.id, second.id, third.id]);
  });

  it("[TM-EVT-01] una página pedida con un cursor que ya no es el de la fuente no escribe nada", () => {
    const { db, store, payments } = setup();
    store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(1_500), lastLedger: 1_500, events: [payment(1_200)] });

    // Otro proceso pidió la misma primera página y llega después.
    const late = { cursor: endOfLedger(1_600), lastLedger: 1_600, events: [payment(1_200), payment(1_550)], gaps: [{ fromLedger: 1, toLedger: 2, reason: "retention" as const }] };
    const error = failsWith(() => store.commit(payments.id, { expectedCursor: null, ...late }), "CURSOR_MOVED");
    expect(error.message).toContain("payment");
    failsWith(() => store.commit(payments.id, { expectedCursor: endOfLedger(1_499), ...late }), "CURSOR_MOVED");

    expect(count(db, "events")).toBe(1);
    expect(count(db, "event_gaps")).toBe(0);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: endOfLedger(1_500), lastLedger: 1_500 });
    // Con el cursor correcto sí entra.
    expect(store.commit(payments.id, { expectedCursor: endOfLedger(1_500), ...late })).toEqual({ inserted: 1, duplicates: 1, gaps: 1 });
  });

  const original = payment(1_200, 0, 0);
  it.each<[string, Partial<NewEvent>]>([
    ["otro monto", { payload: { ...original.payload, amount: "7500001" } }],
    ["un campo de más", { payload: { ...original.payload, extra: "1" } }],
    ["otro territorio", { territoryId: TERRITORY_B }],
    ["sin territorio", { territoryId: null }],
    ["otro ledger", { ledger: 1_201 }],
    ["otra hora de cierre", { closedAt: original.closedAt + 1 }],
    ["otra transacción", { txHash: txHashOf(1_200, 9) }],
  ])("[TM-EVT-01] el mismo id con %s no se acepta, y de esa página no queda nada", (_name, change) => {
    const { db, store, payments } = setup();
    store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(1_500), lastLedger: 1_500, events: [original] });

    const page = {
      expectedCursor: endOfLedger(1_500),
      cursor: endOfLedger(1_600),
      lastLedger: 1_600,
      // Uno nuevo y válido antes del que choca: tampoco se queda.
      events: [payment(1_150), { ...original, ...change }],
      gaps: [{ fromLedger: 1_550, toLedger: 1_550, reason: "undecodable" as const }],
    };
    const error = failsWith(() => store.commit(payments.id, page), "EVENT_CONFLICT");
    expect(error.message).toContain(original.id);

    expect(store.list(ALL)).toEqual([{ ...original, kind: "payment", schemaVersion: 1, contractId: POOL, eventIndex: 0 }]);
    expect(count(db, "event_gaps")).toBe(0);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: endOfLedger(1_500), lastLedger: 1_500 });
  });

  it("[TM-EVT-01] un id que ya es de otra fuente tampoco se acepta", () => {
    const { db, store, payments, executions } = setup();
    store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(1_500), lastLedger: 1_500, events: [original] });
    failsWith(() => store.commit(executions.id, { expectedCursor: null, cursor: endOfLedger(1_500), lastLedger: 1_500, events: [original] }), "EVENT_CONFLICT");
    expect(count(db, "events")).toBe(1);
    expect(store.source(TREASURY, "execution")).toMatchObject({ cursor: null, lastLedger: null });
  });

  it("un cursor que retrocede no se acepta; uno que se queda donde estaba, sí", () => {
    const { db, store, payments, executions } = setup();
    store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(1_500), lastLedger: 1_500, events: [] });
    const error = failsWith(
      () => store.commit(payments.id, { expectedCursor: endOfLedger(1_500), cursor: endOfLedger(1_499), lastLedger: 1_499, events: [payment(1_450)] }),
      "CURSOR_REGRESSED",
    );
    expect(error.message).toMatch(/1499.*1500/);
    expect(count(db, "events")).toBe(0);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: endOfLedger(1_500), lastLedger: 1_500 });

    // Una fuente recién creada: su primera página no puede quedar por detrás de su punto de partida...
    failsWith(() => store.commit(executions.id, { expectedCursor: null, cursor: endOfLedger(998), lastLedger: 998, events: [] }), "CURSOR_REGRESSED");
    // ...pero sí cortarse dentro del primer ledger, que todavía no está leído entero.
    store.commit(executions.id, { expectedCursor: null, cursor: eventId(1_000, 0, 5), lastLedger: 999, events: [execution(1_000, 0, 5)] });
    expect(store.source(TREASURY, "execution")).toMatchObject({ cursor: eventId(1_000, 0, 5), lastLedger: 999 });
  });

  it("una fuente que no existe es un error, no una fuente nueva", () => {
    const { db, store } = setup();
    failsWith(() => store.commit(99, { expectedCursor: null, cursor: endOfLedger(1_500), lastLedger: 1_500, events: [payment(1_200)] }), "SOURCE_UNKNOWN");
    expect(count(db, "events")).toBe(0);
    expect(store.sources()).toHaveLength(2);
  });

  it("dentro de una transacción de quien llama, se deshace con ella", () => {
    const { db, store, payments } = setup();
    expect(() =>
      transaction(db, () => {
        store.commit(payments.id, {
          expectedCursor: null,
          cursor: endOfLedger(1_500),
          lastLedger: 1_500,
          events: [payment(1_200)],
          gaps: [{ fromLedger: 1_000, toLedger: 1_100, reason: "retention" }],
        });
        throw new Error("algo más falló en la misma transacción");
      }),
    ).toThrow("algo más falló");
    expect(count(db, "events")).toBe(0);
    expect(count(db, "event_gaps")).toBe(0);
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: null, lastLedger: null, updatedAt: null });
  });

  it("el payload se guarda en JSON canónico y la posición del evento sale de su id", () => {
    const { db, store, payments } = setup();
    const scrambled = payment(1_200, 4, 17, { payload: { tip: "150000", merchant: MERCHANT, amount: "7500000" } });
    store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(1_500), lastLedger: 1_500, events: [scrambled] });
    expect(db.prepare("SELECT id, source_id, ledger, closed_at, tx_hash, event_index, territory_id, payload FROM events").all()).toEqual([
      {
        id: eventId(1_200, 4, 17),
        source_id: payments.id,
        ledger: 1_200,
        closed_at: closedAt(1_200),
        tx_hash: txHashOf(1_200, 4),
        event_index: 17,
        territory_id: TERRITORY_A,
        payload: `{"amount":"7500000","merchant":"${MERCHANT}","tip":"150000"}`,
      },
    ]);
    // El mismo evento con las llaves en otro orden es el mismo evento.
    expect(store.commit(payments.id, { expectedCursor: endOfLedger(1_500), cursor: endOfLedger(1_500), lastLedger: 1_500, events: [payment(1_200, 4, 17)] })).toMatchObject({
      inserted: 0,
      duplicates: 1,
    });
  });

  it("[TM-DUR-02] lo confirmado sigue ahí al reabrir el archivo: eventos, huecos y cursor", () => {
    const dir = tmpDir();
    const writer = freshDatabase(dir);
    const store = new EventStore(writer, { now: () => T0 });
    const source = store.createSource(PAYMENTS, 1_000);
    store.commit(source.id, {
      expectedCursor: null,
      cursor: eventId(1_300),
      lastLedger: 1_299,
      events: [payment(1_200), payment(1_300)],
      gaps: [{ fromLedger: 1_000, toLedger: 1_119, reason: "retention" }],
    });
    writer.close();

    const reopened = new EventStore(closing(openDatabase(join(dir, "relayer.db"))));
    expect(reopened.source(POOL, "payment")).toEqual({ ...source, cursor: eventId(1_300), lastLedger: 1_299, updatedAt: T0 });
    expect(reopened.list(ALL).map((e) => e.id)).toEqual([eventId(1_200), eventId(1_300)]);
    expect(reopened.gaps()).toEqual([{ kind: "payment", contractId: POOL, fromLedger: 1_000, toLedger: 1_119, detectedAt: T0, reason: "retention" }]);
  });
});

describe("los huecos", () => {
  it("[TM-EVT-02] un hueco se anota una sola vez, con su motivo y cuándo se detectó", () => {
    const { store, payments, executions, clock } = setup();
    const retention = { fromLedger: 1_000, toLedger: 1_119, reason: "retention" as const };
    expect(store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(1_500), lastLedger: 1_500, events: [], gaps: [retention] })).toMatchObject({ gaps: 1 });
    clock.advance(60_000);
    // El mismo rango y el mismo motivo: ya consta.
    expect(
      store.commit(payments.id, {
        expectedCursor: endOfLedger(1_500),
        cursor: endOfLedger(1_600),
        lastLedger: 1_600,
        events: [],
        gaps: [retention, { fromLedger: 1_550, toLedger: 1_550, reason: "undecodable" }, { fromLedger: 1_550, toLedger: 1_550, reason: "undecodable" }],
      }),
    ).toMatchObject({ gaps: 1 });
    // El mismo rango en otra fuente es otro hueco.
    store.commit(executions.id, { expectedCursor: null, cursor: endOfLedger(1_500), lastLedger: 1_500, events: [], gaps: [{ ...retention, toLedger: 1_050 }] });

    expect(store.gapCount()).toBe(3);
    expect(store.gapCount("payment")).toBe(2);
    expect(store.gapCount("execution")).toBe(1);
    expect(store.gapCount("otro")).toBe(0);
    expect(store.gaps()).toEqual([
      { kind: "payment", contractId: POOL, fromLedger: 1_000, toLedger: 1_119, detectedAt: T0, reason: "retention" },
      { kind: "execution", contractId: TREASURY, fromLedger: 1_000, toLedger: 1_050, detectedAt: T0 + 60_000, reason: "retention" },
      { kind: "payment", contractId: POOL, fromLedger: 1_550, toLedger: 1_550, detectedAt: T0 + 60_000, reason: "undecodable" },
    ]);
    expect(store.gaps("execution")).toHaveLength(1);
  });

  it("[TM-EVT-02] se devuelven los primeros, del más antiguo al más reciente, y el total va aparte", () => {
    const { store, payments } = setup();
    const gaps = Array.from({ length: 130 }, (_, i) => ({ fromLedger: 5_000 - i * 10, toLedger: 5_000 - i * 10, reason: "undecodable" as const }));
    store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(6_000), lastLedger: 6_000, events: [], gaps });
    expect(EVENT_GAPS_MAX).toBe(100);
    expect(store.gapCount()).toBe(130);
    const listed = store.gaps();
    expect(listed).toHaveLength(100);
    expect(listed[0]!.fromLedger).toBe(3_710);
    expect(listed.map((g) => g.fromLedger)).toEqual([...listed.map((g) => g.fromLedger)].sort((a, b) => a - b));
    expect(store.gaps(undefined, 5).map((g) => g.fromLedger)).toEqual([3_710, 3_720, 3_730, 3_740, 3_750]);
  });
});

describe("la lista de eventos", () => {
  function populated() {
    const ctx = setup();
    const { store, payments, executions } = ctx;
    store.commit(payments.id, {
      expectedCursor: null,
      cursor: endOfLedger(3_000),
      lastLedger: 3_000,
      events: [payment(1_100), payment(1_300, 2, 0, { territoryId: TERRITORY_B }), payment(1_300, 2, 1), payment(2_500)],
    });
    store.commit(executions.id, {
      expectedCursor: null,
      cursor: endOfLedger(2_000),
      lastLedger: 2_000,
      events: [execution(1_200), execution(1_300, 1, 0, { territoryId: TERRITORY_B }), execution(1_900)],
    });
    return ctx;
  }
  const ids = (events: { id: string }[]): string[] => events.map((e) => e.id);

  it("va en el orden de la cadena, mezclando las fuentes", () => {
    const { store } = populated();
    expect(ids(store.list(ALL))).toEqual([
      eventId(1_100),
      eventId(1_200),
      eventId(1_300, 1, 0),
      eventId(1_300, 2, 0),
      eventId(1_300, 2, 1),
      eventId(1_900),
      eventId(2_500),
    ]);
    expect(store.list(ALL).map((e) => e.kind)).toEqual(["payment", "execution", "execution", "payment", "payment", "execution", "payment"]);
  });

  it("filtra por tipo, por territorio y por los dos", () => {
    const { store } = populated();
    expect(ids(store.list({ ...ALL, kind: "execution" }))).toEqual([eventId(1_200), eventId(1_300, 1, 0), eventId(1_900)]);
    expect(ids(store.list({ ...ALL, territoryId: TERRITORY_B }))).toEqual([eventId(1_300, 1, 0), eventId(1_300, 2, 0)]);
    expect(ids(store.list({ ...ALL, kind: "payment", territoryId: TERRITORY_B }))).toEqual([eventId(1_300, 2, 0)]);
    expect(store.list({ ...ALL, kind: "otro" })).toEqual([]);
    expect(store.list({ ...ALL, territoryId: "00".repeat(32) })).toEqual([]);
  });

  it("`after` devuelve solo lo posterior a ese id, y `limit` corta", () => {
    const { store } = populated();
    expect(ids(store.list({ ...ALL, after: eventId(1_300, 1, 0) }))).toEqual([eventId(1_300, 2, 0), eventId(1_300, 2, 1), eventId(1_900), eventId(2_500)]);
    expect(ids(store.list({ ...ALL, after: eventId(1_300, 1, 0), limit: 2 }))).toEqual([eventId(1_300, 2, 0), eventId(1_300, 2, 1)]);
    // Un id que no es de ningún evento guardado también sirve de posición.
    expect(ids(store.list({ ...ALL, after: endOfLedger(1_300), limit: 1 }))).toEqual([eventId(1_900)]);
    expect(store.list({ ...ALL, after: eventId(2_500) })).toEqual([]);
  });

  it("`throughLedger` deja fuera lo de ledgers posteriores, incluido el propio", () => {
    const { store } = populated();
    expect(ids(store.list({ throughLedger: 1_300, limit: 100 }))).toEqual([eventId(1_100), eventId(1_200), eventId(1_300, 1, 0), eventId(1_300, 2, 0), eventId(1_300, 2, 1)]);
    expect(ids(store.list({ throughLedger: 1_299, limit: 100 }))).toEqual([eventId(1_100), eventId(1_200)]);
    expect(store.list({ throughLedger: 1_099, limit: 100 })).toEqual([]);
  });

  it("el tipo puede ser una lista: en la lista, en las fuentes y en los huecos; una lista vacía no trae nada", () => {
    const { store, payments } = populated();
    const credentials = store.createSource({ contractId: TREASURY, kind: "credential_issued", schemaVersion: 2, topic: "credential_issued" }, 1_000);
    store.commit(credentials.id, {
      expectedCursor: null,
      cursor: endOfLedger(3_000),
      lastLedger: 3_000,
      events: [payment(1_250, 0, 0, { payload: { resident: MERCHANT, issuedAt: "1800000000" } })],
      gaps: [{ fromLedger: 1_260, toLedger: 1_260, reason: "undecodable" }],
    });
    store.commit(payments.id, { expectedCursor: endOfLedger(3_000), cursor: endOfLedger(3_100), lastLedger: 3_100, events: [], gaps: [{ fromLedger: 3_050, toLedger: 3_050, reason: "undecodable" }] });

    const visible = ["payment", "execution"] as const;
    expect(store.list({ ...ALL, kind: visible }).map((e) => e.kind)).not.toContain("credential_issued");
    expect(store.list({ ...ALL, kind: visible })).toHaveLength(7);
    expect(store.list(ALL)).toHaveLength(8);
    expect(ids(store.list({ ...ALL, kind: ["credential_issued"] }))).toEqual([eventId(1_250)]);
    expect(ids(store.list({ ...ALL, kind: ["execution", "credential_issued"] }))).toEqual([eventId(1_200), eventId(1_250), eventId(1_300, 1, 0), eventId(1_900)]);
    expect(store.list({ ...ALL, kind: [] })).toEqual([]);

    expect(store.sources(visible).map((s) => s.kind)).toEqual(["payment", "execution"]);
    expect(store.sources().map((s) => s.kind)).toEqual(["payment", "execution", "credential_issued"]);
    expect(store.sources([])).toEqual([]);
    expect(store.gaps(visible).map((g) => [g.kind, g.fromLedger])).toEqual([["payment", 3_050]]);
    expect(store.gapCount(visible)).toBe(1);
    expect(store.gapCount()).toBe(2);
    expect(store.gapCount(["credential_issued"])).toBe(1);
    expect(store.gapCount([])).toBe(0);
  });
});

describe("la métrica del aporte, en el almacén", () => {
  /** Un pago de v2: con el interruptor encendido o apagado. */
  const paymentV2 = (ledger: number, contribute: boolean, tx = 0, index = 0): NewEvent =>
    payment(ledger, tx, index, { payload: { merchant: MERCHANT, asset: TREASURY, price: "100", contribution: contribute ? "2" : "0", contribute } });

  it("[TM-V2-15] cuenta los pagos de una fuente en un tramo, los dos extremos incluidos, y cuántos con el interruptor encendido", () => {
    const { store, payments, executions } = setup();
    store.commit(payments.id, {
      expectedCursor: null,
      cursor: endOfLedger(3_000),
      lastLedger: 3_000,
      events: [
        paymentV2(1_999, true),
        paymentV2(2_000, true),
        paymentV2(2_000, false, 3, 1),
        // El último evento posible del ledger 2100.
        paymentV2(2_100, true, 1_048_575, 4_294_967_294),
        paymentV2(2_101, false),
        // Un pago de v1, sin interruptor: cuenta en el total y no como encendido.
        payment(2_050),
      ],
    });
    // Los de otra fuente no cuentan.
    store.commit(executions.id, { expectedCursor: null, cursor: endOfLedger(3_000), lastLedger: 3_000, events: [paymentV2(2_010, true, 9)] });

    expect(store.contributionCounts(payments.id, 2_000, 2_100)).toEqual({ total: 4, contributeOn: 2 });
    expect(store.contributionCounts(payments.id, 2_100, 2_100)).toEqual({ total: 1, contributeOn: 1 });
    expect(store.contributionCounts(payments.id, 1_999, 2_101)).toEqual({ total: 6, contributeOn: 3 });
    expect(store.contributionCounts(payments.id, 2_001, 2_049)).toEqual({ total: 0, contributeOn: 0 });
    expect(store.contributionCounts(executions.id, 2_000, 2_100)).toEqual({ total: 1, contributeOn: 1 });
    expect(store.contributionCounts(999, 0, 2_147_483_647)).toEqual({ total: 0, contributeOn: 0 });
  });

  it("los huecos de una fuente que tocan un tramo: los que empiezan, acaban o lo cubren, y solo esos", () => {
    const { store, payments, executions } = setup();
    const gap = (fromLedger: number, toLedger: number) => ({ fromLedger, toLedger, reason: "undecodable" as const });
    store.commit(payments.id, {
      expectedCursor: null,
      cursor: endOfLedger(9_000),
      lastLedger: 9_000,
      events: [],
      gaps: [gap(1_000, 1_999), gap(1_500, 2_000), gap(2_500, 2_500), gap(3_000, 3_100), gap(1_000, 5_000), gap(3_001, 3_001)],
    });
    store.commit(executions.id, { expectedCursor: null, cursor: endOfLedger(9_000), lastLedger: 9_000, events: [], gaps: [gap(2_500, 2_500)] });

    const touching = (from: number, to: number) => store.gapsTouching(payments.id, from, to).map((g) => [g.fromLedger, g.toLedger]);
    expect(touching(2_000, 3_000)).toEqual([
      [1_000, 5_000],
      [1_500, 2_000],
      [2_500, 2_500],
      [3_000, 3_100],
    ]);
    expect(store.gapCountTouching(payments.id, 2_000, 3_000)).toBe(4);
    expect(touching(2_001, 2_499)).toEqual([[1_000, 5_000]]);
    expect(touching(5_001, 9_000)).toEqual([]);
    expect(store.gapCountTouching(payments.id, 5_001, 9_000)).toBe(0);
    expect(store.gapsTouching(payments.id, 0, 9_000, 2).map((g) => g.fromLedger)).toEqual([1_000, 1_000]);
    expect(store.gapsTouching(payments.id, 2_500, 2_500)[0]).toMatchObject({ kind: "payment", contractId: POOL, reason: "undecodable", detectedAt: T0 });
    expect(store.gapCountTouching(executions.id, 0, 9_000)).toBe(1);
  });
});

describe("readThrough: hasta qué ledger están leídas todas las fuentes", () => {
  const both = [PAYMENTS, EXECUTIONS];

  it("ninguno mientras alguna fuente no exista o no haya leído nada", () => {
    const db = freshDatabase();
    const store = new EventStore(db);
    expect(readThrough(both, store.sources())).toBeNull();
    const payments = store.createSource(PAYMENTS, 1_000);
    store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(3_000), lastLedger: 3_000, events: [] });
    expect(readThrough(both, store.sources())).toBeNull();
    store.createSource(EXECUTIONS, 1_000);
    expect(readThrough(both, store.sources())).toBeNull();
    expect(readThrough([PAYMENTS], store.sources())).toBe(3_000);
  });

  it("el menor de los `lastLedger`: la fuente que va más atrás marca el horizonte", () => {
    const { store, payments, executions } = setup();
    store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(3_000), lastLedger: 3_000, events: [] });
    store.commit(executions.id, { expectedCursor: null, cursor: endOfLedger(2_000), lastLedger: 2_000, events: [] });
    expect(readThrough(both, store.sources())).toBe(2_000);
    expect(readThrough([EXECUTIONS, PAYMENTS], store.sources())).toBe(2_000);
    expect(readThrough([PAYMENTS], store.sources())).toBe(3_000);
  });

  it("una fuente que está en la base y ya no se espera no cuenta; sin fuentes esperadas no hay horizonte", () => {
    const { store, payments, executions } = setup();
    store.commit(payments.id, { expectedCursor: null, cursor: endOfLedger(3_000), lastLedger: 3_000, events: [] });
    store.commit(executions.id, { expectedCursor: null, cursor: endOfLedger(2_000), lastLedger: 2_000, events: [] });
    const old = store.createSource({ ...PAYMENTS, contractId: TREASURY }, 1);
    store.commit(old.id, { expectedCursor: null, cursor: endOfLedger(50), lastLedger: 50, events: [] });
    expect(readThrough(both, store.sources())).toBe(2_000);
    expect(readThrough([], store.sources())).toBeNull();
  });
});
