/**
 * GET /v1/metrics/contribution: la métrica del aporte (definición 9.5 del plan
 * del SOW 2), sobre el índice real, el RPC de mentira y los pagos de
 * payment_v2.json (test/helpers/vectors.ts).
 *
 *  - TM-V2-15  cada pago del Pool configurado cuenta una vez, y `complete: true`
 *              solo si la fuente cubre todo el rango y ningún hueco lo toca.
 */
import { readFileSync } from "node:fs";
import type { rpc as sdkRpc } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { EventIndexer } from "../../src/events/indexer.js";
import { METRIC_MAX_RANGE_LEDGERS } from "../../src/events/metric.js";
import { configuredEventSources } from "../../src/events/sources.js";
import { sqliteState } from "../../src/state.js";
import { fromIp, makeApp, testConfig } from "../helpers/app.js";
import { fakeClock, freshDatabase } from "../helpers/db.js";
import { newContract, writeDeployments } from "../helpers/deployments.js";
import {
  FakeEventsRpc,
  type FakeRpcOptions,
  MERCHANT,
  POOL,
  TERRITORY_A,
  closedAt,
  endOfLedger,
  envelope,
  eventId,
  paymentEvent,
  recordingLogger,
  txHashOf,
} from "../helpers/events.js";
import { PAYMENTS, addr, deploymentWithVectorContracts, paymentCase, rawOf, rawParts, vectorEvent } from "../helpers/vectors.js";

type RawEvent = sdkRpc.Api.RawEventResponse;

const T0 = Date.UTC(2026, 11, 9, 15, 0, 0);
const URL_PATH = "/v1/metrics/contribution";

interface MetricBody {
  ok: boolean;
  contractId: string;
  fromLedger: number;
  toLedger: number;
  total: number;
  contributeOn: number;
  ratio: number | null;
  noData: boolean;
  complete: boolean;
  incompleteReasons: string[];
  source: { startLedger: number; lastLedger: number | null; updatedAt: number | null } | null;
  gaps: Array<{ fromLedger: number; toLedger: number; reason: string; detectedAt: number }>;
  gapCount: number;
}
type ErrorBody = { ok: boolean; error: { code: string; message: string } };

/** Un pago de payment_v2.json en esa posición de la cadena, emitido por el Pool de los vectores (o por otro contrato). */
const pay = (name: string, ledger: number, tx = 0, index = 0, contractId?: string): RawEvent =>
  rawOf(paymentCase(name).event, { ledger, tx, index }, contractId);

/** Los cinco pagos de payment_v2.json, en los ledgers 2000 a 2400: uno con el interruptor apagado y cuatro encendidos (uno de ellos con aporte 0). */
const FIVE = PAYMENTS.cases.map((c, i) => rawOf(c.event, { ledger: 2_000 + i * 100 }));

/** Un evento del Pool con el tema `payment_v2` y los datos de un pago de v1: no se puede decodificar. */
const brokenPayment = (ledger: number): RawEvent =>
  envelope({ ledger }, addr("pool"), rawParts(vectorEvent("payment_v2")).topic, paymentEvent({ ledger }).value);

async function setup(opts: { rpc?: FakeRpcOptions; startLedger?: number; env?: Record<string, string> } = {}) {
  const v2 = deploymentWithVectorContracts();
  const env = { DEPLOYMENTS_FILE: writeDeployments(v2.json), ...opts.env };
  const clock = fakeClock(T0);
  const state = sqliteState(freshDatabase(), { now: clock.now });
  const app = await makeApp({ state, now: clock.now, env });
  const rpc = new FakeEventsRpc({ latest: 5_000, ...opts.rpc });
  const log = recordingLogger();
  const indexer = new EventIndexer({
    rpc,
    store: state.events,
    sources: configuredEventSources(testConfig(env)),
    startLedger: opts.startLedger,
    logger: log.logger,
  });
  const query = async (search: string, headers: Record<string, string> = {}) => {
    const res = await app.inject({ method: "GET", url: `${URL_PATH}${search}`, headers });
    return { res, body: res.json() as MetricBody };
  };
  const metric = (fromLedger: number, toLedger: number) => query(`?fromLedger=${fromLedger}&toLedger=${toLedger}`);
  return { app, state, store: state.events, rpc, log, indexer, clock, query, metric };
}

describe("GET /v1/metrics/contribution", () => {
  it("[TM-V2-15] cuenta los pagos del Pool en el rango, cuántos con el interruptor encendido, y la proporción", async () => {
    const { indexer, metric } = await setup({ rpc: { events: FIVE } });
    await indexer.tick();

    const { res, body } = await metric(2_000, 2_400);
    expect(res.statusCode).toBe(200);
    expect(body).toEqual({
      ok: true,
      contractId: addr("pool"),
      fromLedger: 2_000,
      toLedger: 2_400,
      total: 5,
      contributeOn: 4,
      ratio: 0.8,
      noData: false,
      complete: true,
      incompleteReasons: [],
      source: { startLedger: 1_120, lastLedger: 5_000, updatedAt: T0 / 1_000 },
      gaps: [],
      gapCount: 0,
    });
    // Un tramo con dos de tres: la proporción va sin redondear.
    expect((await metric(2_000, 2_200)).body).toMatchObject({ total: 3, contributeOn: 2, ratio: 2 / 3 });
  });

  it("[TM-V2-15] con el interruptor encendido cuenta como encendido aunque el aporte haya redondeado a 0", async () => {
    const { store, indexer, metric } = await setup({ rpc: { events: FIVE } });
    await indexer.tick();
    // 2200 es `rounds-to-zero` (precio 49: el 2 % redondea a 0); 2000, `contribution-off`.
    const payloads = store.list({ kind: "payment", throughLedger: 5_000, limit: 10 }).map((e) => [e.ledger, e.payload["contribute"], e.payload["contribution"]]);
    expect(payloads).toContainEqual([2_200, true, "0"]);
    expect(payloads).toContainEqual([2_000, false, "0"]);

    expect((await metric(2_200, 2_200)).body).toMatchObject({ total: 1, contributeOn: 1, ratio: 1, noData: false });
    expect((await metric(2_000, 2_000)).body).toMatchObject({ total: 1, contributeOn: 0, ratio: 0, noData: false });
  });

  it("sin pagos en el rango: total 0, proporción null y \"sin datos\"; si la fuente lo cubre, sigue completo", async () => {
    const { indexer, metric } = await setup({ rpc: { events: FIVE } });
    await indexer.tick();
    expect((await metric(3_000, 4_000)).body).toMatchObject({
      total: 0,
      contributeOn: 0,
      ratio: null,
      noData: true,
      complete: true,
      incompleteReasons: [],
    });
  });

  it("[TM-V2-15] los dos extremos entran, también el último evento posible de un ledger, y nada de fuera", async () => {
    const events = [
      pay("default", 1_999),
      pay("default", 2_000),
      pay("contribution-off", 2_000, 7, 3),
      // La última transacción que cabe en el id y una posición enorme: sigue siendo del ledger 2100.
      pay("contribution-on", 2_100, 1_048_575, 4_000_000_000),
      pay("default", 2_101),
    ];
    const { indexer, metric } = await setup({ rpc: { events } });
    await indexer.tick();

    expect((await metric(2_000, 2_100)).body).toMatchObject({ total: 3, contributeOn: 2 });
    expect((await metric(2_100, 2_100)).body).toMatchObject({ total: 1, contributeOn: 1 });
    expect((await metric(2_000, 2_000)).body).toMatchObject({ total: 2, contributeOn: 1 });
    expect((await metric(1_999, 1_999)).body).toMatchObject({ total: 1 });
    expect((await metric(2_101, 2_101)).body).toMatchObject({ total: 1 });
    expect((await metric(2_001, 2_099)).body).toMatchObject({ total: 0, noData: true });
    expect((await metric(1_999, 2_101)).body).toMatchObject({ total: 5, contributeOn: 4 });
  });

  it("[TM-V2-15] el mismo pago en dos páginas cuenta una vez", async () => {
    const events = Array.from({ length: 450 }, (_, i) => rawOf(PAYMENTS.cases[i % 5]!.event, { ledger: 2_000 + Math.floor(i / 3), tx: i % 3 }));
    const sorted = [...events].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const { rpc, indexer, metric } = await setup({ rpc: { events } });
    // Cada página pedida por cursor trae delante los 25 eventos anteriores a ese cursor: el RPC repite lo que ya entregó.
    rpc.tamper = (page, request) => {
      const cursor = request.cursor;
      if (cursor === undefined || request.filters[0]?.contractIds?.[0] !== addr("pool")) return page;
      return { ...page, events: [...sorted.filter((e) => e.id <= cursor).slice(-25), ...(page.events ?? [])] };
    };

    expect((await indexer.tick())[0]).toMatchObject({ kind: "payment", inserted: 450, duplicates: 50 });
    // 90 apagados (uno de cada cinco) y 360 encendidos.
    expect((await metric(2_000, 2_149)).body).toMatchObject({ total: 450, contributeOn: 360, ratio: 0.8, complete: true });

    // Otra pasada con el RPC repitiendo lo último: nada cambia.
    rpc.close(1);
    expect((await indexer.tick())[0]).toMatchObject({ kind: "payment", inserted: 0, duplicates: 25 });
    expect((await metric(2_000, 2_149)).body).toMatchObject({ total: 450, contributeOn: 360 });
  });

  it("[TM-V2-15] no es completo si la fuente empezó después de fromLedger", async () => {
    const { indexer, metric } = await setup({ startLedger: 3_000, rpc: { events: [pay("default", 2_500), pay("default", 3_500)] } });
    await indexer.tick();

    expect((await metric(2_000, 4_000)).body).toMatchObject({
      total: 1,
      complete: false,
      incompleteReasons: ["starts_after_from"],
      source: { startLedger: 3_000, lastLedger: 5_000 },
    });
    expect((await metric(2_999, 4_000)).body).toMatchObject({ complete: false, incompleteReasons: ["starts_after_from"] });
    expect((await metric(3_000, 4_000)).body).toMatchObject({ total: 1, complete: true, incompleteReasons: [] });
  });

  it("[TM-V2-15] no es completo si la fuente todavía no leyó hasta toLedger, ni si no leyó nada", async () => {
    const { rpc, indexer, metric } = await setup({ rpc: { events: [pay("default", 4_900)] } });
    await indexer.tick();
    expect((await metric(4_000, 5_000)).body).toMatchObject({ total: 1, complete: true });
    expect((await metric(4_000, 5_001)).body).toMatchObject({ total: 1, complete: false, incompleteReasons: ["not_read_through"] });
    // Cierra otro ledger y el índice lo lee: ya está.
    rpc.close(1);
    await indexer.tick();
    expect((await metric(4_000, 5_001)).body).toMatchObject({ complete: true, source: { lastLedger: 5_001 } });

    // Una fuente que existe y espera a que la cadena llegue a su punto de partida no ha leído nada.
    const waiting = await setup({ startLedger: 9_000 });
    await waiting.indexer.tick();
    expect((await waiting.metric(9_000, 9_100)).body).toMatchObject({
      total: 0,
      complete: false,
      incompleteReasons: ["not_read_through"],
      source: { startLedger: 9_000, lastLedger: null, updatedAt: null },
    });
  });

  it("[TM-V2-15] no es completo si un hueco de la fuente toca el rango, aunque sea en un borde", async () => {
    const { indexer, metric } = await setup({ rpc: { events: [pay("default", 2_000), brokenPayment(2_500), pay("default", 3_000)] } });
    await indexer.tick();

    const gap = { fromLedger: 2_500, toLedger: 2_500, reason: "undecodable", detectedAt: T0 / 1_000 };
    expect((await metric(2_000, 3_000)).body).toMatchObject({ total: 2, complete: false, incompleteReasons: ["gaps"], gaps: [gap], gapCount: 1 });
    expect((await metric(2_500, 3_000)).body).toMatchObject({ complete: false, gaps: [gap] });
    expect((await metric(2_000, 2_500)).body).toMatchObject({ complete: false, gaps: [gap] });
    expect((await metric(2_500, 2_500)).body).toMatchObject({ total: 0, noData: true, complete: false, gapCount: 1 });
    // Un ledger antes o después, ya no lo toca.
    expect((await metric(2_000, 2_499)).body).toMatchObject({ total: 1, complete: true, gaps: [], gapCount: 0 });
    expect((await metric(2_501, 3_000)).body).toMatchObject({ total: 1, complete: true, gaps: [], gapCount: 0 });
  });

  it("[TM-V2-15] un hueco por retención también cuenta, y los huecos de otras fuentes no", async () => {
    // El punto de partida (500) es anterior a lo que conserva el RPC (1000): falta el tramo 500-1119.
    const execution = vectorEvent("execution_v2");
    const brokenExecution = envelope({ ledger: 2_600 }, addr("treasury"), rawParts(execution).topic, vectorEvent("credential_issued").data.xdr);
    const { store, indexer, metric } = await setup({ startLedger: 500, rpc: { oldest: 1_000, events: [pay("default", 2_000), brokenExecution] } });
    await indexer.tick();
    expect(store.gaps().map((g) => [g.kind, g.fromLedger, g.toLedger, g.reason])).toContainEqual(["payment", 500, 1_119, "retention"]);
    expect(store.gaps().map((g) => [g.kind, g.fromLedger])).toContainEqual(["execution", 2_600]);

    expect((await metric(1_000, 3_000)).body).toMatchObject({
      complete: false,
      incompleteReasons: ["gaps"],
      gaps: [{ fromLedger: 500, toLedger: 1_119, reason: "retention" }],
      gapCount: 1,
    });
    expect((await metric(1_119, 1_119)).body).toMatchObject({ complete: false, gapCount: 1 });
    // Desde el primer ledger leído, completo: el hueco de la ejecución en el 2600 no es de esta fuente.
    expect((await metric(1_120, 3_000)).body).toMatchObject({ total: 1, complete: true, gapCount: 0 });
  });

  it("con más de 100 huecos en el rango devuelve los 100 primeros y el total", async () => {
    const { store, indexer, metric } = await setup({ rpc: { latest: 1_200 } });
    await indexer.tick();
    const source = store.source(addr("pool"), "payment")!;
    const gaps = Array.from({ length: 130 }, (_, i) => ({ fromLedger: 1_300 + i, toLedger: 1_300 + i, reason: "undecodable" as const }));
    store.commit(source.id, { expectedCursor: source.cursor, cursor: endOfLedger(2_000), lastLedger: 2_000, events: [], gaps });

    const { body } = await metric(1_300, 2_000);
    expect(body).toMatchObject({ complete: false, gapCount: 130 });
    expect(body.gaps.map((g) => g.fromLedger)).toEqual(Array.from({ length: 100 }, (_, i) => 1_300 + i));
    expect((await metric(1_400, 1_409)).body).toMatchObject({ gapCount: 10 });
  });

  it("sin fuente todavía (el índice no ha pasado), y con las tres razones a la vez, en su orden", async () => {
    const { indexer, metric } = await setup({ startLedger: 3_000, rpc: { events: [pay("default", 3_200), brokenPayment(3_500)] } });
    expect((await metric(2_000, 3_000)).body).toEqual({
      ok: true,
      contractId: addr("pool"),
      fromLedger: 2_000,
      toLedger: 3_000,
      total: 0,
      contributeOn: 0,
      ratio: null,
      noData: true,
      complete: false,
      incompleteReasons: ["no_source"],
      source: null,
      gaps: [],
      gapCount: 0,
    });

    await indexer.tick();
    expect((await metric(2_000, 6_000)).body).toMatchObject({
      total: 1,
      complete: false,
      incompleteReasons: ["starts_after_from", "not_read_through", "gaps"],
      gapCount: 1,
    });
  });

  it("[TM-V2-15] solo cuenta los pagos de v2 del Pool configurado", async () => {
    const otherPool = newContract();
    const others: RawEvent[] = [
      rawOf(vectorEvent("execution_v2"), { ledger: 2_050 }),
      rawOf(vectorEvent("credential_issued"), { ledger: 2_060 }),
      rawOf(vectorEvent("credential_revoked"), { ledger: 2_070 }),
      // Un pago con la forma de v1 emitido por el Pool de v2: no es de ninguna fuente.
      { ...paymentEvent({ ledger: 2_080 }), contractId: addr("pool") },
    ];
    const { store, rpc, indexer, metric } = await setup({ rpc: { events: [...FIVE, ...others] } });
    // Un pago de v2 válido de otro contrato, colado en la página del Pool.
    rpc.tamper = (page, request) =>
      request.filters[0]?.contractIds?.[0] === addr("pool") ? { ...page, events: [pay("default", 2_090, 0, 0, otherPool), ...(page.events ?? [])] } : page;
    // El Pool de un despliegue v1 en la misma base, con un pago en el mismo tramo.
    const old = store.createSource({ contractId: POOL, kind: "payment", schemaVersion: 1, topic: "payment" }, 1_000);
    store.commit(old.id, {
      expectedCursor: null,
      cursor: endOfLedger(5_000),
      lastLedger: 5_000,
      events: [{ id: eventId(2_095), ledger: 2_095, closedAt: closedAt(2_095), txHash: txHashOf(2_095), territoryId: TERRITORY_A, payload: { merchant: MERCHANT, amount: "7500000", tip: "150000" } }],
    });
    await indexer.tick();

    // En el índice hay nueve eventos en el tramo (ni el pago de v1 del Pool de v2 ni el del otro contrato entraron);
    // la métrica solo ve los cinco pagos del Pool de v2.
    expect(store.list({ throughLedger: 2_400, limit: 100 }).map((e) => [e.ledger, e.kind, e.schemaVersion])).toEqual([
      [2_000, "payment", 2],
      [2_050, "execution", 2],
      [2_060, "credential_issued", 2],
      [2_070, "credential_revoked", 2],
      [2_095, "payment", 1],
      [2_100, "payment", 2],
      [2_200, "payment", 2],
      [2_300, "payment", 2],
      [2_400, "payment", 2],
    ]);
    expect((await metric(2_000, 2_400)).body).toMatchObject({ contractId: addr("pool"), total: 5, contributeOn: 4, complete: true });
  });

  it("una fuente del Pool guardada con otra versión del formato no cuenta: no es la de `payment_v2`", async () => {
    const { store, rpc, indexer, log, metric } = await setup({ rpc: { events: FIVE } });
    store.createSource({ contractId: addr("pool"), kind: "payment", schemaVersion: 1, topic: "payment" }, 1_000);
    const reports = await indexer.tick();
    // El indexador no le aplica el decodificador de v2 a una fuente de v1: la deja parada y avisa.
    expect(reports[0]).toMatchObject({ kind: "payment", outcome: "failed", inserted: 0 });
    expect(rpc.requestsTo(addr("pool"))).toEqual([]);
    expect(log.of("error")[0]).toMatchObject({ fields: { kind: "payment", code: "SOURCE_MISMATCH" } });
    expect((await metric(2_000, 2_400)).body).toMatchObject({ total: 0, complete: false, incompleteReasons: ["no_source"], source: null });
  });

  it.each([
    ["sin parámetros", ""],
    ["sin toLedger", "?fromLedger=1"],
    ["sin fromLedger", "?toLedger=1"],
    ["un ledger negativo", "?fromLedger=-1&toLedger=5"],
    ["un ledger con decimales", "?fromLedger=1.5&toLedger=5"],
    ["un ledger en notación científica", "?fromLedger=1e3&toLedger=5000"],
    ["un ledger en hexadecimal", "?fromLedger=0x10&toLedger=50"],
    ["un ledger con ceros a la izquierda", "?fromLedger=01&toLedger=5"],
    ["un ledger con signo", "?fromLedger=%2B1&toLedger=5"],
    ["un ledger con espacios", "?fromLedger=%201&toLedger=5"],
    ["un ledger vacío", "?fromLedger=&toLedger=5"],
    ["un ledger que no es un número", "?fromLedger=ayer&toLedger=5"],
    ["un ledger por encima del máximo", "?fromLedger=2147483648&toLedger=2147483648"],
    ["un ledger de once cifras", "?fromLedger=1&toLedger=10000000000"],
    ["fromLedger mayor que toLedger", "?fromLedger=10&toLedger=9"],
    ["un rango más ancho que el máximo", `?fromLedger=1&toLedger=${METRIC_MAX_RANGE_LEDGERS + 1}`],
    ["un parámetro repetido", "?fromLedger=1&fromLedger=2&toLedger=5"],
    ["un parámetro que no existe", "?fromLedger=1&toLedger=5&kind=payment"],
  ])("rechaza %s con un 400, sin tocar el índice", async (_name, search) => {
    const { query } = await setup();
    const { res } = await query(search);
    expect(res.statusCode).toBe(400);
    expect((res.json() as ErrorBody).ok).toBe(false);
    expect((res.json() as ErrorBody).error.code).toBe("VALIDATION_ERROR");
  });

  it("el rango tiene un ancho máximo documentado: hasta ese ancho se acepta, y uno más no", async () => {
    expect(METRIC_MAX_RANGE_LEDGERS).toBe(1_000_000);
    const { query, metric } = await setup();
    expect((await metric(1, METRIC_MAX_RANGE_LEDGERS)).res.statusCode).toBe(200);
    expect((await metric(0, 0)).res.statusCode).toBe(200);
    expect((await metric(2_147_483_647, 2_147_483_647)).res.statusCode).toBe(200);
    const tooWide = await query(`?fromLedger=0&toLedger=${METRIC_MAX_RANGE_LEDGERS}`);
    expect(tooWide.res.statusCode).toBe(400);
    expect((tooWide.res.json() as ErrorBody).error.message).toContain("1000000");
    const reversed = await query("?fromLedger=10&toLedger=9");
    expect((reversed.res.json() as ErrorBody).error.message).toContain("fromLedger");
  });

  it("con el esquema 1 la ruta no existe: el mismo 404 que cualquier ruta que no existe", async () => {
    const app = await makeApp();
    const res = await app.inject({ method: "GET", url: `${URL_PATH}?fromLedger=1&toLedger=2` });
    expect(res.statusCode).toBe(404);
    expect((res.json() as ErrorBody).error.code).toBe("NOT_FOUND");
    expect(res.json()).toEqual((await app.inject({ method: "GET", url: "/v1/metrics/otra?fromLedger=1&toLedger=2" })).json());
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("es de solo lectura y lo acota el limitador por IP, como al resto de la API", async () => {
    const { app, query } = await setup({ env: { RATE_PER_IP_PER_MINUTE: "2" } });
    const client = fromIp("203.0.113.20");
    for (const [i, method] of (["POST", "PUT", "DELETE"] as const).entries()) {
      expect((await app.inject({ method, url: `${URL_PATH}?fromLedger=1&toLedger=2`, payload: {}, headers: fromIp(`203.0.113.${30 + i}`) })).statusCode).toBe(404);
    }
    expect((await query("?fromLedger=1&toLedger=2", client)).res.statusCode).toBe(200);
    expect((await query("?fromLedger=1&toLedger=2", client)).res.statusCode).toBe(200);
    const limited = await query("?fromLedger=1&toLedger=2", client);
    expect(limited.res.statusCode).toBe(429);
    expect((limited.res.json() as ErrorBody).error.code).toBe("RATE_LIMITED");
  });

  it("la ruta, su respuesta y su tope están en docs/api.md; la ruta, también en el README", () => {
    const api = readFileSync(new URL("../../docs/api.md", import.meta.url), "utf8");
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
    expect(api).toContain("`GET /v1/metrics/contribution`");
    expect(readme).toContain("`GET /v1/metrics/contribution`");
    for (const key of ["fromLedger", "toLedger", "total", "contributeOn", "ratio", "noData", "complete", "incompleteReasons", "gapCount"]) {
      expect(api, key).toContain(`\`${key}\``);
    }
    for (const reason of ["no_source", "starts_after_from", "not_read_through", "gaps"]) expect(api, reason).toContain(`\`${reason}\``);
    expect(api).toContain("1 000 000");
  });
});
