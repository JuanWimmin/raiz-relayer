/**
 * Lo que hace el proceso con el diario al arrancar y mientras corre
 * (src/journal/startup.ts): cerrar lo que el anterior dejó a medias, decirlo en
 * el log, y volver a preguntar por el sobre pendiente aunque no llegue nadie.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayerError } from "../../src/errors.js";
import { PENDING_RECHECK_MS, recoverAtStartup, watchPending } from "../../src/journal/startup.js";
import { Journal, type NewJob, encodePayload } from "../../src/journal/store.js";
import { captureLogs } from "../helpers/app.js";
import { fakeClock, freshDatabase } from "../helpers/db.js";
import { FIXTURE_T0 } from "../helpers/fixture.js";

const HASH_A = "a1".repeat(32);
const HASH_B = "b2".repeat(32);
const HASH_C = "c3".repeat(32);
/** Nivel `warn` de pino. */
const LOG_WARN = 40;

const job = (extra: Partial<NewJob> = {}): NewJob => ({
  kind: "faucet",
  scope: "faucet",
  requestHash: "h1",
  payload: encodePayload({ address: "GABC" }),
  ttlMs: 86_400_000,
  ...extra,
});

function setup() {
  const clock = fakeClock(FIXTURE_T0);
  const journal = new Journal(freshDatabase(), { now: clock.now });
  const envelope = (hash: string, sequence: string) => ({
    hash,
    envelopeXdr: `xdr-de-${hash.slice(0, 4)}`,
    sequence,
    maxTime: Math.floor(clock.now() / 1000) + 30,
  });
  return { clock, journal, envelope, logs: captureLogs() };
}

describe("recoverAtStartup", () => {
  it("con el diario vacío, o con todo cerrado, no hay nada que avisar", () => {
    const { journal, envelope, logs } = setup();
    expect(recoverAtStartup(journal, logs.logger)).toEqual({ aborted: 0, completed: 0, pending: undefined });

    const done = journal.forJob(journal.accept(job()));
    done.signed(envelope(HASH_A, "5001"));
    done.settled(HASH_A, { state: "success", ledger: 9 });
    journal.fail(journal.accept(job()), new RelayerError("RPC_UNREACHABLE", "x"));
    expect(recoverAtStartup(journal, logs.logger)).toEqual({ aborted: 0, completed: 0, pending: undefined });
    expect(logs.lines()).toEqual([]);
  });

  it("[TM-DUR-03] cierra lo que el proceso anterior dejó a medias y deja el sobre sin resultado como está; lo dice todo en UN aviso, con el hash y sin el sobre", () => {
    const { journal, envelope, logs } = setup();
    // Aceptada y nada más: se aborta.
    const untouched = journal.accept(job({ idempotencyKey: "k1" }));
    // En revisión desde antes: ni se toca ni se olvida.
    const inReview = journal.accept(job({ idempotencyKey: "k2" }));
    journal.forJob(inReview).signed(envelope(HASH_A, "5001"));
    journal.resolve(HASH_A, { state: "unknown" });
    // Con un sobre sin resultado: se queda en vuelo.
    const flying = journal.accept(job({ idempotencyKey: "k3" }));
    journal.forJob(flying).signed(envelope(HASH_B, "5002"));

    const report = recoverAtStartup(journal, logs.logger);

    expect(report).toMatchObject({ aborted: 1, completed: 0, pending: { jobId: flying, txHash: HASH_B, state: "pending" } });
    expect(journal.get(untouched)).toMatchObject({ state: "aborted", idempotencyKey: null });
    expect(journal.get(inReview)).toMatchObject({ state: "needs_review", idempotencyKey: "k2" });
    expect(journal.get(flying)).toMatchObject({ state: "in_flight", idempotencyKey: "k3" });

    const lines = logs.lines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: LOG_WARN,
      msg: "diario de tareas: el proceso anterior dejó tareas abiertas",
      aborted: 1,
      completed: 0,
      pendingTxHash: HASH_B,
      needsReview: 1,
    });
    expect(logs.text()).not.toContain("xdr-de-");
  });

  it("si lo único que queda es una tarea en revisión, cada arranque lo recuerda", () => {
    const { journal, envelope, logs } = setup();
    journal.forJob(journal.accept(job())).signed(envelope(HASH_C, "5001"));
    journal.resolve(HASH_C, { state: "unknown" });

    expect(recoverAtStartup(journal, logs.logger)).toEqual({ aborted: 0, completed: 0, pending: undefined });
    expect(recoverAtStartup(journal, logs.logger)).toEqual({ aborted: 0, completed: 0, pending: undefined });
    expect(logs.lines()).toMatchObject([
      { level: LOG_WARN, aborted: 0, completed: 0, pendingTxHash: null, needsReview: 1 },
      { level: LOG_WARN, aborted: 0, completed: 0, pendingTxHash: null, needsReview: 1 },
    ]);
  });
});

describe("watchPending", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Deja correr las promesas que ya están listas. */
  const settleMicrotasks = (): Promise<void> => vi.advanceTimersByTimeAsync(0).then(() => undefined);

  it("con `settleNow` pregunta ya, sin esperar a la primera pasada; sin él, espera", async () => {
    vi.useFakeTimers();
    const logs = captureLogs();
    const now = vi.fn(async () => ({ pending: false }));
    const later = vi.fn(async () => ({ pending: false }));

    const first = watchPending({ settlePending: now }, logs.logger, { settleNow: true });
    const second = watchPending({ settlePending: later }, logs.logger);
    await settleMicrotasks();
    expect(now).toHaveBeenCalledTimes(1);
    expect(later).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(PENDING_RECHECK_MS);
    expect(now).toHaveBeenCalledTimes(2);
    expect(later).toHaveBeenCalledTimes(1);
    first.stop();
    second.stop();
  });

  it("vuelve a preguntar cada PENDING_RECHECK_MS hasta que se le para", async () => {
    vi.useFakeTimers();
    const settlePending = vi.fn(async () => ({ pending: true }));
    const watch = watchPending({ settlePending }, captureLogs().logger);

    await vi.advanceTimersByTimeAsync(PENDING_RECHECK_MS - 1);
    expect(settlePending).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settlePending).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3 * PENDING_RECHECK_MS);
    expect(settlePending).toHaveBeenCalledTimes(4);

    watch.stop();
    await vi.advanceTimersByTimeAsync(10 * PENDING_RECHECK_MS);
    expect(settlePending).toHaveBeenCalledTimes(4);
    // Pararlo dos veces no es un error.
    watch.stop();
  });

  it("[TM-DUR-05] nunca lanza: si no se pudo preguntar (un rechazo o un fallo inmediato) lo anota y lo intenta otra vez en la pasada siguiente", async () => {
    vi.useFakeTimers();
    const logs = captureLogs();
    const settlePending = vi
      .fn<() => Promise<{ pending: boolean }>>()
      .mockRejectedValueOnce(new RelayerError("QUEUE_FULL", "El relayer está saturado."))
      .mockImplementationOnce(() => {
        throw new Error("fallo inmediato");
      })
      .mockResolvedValue({ pending: false });

    const watch = watchPending({ settlePending }, logs.logger, { settleNow: true });
    await settleMicrotasks();
    await vi.advanceTimersByTimeAsync(PENDING_RECHECK_MS);
    await vi.advanceTimersByTimeAsync(PENDING_RECHECK_MS);
    watch.stop();

    expect(settlePending).toHaveBeenCalledTimes(3);
    const warnings = logs.lines();
    expect(warnings).toHaveLength(2);
    for (const line of warnings) {
      expect(line).toMatchObject({ level: LOG_WARN, msg: "no se pudo resolver el sobre pendiente; se reintenta en la próxima pasada" });
    }
  });

  it("un servicio que no sabe resolver (los de mentira de otros tests) no rompe nada", async () => {
    vi.useFakeTimers();
    const logs = captureLogs();
    const watch = watchPending({}, logs.logger, { settleNow: true });
    await vi.advanceTimersByTimeAsync(2 * PENDING_RECHECK_MS);
    watch.stop();
    expect(logs.lines()).toEqual([]);
  });

  it("el temporizador no mantiene vivo el proceso: un relayer que se apaga no espera a la siguiente pasada", () => {
    const unref = vi.fn();
    const fakeTimer = { unref } as unknown as ReturnType<typeof setInterval>;
    const spy = vi.spyOn(globalThis, "setInterval").mockReturnValue(fakeTimer);
    const cleared = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
    try {
      const watch = watchPending({ settlePending: async () => ({ pending: false }) }, captureLogs().logger);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[1]).toBe(PENDING_RECHECK_MS);
      expect(unref).toHaveBeenCalledTimes(1);
      watch.stop();
      expect(cleared).toHaveBeenCalledWith(fakeTimer);
    } finally {
      spy.mockRestore();
      cleared.mockRestore();
    }
  });
});
