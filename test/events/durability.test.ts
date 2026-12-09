/**
 * El índice de eventos y un SIGKILL real.
 *
 * Otro proceso indexa sin parar (test/helpers/eventsWorker.ts) y muere sin
 * avisar: una vez lo mata este test en un momento cualquiera, y otras muere en
 * el peor momento posible, con los eventos de una página ya insertados y el
 * cursor todavía sin mover. Lo que tiene que quedar en el archivo: cada página
 * que dijo haber confirmado, y ninguna a medias. Eventos y cursor van en la
 * misma transacción, así que en disco están exactamente los eventos anteriores
 * al cursor guardado.
 */
import { type ChildProcess, fork } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { type Db, openDatabase } from "../../src/db/open.js";
import { parseCursor, scannedThrough } from "../../src/events/cursor.js";
import { EventIndexer, type SourceReport } from "../../src/events/indexer.js";
import { eventSourcesFor } from "../../src/events/sources.js";
import { EventStore } from "../../src/events/store.js";
import { FakeEventsRpc, POOL, SCAN_WINDOW, TREASURY, WORKER_CHAIN, recordingLogger, syntheticChain } from "../helpers/events.js";
import { closing, tmpDir } from "../helpers/tmp.js";

const WORKER = fileURLToPath(new URL("../helpers/eventsWorker.ts", import.meta.url));
const SOURCES = eventSourcesFor({ pool: POOL, treasury: TREASURY });

interface Running {
  worker: ChildProcess;
  exited: Promise<void>;
  /** El último cursor que el proceso dijo haber confirmado, por fuente. */
  acknowledged: Map<number, string>;
  pages: () => number;
  /** Se resuelve cuando lleva `n` páginas confirmadas; se rechaza si el proceso sale antes. */
  afterPages: (n: number) => Promise<void>;
}

function startWorker(file: string, env: Record<string, string> = {}): Running {
  const worker = fork(WORKER, [file], {
    execArgv: ["--import", "tsx"],
    env: { ...process.env, ...env },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const exited = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
  onTestFinished(async () => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    await exited;
  });
  const acknowledged = new Map<number, string>();
  let pages = 0;
  const waiting: { n: number; resolve: () => void }[] = [];
  worker.on("message", (message) => {
    const { sourceId, cursor } = message as { sourceId: number; cursor: string };
    acknowledged.set(sourceId, cursor);
    pages += 1;
    for (const w of waiting) if (pages >= w.n) w.resolve();
  });
  return {
    worker,
    exited,
    acknowledged,
    pages: () => pages,
    afterPages: (n) =>
      new Promise<void>((resolve, reject) => {
        waiting.push({ n, resolve });
        worker.once("error", reject);
        worker.once("exit", (code, signal) => reject(new Error(`el proceso auxiliar salió antes de tiempo (código ${code}, señal ${signal})`)));
      }),
  };
}

const storedIds = (db: Db, sourceId: number): string[] =>
  db
    .prepare<{ id: string }>("SELECT id FROM events WHERE source_id = ? ORDER BY id")
    .all([sourceId])
    .map((row) => row.id);

/**
 * Lo que tiene que cumplir el archivo que dejó el proceso muerto, y lo que hace
 * con él el relayer que arranca después.
 */
async function verifyAndFinish(db: Db, acknowledged: Map<number, string>, context: string): Promise<void> {
  expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  const store = new EventStore(db);

  const afterKill = store.sources();
  expect(afterKill.length, context).toBeGreaterThanOrEqual(1);
  const reached = Math.max(...afterKill.map((source) => (source.cursor === null ? 0 : (parseCursor(source.cursor)?.ledger ?? 0))));
  const chain = syntheticChain(WORKER_CHAIN.oldest, reached);
  for (const source of afterKill) {
    const confirmed = acknowledged.get(source.id);
    const cursor = source.cursor ?? "";
    // Durabilidad: la última página que el proceso muerto dijo haber confirmado está en disco, o una posterior.
    if (confirmed !== undefined) expect(cursor >= confirmed, `${context}: ${source.kind} quedó en ${cursor} y había confirmado ${confirmed}`).toBe(true);
    // Atomicidad: están exactamente los eventos anteriores al cursor guardado. Ni una página sin su cursor, ni un cursor sin su página.
    const expected = chain
      .filter((event) => event.contractId === source.contractId && event.ledger >= source.startLedger && event.id <= cursor)
      .map((event) => event.id)
      .sort();
    expect(storedIds(db, source.id), `${context}: ${source.kind}`).toEqual(expected);
    if (source.cursor !== null) expect(source.lastLedger).toBe(scannedThrough(parseCursor(source.cursor)!));
  }
  expect(store.gapCount()).toBe(0);

  // El relayer que arranca después: el indexador real sobre el mismo archivo, hasta la punta.
  const latest = Math.max(reached, WORKER_CHAIN.latest) + 35_000;
  const rpc = new FakeEventsRpc({ oldest: WORKER_CHAIN.oldest, latest, events: syntheticChain(WORKER_CHAIN.oldest, latest) });
  const indexer = new EventIndexer({ rpc, store, sources: SOURCES, logger: recordingLogger().logger });
  let duplicates = 0;
  let reports: SourceReport[];
  do {
    reports = await indexer.tick();
    duplicates += reports.reduce((sum, r) => sum + r.duplicates, 0);
  } while (reports.some((r) => r.outcome === "behind"));
  expect(reports.map((r) => [r.kind, r.outcome, r.lastLedger])).toEqual([
    ["payment", "caught-up", latest],
    ["execution", "caught-up", latest],
  ]);
  // Siguió desde el cursor: no volvió a recibir nada de lo que ya tenía.
  expect(duplicates, context).toBe(0);
  const final = store.sources();
  expect(final.map((source) => source.startLedger)).toEqual([WORKER_CHAIN.oldest + 120, WORKER_CHAIN.oldest + 120]);
  for (const source of final) {
    const expected = rpc.chain
      .filter((event) => event.contractId === source.contractId && event.ledger >= source.startLedger)
      .map((event) => event.id)
      .sort();
    expect(storedIds(db, source.id), `${context}: ${source.kind} al terminar`).toEqual(expected);
  }
  expect(store.gapCount()).toBe(0);
  expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
}

describe("el índice de eventos y un SIGKILL", () => {
  it("la cadena inventada es la misma se pida entera o por trozos", () => {
    const whole = syntheticChain(1_000, 61_000).map((e) => e.id);
    const pieces = [...syntheticChain(1_000, 5_000), ...syntheticChain(5_001, 5_001), ...syntheticChain(5_002, 40_000), ...syntheticChain(40_001, 61_000)].map((e) => e.id);
    expect(pieces).toHaveLength(whole.length);
    expect([...pieces].sort()).toEqual([...whole].sort());
    // Los ids no se repiten, tampoco entre los dos contratos.
    expect(new Set(whole).size).toBe(whole.length);
    // Y hay ledgers con más eventos de los que caben en una página.
    expect(syntheticChain(5_001, 5_001).length).toBeGreaterThan(200);
  });

  it(
    "[TM-DUR-02] tras un SIGKILL real en mitad de la ingesta, cada página confirmada sigue ahí y ninguna quedó a medias; el que arranca después termina sin repetir ni saltarse nada",
    async () => {
      const file = join(tmpDir(), "relayer.db");
      const running = startWorker(file);

      // Deja que confirme unas cuantas páginas (cuántas, al azar) y lo mata sin avisar, mientras sigue indexando.
      await running.afterPages(3 + Math.floor(Math.random() * 60));
      running.worker.kill("SIGKILL");
      await running.exited;
      // No hubo cierre ordenado: ni `db.close()` ni checkpoint.
      expect(running.worker.exitCode === null || running.worker.exitCode !== 0).toBe(true);

      await verifyAndFinish(closing(openDatabase(file)), running.acknowledged, `muerto tras ${running.pages()} páginas confirmadas`);
    },
    60_000,
  );

  it.each([
    [4, "payment", 1],
    [25, "execution", 2],
  ])(
    "[TM-DUR-02] [TM-EVT-01] si muere con los eventos de la página %i ya insertados y su cursor sin mover (%s), de esa página no queda nada y se vuelve a leer entera",
    async (dieAt, kind, sourceId) => {
      const dir = tmpDir();
      const file = join(dir, "relayer.db");
      const marker = join(dir, "murio-aqui.json");
      const running = startWorker(file, { EVENTS_WORKER_DIE_AT: String(dieAt), EVENTS_WORKER_MARKER: marker });
      await running.exited;
      expect(running.worker.exitCode === null || running.worker.exitCode !== 0).toBe(true);

      // Murió donde tenía que morir: dentro de la transacción de esa página, antes de mover el cursor.
      expect(existsSync(marker), "el proceso auxiliar no llegó a la página en la que debía morir").toBe(true);
      const died = JSON.parse(readFileSync(marker, "utf8")) as { sourceId: number; expectedCursor: string | null; cursor: string; eventsInsideTransaction: number };
      expect(died.sourceId).toBe(sourceId);
      // Como mucho había confirmado las páginas anteriores.
      expect(running.pages()).toBeLessThanOrEqual(dieAt - 1);

      const db = closing(openDatabase(file));
      const source = new EventStore(db).sources().find((s) => s.id === sourceId)!;
      expect(source.kind).toBe(kind);
      // El cursor no se movió...
      expect(source.cursor).toBe(died.expectedCursor);
      // ...y los eventos que esa transacción ya había insertado no están: la página era de las que traen eventos.
      const onDisk = db.prepare<{ n: number }>("SELECT count(*) AS n FROM events").get()!.n;
      expect(died.eventsInsideTransaction).toBeGreaterThan(onDisk);
      const lost = syntheticChain(WORKER_CHAIN.oldest, parseCursor(died.cursor)!.ledger + SCAN_WINDOW).filter(
        (event) => event.contractId === source.contractId && event.id > (died.expectedCursor ?? "") && event.id <= died.cursor,
      );
      expect(lost.length).toBe(died.eventsInsideTransaction - onDisk);
      const stored = new Set(storedIds(db, sourceId));
      expect(lost.some((event) => stored.has(event.id))).toBe(false);

      await verifyAndFinish(db, running.acknowledged, `muerto dentro de la página ${dieAt}`);
    },
    60_000,
  );
});
