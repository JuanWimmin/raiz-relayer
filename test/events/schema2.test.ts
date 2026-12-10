/**
 * El índice de eventos con un despliegue de esquema 2 (R6 del plan del SOW 2).
 *
 * Las fuentes son las de los contratos v2, cada una con su contrato, su tema y
 * la versión 2 de su formato: `payment_v2` del Pool, `execution_v2` del
 * Treasury, y `credential_issued` y `credential_revoked` de Governance. Los
 * decodificadores de v1 no se les aplican (test/events/vectors.test.ts). Los
 * eventos salen de los vectores de los contratos (test/helpers/vectors.ts):
 * el XDR es el que emiten de verdad.
 *
 *  - TM-V2-11  las credenciales se indexan (las usará `audit reconcile`, R7),
 *              pero `GET /v1/events` no las sirve.
 *  - TM-V2-13  lo que llega con el tema de una fuente de v2 y otra forma no se
 *              guarda y queda anotado como hueco.
 *  - TM-V2-14  ningún evento servido lleva una dirección que no esté en sus
 *              temas o sus datos (D-21): tampoco la de quien pagó.
 */
import { type rpc as sdkRpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { EventIndexer } from "../../src/events/indexer.js";
import { configuredEventSources, eventSourcesFor, eventSourcesV2For } from "../../src/events/sources.js";
import { sqliteState } from "../../src/state.js";
import { makeApp, testConfig } from "../helpers/app.js";
import { fakeClock, freshDatabase } from "../helpers/db.js";
import { writeDeployments } from "../helpers/deployments.js";
import { FakeEventsRpc, type FakeRpcOptions, POOL, TREASURY, envelope, eventId, executionEvent, paymentEvent, recordingLogger } from "../helpers/events.js";
import { EVENTS, PAYMENTS, type VectorEvent, addr, deploymentWithVectorContracts, expectedOf, rawOf, rawParts, valueOf, vectorEvent } from "../helpers/vectors.js";

type RawEvent = sdkRpc.Api.RawEventResponse;

const T0 = Date.UTC(2026, 11, 9, 15, 0, 0);
const ALL = { throughLedger: 99_999_999, limit: 100_000 };
const symbol = (name: string): string => xdr.ScVal.scvSymbol(name).toXdr("base64");

/** Las cuatro fuentes de v2, en el orden en que se configuran: tipo, contrato que lo emite y tema. */
const V2_SOURCES = [
  ["payment", "pool", "payment_v2"],
  ["execution", "treasury", "execution_v2"],
  ["credential_issued", "governance", "credential_issued"],
  ["credential_revoked", "governance", "credential_revoked"],
] as const;

interface EventsBody {
  ok: boolean;
  events: Array<{ id: string; kind: string; schemaVersion: number; contractId: string; ledger: number; territoryId: string; payload: Record<string, unknown> }>;
  nextAfter: string | null;
  throughLedger: number | null;
  complete: boolean;
  sources: Array<{ kind: string; contractId: string; schemaVersion: number; active: boolean; lastLedger: number | null }>;
  gaps: Array<{ kind: string; fromLedger: number; reason: string }>;
  gapCount: number;
}
type ErrorBody = { ok: boolean; error: { code: string; message: string } };

async function setup(opts: { rpc?: FakeRpcOptions } = {}) {
  const v2 = deploymentWithVectorContracts();
  const env = { DEPLOYMENTS_FILE: writeDeployments(v2.json) };
  const config = testConfig(env);
  const clock = fakeClock(T0);
  const state = sqliteState(freshDatabase(), { now: clock.now });
  const app = await makeApp({ state, now: clock.now, env });
  const rpc = new FakeEventsRpc({ latest: 5_000, ...opts.rpc });
  const log = recordingLogger();
  const indexer = new EventIndexer({ rpc, store: state.events, sources: configuredEventSources(config), logger: log.logger });
  const get = async (url: string) => {
    const res = await app.inject({ method: "GET", url });
    return { res, body: res.json() as EventsBody };
  };
  return { config, state, store: state.events, app, rpc, log, indexer, get };
}

/**
 * Los cinco pagos de payment_v2.json (ledgers 2000 a 2400), la ejecución y las
 * dos credenciales de events.json (2500, 2600 y 2700), cada uno emitido por su
 * contrato; y de qué vector sale cada id.
 */
function v2Chain(): { events: RawEvent[]; vectorOf: Map<string, VectorEvent> } {
  const placed: Array<[VectorEvent, number]> = [
    ...PAYMENTS.cases.map((c, i): [VectorEvent, number] => [c.event, 2_000 + i * 100]),
    [vectorEvent("execution_v2"), 2_500],
    [vectorEvent("credential_issued"), 2_600],
    [vectorEvent("credential_revoked"), 2_700],
  ];
  const events = placed.map(([vector, ledger]) => rawOf(vector, { ledger, tx: 1 }));
  return { events, vectorOf: new Map(placed.map(([vector, ledger]) => [eventId(ledger, 1), vector])) };
}

/** Lo que tiene forma de dirección de Stellar (G…, C…, M…) en un texto. */
const STRKEY = /\b[A-Z][A-Z2-7]{55}(?:[A-Z2-7]{13})?\b/g;
const addressesIn = (text: string): string[] => [...new Set(text.match(STRKEY) ?? [])].sort();
/** Las direcciones que lleva un evento en sus temas o sus datos, según su vector. */
const addressesOf = (vector: VectorEvent): string[] =>
  addressesIn(JSON.stringify([...vector.topics.map((topic) => topic.value), ...vector.data.fields.map((field) => field.value)]));

describe("las fuentes con el esquema 2", () => {
  it("son las cuatro de v2, cada una con su contrato, su tema y la versión 2; con el esquema 1 siguen las de v1", () => {
    const config = testConfig({ DEPLOYMENTS_FILE: writeDeployments(deploymentWithVectorContracts().json) });
    expect(configuredEventSources(config)).toEqual(
      V2_SOURCES.map(([kind, contract, topic]) => ({ contractId: addr(contract), kind, schemaVersion: 2, topic })),
    );
    expect(configuredEventSources(config)).toEqual(eventSourcesV2For(config.contracts));

    const v1 = testConfig();
    expect(configuredEventSources(v1)).toEqual(eventSourcesFor(v1.contracts));
    expect(configuredEventSources(v1).map((source) => [source.kind, source.schemaVersion, source.topic])).toEqual([
      ["payment", 1, "payment"],
      ["execution", 1, "execution"],
    ]);
  });

  it("una pasada lee las cuatro, cada una de su contrato y con su tema, y no pide ni guarda nada con la forma de v1", async () => {
    const { events } = v2Chain();
    const noise: RawEvent[] = [
      // Eventos con la forma de v1 emitidos por los contratos de v2: no son de ninguna fuente.
      { ...paymentEvent({ ledger: 3_000 }), contractId: addr("pool") },
      { ...executionEvent({ ledger: 3_100 }), contractId: addr("treasury") },
      // Los demás eventos de esos contratos.
      rawOf(vectorEvent("merchant_registered"), { ledger: 3_200 }),
      rawOf(vectorEvent("proposal_created"), { ledger: 3_300 }),
      rawOf(EVENTS.events.find((e) => e.event.name === "operator_set" && e.contract === "governance")?.event as VectorEvent, { ledger: 3_400 }),
    ];
    const { store, rpc, indexer, log } = await setup({ rpc: { events: [...events, ...noise] } });

    const reports = await indexer.tick();
    expect(reports.map((r) => [r.kind, r.outcome, r.inserted, r.gaps])).toEqual([
      ["payment", "caught-up", 5, 0],
      ["execution", "caught-up", 1, 0],
      ["credential_issued", "caught-up", 1, 0],
      ["credential_revoked", "caught-up", 1, 0],
    ]);
    // Cada fuente en la base, con su versión; ninguna de v1.
    expect(store.sources().map((s) => [s.kind, s.contractId, s.schemaVersion])).toEqual(
      V2_SOURCES.map(([kind, contract]) => [kind, addr(contract), 2]),
    );
    // Al RPC solo se le pidieron esos cuatro temas, cada uno a su contrato.
    const asked = new Set(rpc.requests.map((r) => JSON.stringify([r.filters[0]?.contractIds, r.filters[0]?.topics])));
    expect(asked).toEqual(new Set(V2_SOURCES.map(([, contract, topic]) => JSON.stringify([[addr(contract)], [[symbol(topic), "**"]]]))));
    // Lo guardado es lo de los vectores, y nada del ruido.
    const stored = store.list(ALL);
    expect(stored.map((e) => [e.ledger, e.kind, e.schemaVersion])).toEqual([
      [2_000, "payment", 2],
      [2_100, "payment", 2],
      [2_200, "payment", 2],
      [2_300, "payment", 2],
      [2_400, "payment", 2],
      [2_500, "execution", 2],
      [2_600, "credential_issued", 2],
      [2_700, "credential_revoked", 2],
    ]);
    expect(store.gapCount()).toBe(0);
    expect(log.of("warn")).toEqual([]);
  });

  it("[TM-V2-13] lo que llega con el tema de una fuente de v2 y otra forma no se guarda: queda anotado como hueco, con su aviso", async () => {
    const issued = vectorEvent("credential_issued");
    const broken: RawEvent[] = [
      // Un pago con el tema de v2 y los datos de v1 (una tupla).
      envelope({ ledger: 2_000 }, addr("pool"), [symbol("payment_v2"), ...rawParts(vectorEvent("payment_v2")).topic.slice(1)], paymentEvent({ ledger: 2_000 }).value),
      // Una credencial con los datos de una ejecución.
      envelope({ ledger: 2_100 }, addr("governance"), rawParts(issued).topic, vectorEvent("execution_v2").data.xdr),
      // Una revocación sin su residente.
      envelope({ ledger: 2_200 }, addr("governance"), rawParts(vectorEvent("credential_revoked")).topic.slice(0, 2), vectorEvent("credential_revoked").data.xdr),
    ];
    const { store, indexer, log } = await setup({ rpc: { events: [...broken, rawOf(vectorEvent("payment_v2"), { ledger: 2_300 })] } });

    const reports = await indexer.tick();
    expect(reports.map((r) => [r.kind, r.outcome, r.inserted, r.gaps])).toEqual([
      ["payment", "caught-up", 1, 1],
      ["execution", "caught-up", 0, 0],
      ["credential_issued", "caught-up", 0, 1],
      ["credential_revoked", "caught-up", 0, 1],
    ]);
    expect(store.list(ALL).map((e) => e.ledger)).toEqual([2_300]);
    expect(store.gaps().map((g) => [g.kind, g.fromLedger, g.toLedger, g.reason])).toEqual([
      ["payment", 2_000, 2_000, "undecodable"],
      ["credential_issued", 2_100, 2_100, "undecodable"],
      ["credential_revoked", 2_200, 2_200, "undecodable"],
    ]);
    expect(log.of("warn").map((entry) => [entry.fields["kind"], entry.fields["reason"]])).toEqual([
      ["payment", expect.stringMatching(/los datos son scvVec y se esperaba un mapa/)],
      ["credential_issued", expect.stringMatching(/faltan datos: "issued_at"/)],
      ["credential_revoked", expect.stringMatching(/se esperaban 3 temas y llegaron 2/)],
    ]);
  });
});

describe("GET /v1/events con el esquema 2", () => {
  it("sirve los pagos y las ejecuciones de v2 con su versión de formato y lo decodificado de sus vectores", async () => {
    const { events, vectorOf } = v2Chain();
    const { indexer, get } = await setup({ rpc: { events } });
    await indexer.tick();

    const { res, body } = await get("/v1/events");
    expect(res.statusCode).toBe(200);
    expect(body).toMatchObject({ ok: true, throughLedger: 5_000, complete: true, gaps: [], gapCount: 0, nextAfter: null });
    expect(body.events.map((e) => [e.ledger, e.kind, e.schemaVersion, e.contractId])).toEqual([
      ...PAYMENTS.cases.map((_c, i) => [2_000 + i * 100, "payment", 2, addr("pool")]),
      [2_500, "execution", 2, addr("treasury")],
    ]);
    for (const event of body.events) {
      const expected = expectedOf(vectorOf.get(event.id) as VectorEvent);
      expect({ territoryId: event.territoryId, payload: event.payload }, event.id).toEqual(expected);
    }
    // El interruptor sale como booleano; los importes, como string decimal.
    expect(body.events[0]?.payload).toEqual({ merchant: addr("merchant"), asset: addr("asset"), price: "42000000", contribution: "0", contribute: false });
    expect(body.events[2]?.payload).toMatchObject({ price: "49", contribution: "0", contribute: true });
    expect(body.events[5]?.payload).toEqual({ proposalId: "0", amount: "3000000", recipient: valueOf(vectorEvent("execution_v2"), "recipient") });
    expect(body.sources.map((s) => [s.kind, s.contractId, s.schemaVersion, s.active, s.lastLedger])).toEqual([
      ["payment", addr("pool"), 2, true, 5_000],
      ["execution", addr("treasury"), 2, true, 5_000],
    ]);

    // Por tipo, igual que con el esquema 1.
    expect((await get("/v1/events?kind=payment")).body.events.map((e) => e.ledger)).toEqual([2_000, 2_100, 2_200, 2_300, 2_400]);
    expect((await get("/v1/events?kind=execution")).body.events.map((e) => e.ledger)).toEqual([2_500]);
    expect((await get(`/v1/events?territoryId=${EVENTS.territory.id}&limit=2`)).body.events.map((e) => e.ledger)).toEqual([2_000, 2_100]);
  });

  it("[TM-V2-11] las credenciales están en el índice, y la respuesta no las trae: ni sus eventos, ni sus fuentes, ni sus huecos", async () => {
    const { events } = v2Chain();
    // Una credencial que no se puede decodificar: deja un hueco de su fuente.
    const broken = envelope({ ledger: 2_800 }, addr("governance"), rawParts(vectorEvent("credential_issued")).topic, vectorEvent("execution_v2").data.xdr);
    const { store, indexer, get } = await setup({ rpc: { events: [...events, broken] } });
    await indexer.tick();

    // Están en el índice, para R7.
    expect(store.list({ ...ALL, kind: "credential_issued" }).map((e) => e.payload)).toEqual([expectedOf(vectorEvent("credential_issued")).payload]);
    expect(store.list({ ...ALL, kind: "credential_revoked" }).map((e) => e.payload)).toEqual([expectedOf(vectorEvent("credential_revoked")).payload]);
    expect(store.gaps().map((g) => g.kind)).toEqual(["credential_issued"]);

    const { res, body } = await get("/v1/events");
    expect(body.events.map((e) => e.kind)).toEqual(["payment", "payment", "payment", "payment", "payment", "execution"]);
    expect(body.sources.map((s) => s.kind)).toEqual(["payment", "execution"]);
    // El hueco de una credencial no es de lo que se sirve: no sale y no deja la respuesta incompleta.
    expect(body).toMatchObject({ complete: true, gaps: [], gapCount: 0, throughLedger: 5_000 });
    // Ni rastro de las credenciales: ni su tipo, ni Governance, ni los residentes.
    expect(res.body).not.toContain("credential");
    expect(res.body).not.toContain(addr("governance"));
    for (const name of ["credential_issued", "credential_revoked"]) {
      expect(res.body).not.toContain(valueOf(vectorEvent(name), "resident") as string);
    }
  });

  it("[TM-V2-11] ni con `?kind=`: pedir un tipo de credencial es un parámetro inválido", async () => {
    const { events } = v2Chain();
    const { store, indexer, get } = await setup({ rpc: { events } });
    await indexer.tick();
    expect(store.list({ ...ALL, kind: "credential_issued" })).toHaveLength(1);

    for (const kind of ["credential_issued", "credential_revoked", "credential"]) {
      const { res } = await get(`/v1/events?kind=${kind}`);
      expect(res.statusCode, kind).toBe(400);
      expect((res.json() as ErrorBody).error.code).toBe("VALIDATION_ERROR");
      expect(res.body).not.toContain(addr("governance"));
    }
  });

  it("[TM-V2-14] ningún evento servido lleva una dirección que no esté en sus temas o sus datos: tampoco la de quien pagó", async () => {
    const { events, vectorOf } = v2Chain();
    const { state, indexer, get, app } = await setup({ rpc: { events } });
    await indexer.tick();

    const first = (await get("/v1/events?limit=3")).body;
    const urls = ["/v1/events", "/v1/events?kind=payment", "/v1/events?kind=execution", "/v1/events?limit=3", `/v1/events?limit=3&after=${first.nextAfter}`];
    const seen = new Set<string>();
    for (const url of urls) {
      const { res, body } = await get(url);
      expect(res.statusCode, url).toBe(200);
      // Lo único que no sale de un evento: el contrato de cada fuente, que es el que emitió sus eventos.
      const allowed = new Set(body.sources.map((s) => s.contractId));
      for (const event of body.events) {
        const vector = vectorOf.get(event.id) as VectorEvent;
        // Lo que se permite a cada evento: las direcciones de sus temas y sus datos, y su contrato.
        const own = new Set([...addressesOf(vector), event.contractId]);
        expect(addressesIn(JSON.stringify(event)).filter((a) => !own.has(a)), event.id).toEqual([]);
        for (const a of own) allowed.add(a);
        seen.add(event.id);
      }
      expect(addressesIn(res.body).filter((a) => !allowed.has(a)), url).toEqual([]);
      expect(res.body, url).not.toContain(addr("payer"));
    }
    // Se revisaron todos los que se sirven, y sí llevan direcciones: el comercio, el activo y el destinatario.
    expect(seen.size).toBe(6);
    expect(addressesIn((await get("/v1/events")).res.body)).toEqual(
      [addr("pool"), addr("treasury"), addr("merchant"), addr("asset"), valueOf(vectorEvent("execution_v2"), "recipient") as string].sort(),
    );

    // La métrica solo nombra al Pool.
    const metric = await app.inject({ method: "GET", url: "/v1/metrics/contribution?fromLedger=1500&toLedger=5000" });
    expect(metric.statusCode).toBe(200);
    expect(addressesIn(metric.body)).toEqual([addr("pool")]);
    // Y quien pagó no llega ni a la base: no viene en el evento.
    expect(JSON.stringify(state.events.list(ALL))).not.toContain(addr("payer"));
  });

  it("con una base de un despliegue v1: sus fuentes salen inactivas, sus eventos con su versión, y no cuentan para el horizonte", async () => {
    const { store, indexer, get } = await setup({ rpc: { events: [rawOf(vectorEvent("payment_v2"), { ledger: 3_000 })] } });
    // Lo que dejó un relayer con el esquema 1 en la misma base.
    const v1 = new EventIndexer({
      rpc: new FakeEventsRpc({ latest: 5_000, events: [paymentEvent({ ledger: 2_000 })] }),
      store,
      sources: configuredEventSources(testConfig()),
      logger: recordingLogger().logger,
    });
    await v1.tick();

    // Mientras las fuentes de v2 no hayan leído nada no hay horizonte: no sale nada, tampoco lo de v1.
    const before = (await get("/v1/events")).body;
    expect(before).toMatchObject({ events: [], throughLedger: null, complete: false });
    expect(before.sources.map((s) => [s.kind, s.schemaVersion, s.active])).toEqual([
      ["payment", 1, false],
      ["execution", 1, false],
    ]);

    await indexer.tick();
    const after = (await get("/v1/events")).body;
    expect(after).toMatchObject({ throughLedger: 5_000, complete: true });
    expect(after.events.map((e) => [e.ledger, e.kind, e.schemaVersion, e.contractId])).toEqual([
      [2_000, "payment", 1, POOL],
      [3_000, "payment", 2, addr("pool")],
    ]);
    expect(after.sources.map((s) => [s.kind, s.contractId, s.schemaVersion, s.active])).toEqual([
      ["payment", POOL, 1, false],
      ["execution", TREASURY, 1, false],
      ["payment", addr("pool"), 2, true],
      ["execution", addr("treasury"), 2, true],
    ]);
  });
});
