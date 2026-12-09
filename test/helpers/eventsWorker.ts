/**
 * Proceso auxiliar de los tests: un relayer que indexa eventos sin parar.
 *
 * Abre la base y corre el indexador REAL contra un RPC de mentira con una cadena
 * determinista (`syntheticChain`), que no se acaba: cuando el indexador alcanza
 * la punta, cierran más ledgers. Después de confirmar cada página le dice al
 * padre en qué cursor quedó esa fuente. No termina nunca por su cuenta: el padre
 * lo mata con SIGKILL en mitad de la ingesta.
 *
 *   node --import tsx test/helpers/eventsWorker.ts <base>
 *
 * Con `EVENTS_WORKER_DIE_AT=<n>` se mata él mismo, con SIGKILL, en el peor
 * momento de la página número `n`: con sus eventos ya insertados en la
 * transacción abierta y justo antes de mover el cursor. Antes de morir deja en
 * `EVENTS_WORKER_MARKER` qué página era y cuántos eventos veía dentro de esa
 * transacción, para que el padre sepa que murió ahí y no en otra parte.
 */
import { writeFileSync } from "node:fs";
import { migrate } from "../../src/db/migrate.js";
import { type Db, type SqlParams, type Statement, openDatabase } from "../../src/db/open.js";
import { EventIndexer } from "../../src/events/indexer.js";
import { eventSourcesFor } from "../../src/events/sources.js";
import { EventStore } from "../../src/events/store.js";
import { createLogger } from "../../src/logger.js";
import { FakeEventsRpc, POOL, TREASURY, WORKER_CHAIN, syntheticChain } from "./events.js";

const [path] = process.argv.slice(2);
if (path === undefined) throw new Error("falta la ruta de la base");

const dieAt = Number(process.env["EVENTS_WORKER_DIE_AT"] ?? "0");
const marker = process.env["EVENTS_WORKER_MARKER"];

const base = openDatabase(path);
migrate(base);

/** La sentencia que mueve el cursor, vigilada: en la página `dieAt` el proceso muere antes de ejecutarla. */
function watched(statement: Statement): Statement {
  let advances = 0;
  return {
    get: (params) => statement.get(params),
    all: (params) => statement.all(params),
    run: (params?: SqlParams) => {
      advances += 1;
      if (advances === dieAt) {
        const [sourceId, expectedCursor, cursor] = params as readonly unknown[];
        // La misma conexión ve lo que la transacción abierta ya insertó.
        const inside = base.prepare<{ n: number }>("SELECT count(*) AS n FROM events").get()?.n;
        if (marker !== undefined) writeFileSync(marker, JSON.stringify({ sourceId, expectedCursor, cursor, eventsInsideTransaction: inside }));
        process.kill(process.pid, "SIGKILL");
        // Por si la señal tardara en llegar: de aquí no se pasa.
        for (;;);
      }
      return statement.run(params);
    },
  };
}

const db: Db =
  dieAt > 0
    ? new Proxy(base, {
        get(target, property) {
          if (property === "prepare") {
            return (sql: string) => (sql.startsWith("UPDATE event_sources SET cursor") ? watched(target.prepare(sql)) : target.prepare(sql));
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      })
    : base;
const store = new EventStore(db);
const rpc = new FakeEventsRpc({
  oldest: WORKER_CHAIN.oldest,
  latest: WORKER_CHAIN.latest,
  events: syntheticChain(WORKER_CHAIN.oldest, WORKER_CHAIN.latest),
});

// Cuando `commit` vuelve, la página ya está confirmada en disco: se le cuenta al padre.
const commit = store.commit.bind(store);
store.commit = (sourceId, page) => {
  const result = commit(sourceId, page);
  process.send?.({ sourceId, cursor: page.cursor });
  return result;
};

const indexer = new EventIndexer({
  rpc,
  store,
  sources: eventSourcesFor({ pool: POOL, treasury: TREASURY }),
  logger: createLogger("silent"),
});
// Si el padre desaparece, este proceso no se queda huérfano.
process.on("disconnect", () => process.exit(0));

for (;;) {
  const reports = await indexer.tick();
  if (reports.some((r) => r.outcome !== "caught-up" && r.outcome !== "behind")) {
    throw new Error(`el indexador no avanzó: ${JSON.stringify(reports)}`);
  }
  if (reports.every((r) => r.outcome === "caught-up")) {
    // Alcanzó la punta: cierran más ledgers, con sus eventos.
    const from = rpc.latest + 1;
    rpc.close(WORKER_CHAIN.step);
    rpc.chain.push(...syntheticChain(from, rpc.latest));
  }
  // Deja correr el bucle de eventos para que los avisos salgan.
  await new Promise((resolve) => setImmediate(resolve));
}
