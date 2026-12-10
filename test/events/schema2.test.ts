/**
 * El índice de eventos con un despliegue de esquema 2.
 *
 * Los decodificadores de esta versión son los de los eventos de v1 (`payment`
 * del Pool y `execution` del Treasury, TM-EVT-03). Los contratos de v2 emiten
 * otros (`payment_v2`, `execution_v2`…), y aplicarles los de v1 sería inventar:
 * con el esquema 2 el índice no tiene fuentes, no le pide nada al RPC y
 * `GET /v1/events` responde lo mismo que un índice vacío.
 */
import { describe, expect, it } from "vitest";
import { EventIndexer } from "../../src/events/indexer.js";
import { configuredEventSources, eventSourcesFor } from "../../src/events/sources.js";
import { sqliteState } from "../../src/state.js";
import { makeApp, testConfig } from "../helpers/app.js";
import { fakeClock, freshDatabase } from "../helpers/db.js";
import { deploymentV2, writeDeployments } from "../helpers/deployments.js";
import { FakeEventsRpc, paymentEvent, recordingLogger } from "../helpers/events.js";

const T0 = Date.UTC(2026, 11, 9, 15, 0, 0);

/** El cuerpo de `GET /v1/events` con el índice vacío: nada leído, nada que ofrecer. */
const EMPTY = { ok: true, events: [], nextAfter: null, throughLedger: null, complete: false, sources: [], gaps: [], gapCount: 0 };

function configV2() {
  const v2 = deploymentV2();
  return { v2, env: { DEPLOYMENTS_FILE: writeDeployments(v2.json) } };
}

describe("índice de eventos con el esquema 2", () => {
  it("no tiene fuentes; con el esquema 1 son las de v1, como hasta ahora", () => {
    const { env } = configV2();
    expect(configuredEventSources(testConfig(env))).toEqual([]);
    const v1 = testConfig();
    expect(configuredEventSources(v1)).toEqual(eventSourcesFor(v1.contracts));
    expect(configuredEventSources(v1).map((source) => [source.kind, source.schemaVersion])).toEqual([
      ["payment", 1],
      ["execution", 1],
    ]);
  });

  it("sin fuentes, una pasada no le pide nada al RPC ni guarda nada, aunque en la cadena haya eventos de v1 en esos contratos", async () => {
    const { v2, env } = configV2();
    const state = sqliteState(freshDatabase(), { now: fakeClock(T0).now });
    // Un evento con la forma de v1 emitido por el Pool de v2: no se decodifica con las reglas de v1.
    const rpc = new FakeEventsRpc({ events: [{ ...paymentEvent({ ledger: 2_000 }), contractId: v2.json.contracts.pool.id }] });
    const log = recordingLogger();
    const indexer = new EventIndexer({ rpc, store: state.events, sources: configuredEventSources(testConfig(env)), logger: log.logger });

    expect(await indexer.tick()).toEqual([]);
    expect(await indexer.tick()).toEqual([]);
    expect(rpc.requests).toEqual([]);
    expect(rpc.healthCalls).toBe(0);
    expect(state.events.sources()).toEqual([]);
    expect(state.events.gapCount()).toBe(0);
    expect(log.entries).toEqual([]);
  });

  it("GET /v1/events responde lo mismo que un índice vacío", async () => {
    const { env } = configV2();
    const app = await makeApp({ env });
    const res = await app.inject({ method: "GET", url: "/v1/events" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(EMPTY);
    // Y lo mismo que responde el esquema 1 antes de su primera pasada.
    const v1 = await makeApp();
    expect((await v1.inject({ method: "GET", url: "/v1/events" })).json()).toEqual(res.json());
    // Con filtro de tipo, igual.
    expect((await app.inject({ method: "GET", url: "/v1/events?kind=payment" })).json()).toEqual(EMPTY);
  });

  it("con una base que ya tenía eventos de un despliegue v1, no los sirve como si fueran de v2: sus fuentes salen como inactivas", async () => {
    const clock = fakeClock(T0);
    const state = sqliteState(freshDatabase(), { now: clock.now });
    // Lo que dejó un relayer con el esquema 1 en la misma base.
    const v1 = testConfig();
    const old = new EventIndexer({
      rpc: new FakeEventsRpc({ latest: 5_000, events: [paymentEvent({ ledger: 2_000 })] }),
      store: state.events,
      sources: configuredEventSources(v1),
      logger: recordingLogger().logger,
    });
    await old.tick();
    expect(state.events.list({ throughLedger: 5_000, limit: 10 })).toHaveLength(1);

    const { env } = configV2();
    const app = await makeApp({ state, now: clock.now, env });
    const body = (await app.inject({ method: "GET", url: "/v1/events" })).json() as Omit<typeof EMPTY, "sources"> & {
      sources: Array<{ kind: string; active: boolean }>;
    };
    expect(body.events).toEqual([]);
    expect(body.throughLedger).toBeNull();
    expect(body.complete).toBe(false);
    expect(body.sources.map((source) => [source.kind, source.active])).toEqual([
      ["payment", false],
      ["execution", false],
    ]);
  });
});
