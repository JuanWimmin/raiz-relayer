/**
 * El diario de tareas (src/journal/store.ts): la vida de una tarea y de sus
 * sobres, la llave de idempotencia y lo que queda después de un reinicio.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { openDatabase } from "../../src/db/open.js";
import { RelayerError, isRelayerError } from "../../src/errors.js";
import { Journal, type NewJob, type StoredError, encodePayload } from "../../src/journal/store.js";
import { RateLimiter } from "../../src/rateLimit.js";
import { type RelayerState, memoryState, sqliteState } from "../../src/state.js";
import { fakeClock, freshDatabase } from "../helpers/db.js";
import { FIXTURE_T0 } from "../helpers/fixture.js";
import { closing, tmpDir } from "../helpers/tmp.js";

const HOUR = 3_600_000;
const HASH_A = "a1".repeat(32);
const HASH_B = "b2".repeat(32);
const HASH_C = "c3".repeat(32);
/** `maxTime` de un sobre firmado ahora, con los 30 s por defecto. */
const maxTimeAt = (nowMs: number): number => Math.floor(nowMs / 1000) + 30;

function setup() {
  const clock = fakeClock(FIXTURE_T0);
  const db = freshDatabase();
  const journal = new Journal(db, { now: clock.now });
  return { clock, db, journal };
}

const job = (extra: Partial<NewJob> = {}): NewJob => ({
  kind: "faucet",
  scope: "faucet",
  requestHash: "h1",
  payload: encodePayload({ address: "GABC" }),
  ttlMs: 24 * HOUR,
  ...extra,
});

const envelope = (hash: string, now: number, extra: { sequence?: string; maxTime?: number } = {}) => ({
  hash,
  envelopeXdr: `xdr-de-${hash.slice(0, 4)}`,
  sequence: extra.sequence ?? "5001",
  maxTime: extra.maxTime ?? maxTimeAt(now),
});

const errorOf = (json: string | null | undefined): StoredError => JSON.parse(json ?? "null") as StoredError;

function thrown(fn: () => unknown): RelayerError {
  try {
    fn();
  } catch (e) {
    if (isRelayerError(e)) return e;
    throw e;
  }
  throw new Error("se esperaba un RelayerError y no lanzó");
}

describe("vida de una tarea", () => {
  it("aceptada: queda escrita con su llave, el hash del cuerpo, la entrada y su plazo", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job({ idempotencyKey: "k1", payload: encodePayload({ address: "GABC" }, { method: "payment" }) }));

    expect(journal.get(id)).toEqual({
      id,
      kind: "faucet",
      scope: "faucet",
      idempotencyKey: "k1",
      requestHash: "h1",
      payload: '{"extras":{"method":"payment"},"input":{"address":"GABC"}}',
      state: "accepted",
      result: null,
      error: null,
      createdAt: clock.now(),
      updatedAt: clock.now(),
      expiresAt: clock.now() + 24 * HOUR,
    });
    expect(journal.attempts(id)).toEqual([]);
    expect(journal.pendingAttempt()).toBeUndefined();
  });

  it("[TM-DUR-05] el sobre firmado queda escrito antes de enviarse y la tarea pasa a en vuelo", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job());
    clock.advance(1_000);
    journal.forJob(id).signed(envelope(HASH_A, clock.now()));

    expect(journal.get(id)?.state).toBe("in_flight");
    expect(journal.attempts(id)).toEqual([
      {
        jobId: id,
        n: 1,
        txHash: HASH_A,
        envelopeXdr: "xdr-de-a1a1",
        sourceSequence: "5001",
        maxTime: maxTimeAt(clock.now()),
        state: "pending",
        ledger: null,
        txResult: null,
        createdAt: clock.now(),
        updatedAt: clock.now(),
      },
    ]);
    expect(journal.pendingAttempt()?.txHash).toBe(HASH_A);
  });

  it("[TM-DUR-05] con un sobre sin resultado no se registra otro: ni de la misma tarea ni de otra, y el que lo intenta no envía nada", () => {
    const { clock, journal } = setup();
    const first = journal.accept(job());
    const second = journal.accept(job({ requestHash: "h2" }));
    journal.forJob(first).signed(envelope(HASH_A, clock.now()));

    for (const id of [first, second]) {
      const e = thrown(() => journal.forJob(id).signed(envelope(HASH_B, clock.now(), { sequence: "5002" })));
      // Reintentable, y dice que no salió nada a la red.
      expect(e).toMatchObject({ code: "TX_TIMEOUT", retryable: true, details: { txHash: null, stage: "pending" } });
    }
    expect(journal.attempts(first)).toHaveLength(1);
    expect(journal.attempts(second)).toEqual([]);
    expect(journal.get(second)?.state).toBe("accepted");
  });

  it("[TM-DUR-05] no se registra un sobre sin fecha de caducidad: nunca se podría probar que ya no se aplica", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job());
    for (const maxTime of [Number.POSITIVE_INFINITY, 0, Number.NaN, -5, 1.5]) {
      expect(thrown(() => journal.forJob(id).signed(envelope(HASH_A, clock.now(), { maxTime }))).code).toBe("INTERNAL");
    }
    expect(journal.attempts(id)).toEqual([]);
    expect(journal.get(id)?.state).toBe("accepted");
  });

  it("[TM-DUR-05] un sobre idéntico a uno ya asentado no se registra de nuevo (reenviarlo desmentiría lo asentado)", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job());
    const attempts = journal.forJob(id);
    attempts.signed(envelope(HASH_A, clock.now()));
    attempts.settled(HASH_A, { state: "rejected", txResult: "txBadSeq" });

    const e = thrown(() => attempts.signed(envelope(HASH_A, clock.now())));
    expect(e).toMatchObject({ code: "TX_TIMEOUT", retryable: true, details: { txHash: null, stage: "duplicate" } });
    expect(journal.attempts(id).map((a) => a.state)).toEqual(["rejected"]);
  });

  it("aplicado: el sobre y la tarea se cierran juntos, con el resultado completo", () => {
    const { clock, journal } = setup();
    const id = journal.accept(
      job({ idempotencyKey: "k1", payload: encodePayload({ address: "GABC" }, { amountStroops: "200000000", method: "payment" }) }),
    );
    journal.forJob(id).signed(envelope(HASH_A, clock.now()));
    clock.advance(6_000);
    journal.forJob(id).settled(HASH_A, { state: "success", ledger: 4_365_434 });

    const closed = journal.get(id);
    expect(closed).toMatchObject({ state: "succeeded", error: null, idempotencyKey: "k1", updatedAt: clock.now() });
    expect(JSON.parse(closed?.result ?? "null")).toEqual({
      txHash: HASH_A,
      ledger: 4_365_434,
      amountStroops: "200000000",
      method: "payment",
    });
    expect(journal.attempts(id)[0]).toMatchObject({ state: "success", ledger: 4_365_434, updatedAt: clock.now() });
    expect(journal.pendingAttempt()).toBeUndefined();
    // `succeed` (lo que llama la ruta al terminar) ya no cambia nada.
    journal.succeed(id, { txHash: "otro", ledger: 1 });
    expect(JSON.parse(journal.get(id)?.result ?? "null").txHash).toBe(HASH_A);
  });

  it("[TM-DUR-05] \"caducó\", dicho por el envío, no se anota: el sobre sigue pendiente y la tarea no puede firmar otro", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job({ idempotencyKey: "k1" }));
    const attempts = journal.forJob(id);
    attempts.signed(envelope(HASH_A, clock.now()));
    // Lo que hace submit.ts cuando ve NOT_FOUND con un cierre posterior a maxTime…
    attempts.settled(HASH_A, { state: "expired", txResult: "txTooLate" });

    expect(journal.attempts(id)).toMatchObject([{ state: "pending", txResult: null }]);
    expect(journal.get(id)).toMatchObject({ state: "in_flight", idempotencyKey: "k1" });
    // …y lo que le pasa al sobre con secuencia nueva que intenta después.
    const e = thrown(() => attempts.signed(envelope(HASH_B, clock.now(), { sequence: "5002" })));
    expect(e).toMatchObject({ code: "TX_TIMEOUT", retryable: true, details: { txHash: null, stage: "pending" } });
    expect(journal.fail(id, e)).toBe(false);
    // Solo la recuperación, con su prueba, lo da por caducado.
    expect(journal.resolve(HASH_A, { state: "expired" })).toMatchObject({ state: "failed", idempotencyKey: null });
    // Un aviso tardío del envío sobre un sobre ya asentado tampoco cambia nada, diga lo que diga el diario.
    attempts.settled(HASH_A, { state: "expired" });
    attempts.settled(HASH_C, { state: "expired" });
    expect(journal.attempts(id)).toMatchObject([{ state: "expired" }]);
  });

  it("rechazado o fallido: el sobre se cierra, la tarea sigue abierta y admite un sobre más", () => {
    for (const outcome of [
      { state: "rejected", txResult: "txBadSeq" },
      { state: "failed", ledger: 77, txResult: "txBadSeq" },
    ] as const) {
      const { clock, journal } = setup();
      const id = journal.accept(job());
      const attempts = journal.forJob(id);
      attempts.signed(envelope(HASH_A, clock.now()));
      attempts.settled(HASH_A, outcome);

      expect(journal.get(id)?.state).toBe("in_flight");
      expect(journal.pendingAttempt()).toBeUndefined();
      expect(journal.attempts(id)[0]).toMatchObject({ state: outcome.state, txResult: outcome.txResult });

      attempts.signed(envelope(HASH_B, clock.now(), { sequence: "5002" }));
      expect(journal.attempts(id).map((a) => [a.n, a.state])).toEqual([
        [1, outcome.state],
        [2, "pending"],
      ]);
    }
  });

  it("asentar dos veces lo mismo no cambia nada; asentar algo distinto de lo que consta es un error y no se escribe", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job());
    const attempts = journal.forJob(id);
    attempts.signed(envelope(HASH_A, clock.now()));
    attempts.settled(HASH_A, { state: "rejected", txResult: "txBadSeq" });
    attempts.settled(HASH_A, { state: "rejected", txResult: "txBadSeq" });

    const e = thrown(() => attempts.settled(HASH_A, { state: "success", ledger: 9 }));
    expect(e).toMatchObject({ code: "INTERNAL", details: { recorded: "rejected", reported: "success" } });
    expect(journal.attempts(id)[0]?.state).toBe("rejected");
    expect(journal.get(id)?.state).toBe("in_flight");
  });

  it("no se asienta un sobre que no consta, ni el de otra tarea, ni un aplicado sin ledger", () => {
    const { clock, journal } = setup();
    const mine = journal.accept(job());
    const other = journal.accept(job({ requestHash: "h2" }));
    journal.forJob(mine).signed(envelope(HASH_A, clock.now()));

    expect(thrown(() => journal.forJob(mine).settled(HASH_C, { state: "rejected" })).code).toBe("INTERNAL");
    expect(thrown(() => journal.forJob(other).settled(HASH_A, { state: "rejected" })).code).toBe("INTERNAL");
    expect(thrown(() => journal.forJob(mine).settled(HASH_A, { state: "success" })).code).toBe("INTERNAL");
    expect(journal.pendingAttempt()?.txHash).toBe(HASH_A);
  });

  it("[TM-DUR-05] una tarea con un sobre sin resultado no se puede dar por fallida", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job({ idempotencyKey: "k1" }));
    journal.forJob(id).signed(envelope(HASH_A, clock.now()));

    expect(journal.fail(id, new RelayerError("RPC_UNREACHABLE", "caído"))).toBe(false);
    expect(journal.get(id)).toMatchObject({ state: "in_flight", idempotencyKey: "k1", error: null });
  });

  it("fallo definitivo: la tarea se cierra con su error y la llave queda libre", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job({ idempotencyKey: "k1" }));
    clock.advance(500);
    expect(journal.fail(id, new RelayerError("CONTRACT_ERROR", "el contrato dijo que no", { contractCode: 7 }))).toBe(true);

    const closed = journal.get(id);
    expect(closed).toMatchObject({ state: "failed", idempotencyKey: null, result: null, updatedAt: clock.now() });
    expect(errorOf(closed?.error)).toEqual({
      code: "CONTRACT_ERROR",
      message: "el contrato dijo que no",
      retryable: false,
      details: { contractCode: 7 },
    });
    expect(journal.findByKey("faucet", "k1")).toBeUndefined();
  });

  it("de un error inesperado se guarda que lo hubo, no su texto", () => {
    const { journal } = setup();
    const id = journal.accept(job());
    journal.fail(id, new Error("SQLITE_BUSY mientras se procesaba a Cafe Don Aurelio"));
    expect(errorOf(journal.get(id)?.error)).toEqual({ code: "INTERNAL", message: "Error interno del relayer.", retryable: false });
  });

  it("[TM-DUR-05] cuando la petición ya respondió, lo que siga corriendo de la tarea no firma nada más", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job({ idempotencyKey: "k1" }));
    const task = journal.forJob(id);
    task.release();

    const e = thrown(() => task.signed(envelope(HASH_A, clock.now())));
    expect(e).toMatchObject({ code: "INTERNAL", details: { jobId: id } });
    expect(journal.attempts(id)).toEqual([]);
    expect(journal.get(id)?.state).toBe("accepted");
  });

  it("[TM-DUR-05] cuando la petición ya respondió, un \"rechazado\" tardío no se anota: ese sobre ya pudo reenviarlo la recuperación", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job({ idempotencyKey: "k1" }));
    const task = journal.forJob(id);
    task.signed(envelope(HASH_A, clock.now()));
    task.release();

    task.settled(HASH_A, { state: "rejected", txResult: "txBadSeq" });
    expect(journal.attempts(id)).toMatchObject([{ state: "pending", txResult: null }]);
    expect(journal.get(id)).toMatchObject({ state: "in_flight", idempotencyKey: "k1" });
    // Sigue siendo el sobre pendiente: lo decide la recuperación.
    expect(journal.resolve(HASH_A, { state: "success", ledger: 8 })).toMatchObject({ state: "succeeded" });
    // Y si la recuperación ya lo había asentado, el aviso tardío tampoco es un error.
    task.settled(HASH_A, { state: "rejected", txResult: "txBadSeq" });
    expect(journal.attempts(id)).toMatchObject([{ state: "success", ledger: 8 }]);
  });

  it("[TM-DUR-03] cuando la petición ya respondió, lo que la cadena dice del sobre sí se anota, y la tarea se cierra con ello", () => {
    const { clock, journal } = setup();
    const ok = journal.accept(job({ idempotencyKey: "k1" }));
    const okTask = journal.forJob(ok);
    okTask.signed(envelope(HASH_A, clock.now()));
    okTask.release();
    okTask.settled(HASH_A, { state: "success", ledger: 41 });
    expect(journal.get(ok)).toMatchObject({ state: "succeeded", idempotencyKey: "k1", result: `{"ledger":41,"txHash":"${HASH_A}"}` });

    const failed = journal.accept(job({ idempotencyKey: "k2" }));
    const failedTask = journal.forJob(failed);
    failedTask.signed(envelope(HASH_B, clock.now(), { sequence: "5002" }));
    failedTask.release();
    failedTask.settled(HASH_B, { state: "failed", ledger: 42, txResult: "txFailed" });
    // Nadie más va a cerrarla: se cierra aquí, y la llave queda libre.
    expect(journal.attempts(failed)).toMatchObject([{ state: "failed", ledger: 42, txResult: "txFailed" }]);
    expect(journal.get(failed)).toMatchObject({ state: "failed", idempotencyKey: null });
    expect(errorOf(journal.get(failed)?.error)).toMatchObject({
      code: "TX_FAILED",
      retryable: false,
      details: { txHash: HASH_B, txResult: "txFailed", ledger: 42 },
    });
    expect(journal.counts()).toMatchObject({ inFlight: 0 });
  });

  it("una tarea ya cerrada no admite más sobres, ni cambia de resultado", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job());
    journal.fail(id, new RelayerError("RPC_UNREACHABLE", "caído"));

    const e = thrown(() => journal.forJob(id).signed(envelope(HASH_A, clock.now())));
    expect(e).toMatchObject({ code: "INTERNAL", details: { jobId: id, state: "failed" } });
    expect(thrown(() => journal.forJob(9_999).signed(envelope(HASH_A, clock.now()))).details).toMatchObject({ state: "missing" });
    journal.succeed(id, { txHash: HASH_A, ledger: 1 });
    expect(journal.get(id)).toMatchObject({ state: "failed", result: null });
    expect(journal.pendingAttempt()).toBeUndefined();
  });
});

describe("lo que decide la recuperación", () => {
  function inFlight(extras?: Record<string, string>) {
    const ctx = setup();
    const id = ctx.journal.accept(job({ idempotencyKey: "k1", payload: encodePayload({ address: "GABC" }, extras) }));
    ctx.journal.forJob(id).signed(envelope(HASH_A, ctx.clock.now()));
    ctx.clock.advance(120_000);
    return { ...ctx, id };
  }

  it("aplicado: la tarea se cierra con su resultado y sigue respondiendo por su llave", () => {
    const { journal, id } = inFlight({ method: "payment" });
    const closed = journal.resolve(HASH_A, { state: "success", ledger: 88 });
    expect(closed).toMatchObject({ id, state: "succeeded", idempotencyKey: "k1" });
    expect(JSON.parse(closed?.result ?? "null")).toEqual({ txHash: HASH_A, ledger: 88, method: "payment" });
    expect(journal.attempts(id)[0]).toMatchObject({ state: "success", ledger: 88 });
  });

  it("falló en la cadena: la tarea se cierra con TX_FAILED y la llave queda libre", () => {
    const { journal, id } = inFlight();
    const closed = journal.resolve(HASH_A, { state: "failed", ledger: 89, txResult: "txFailed" });
    expect(closed).toMatchObject({ state: "failed", idempotencyKey: null });
    expect(errorOf(closed?.error)).toMatchObject({
      code: "TX_FAILED",
      retryable: false,
      details: { txHash: HASH_A, txResult: "txFailed", ledger: 89 },
    });
    expect(journal.attempts(id)[0]).toMatchObject({ state: "failed", ledger: 89, txResult: "txFailed" });
  });

  it("caducó: la tarea se cierra con TX_EXPIRED, reintentable, y la llave queda libre", () => {
    const { journal, id } = inFlight();
    const closed = journal.resolve(HASH_A, { state: "expired" });
    expect(closed).toMatchObject({ state: "failed", idempotencyKey: null });
    expect(errorOf(closed?.error)).toMatchObject({ code: "TX_EXPIRED", retryable: true, details: { txHash: HASH_A } });
    expect(journal.attempts(id)[0]).toMatchObject({ state: "expired", txResult: "txTooLate", ledger: null });
  });

  it("[TM-DUR-05] no se pudo probar nada: la tarea queda en revisión, conserva su llave y no bloquea a las demás", () => {
    const { clock, journal, id } = inFlight();
    const closed = journal.resolve(HASH_A, { state: "unknown" });
    expect(closed).toMatchObject({ state: "needs_review", idempotencyKey: "k1", result: null });
    expect(errorOf(closed?.error)).toMatchObject({
      code: "TX_OUTCOME_UNKNOWN",
      retryable: false,
      details: { txHash: HASH_A, jobId: id },
    });
    expect(journal.attempts(id)[0]?.state).toBe("unknown");
    // No se reintenta sola ni se da por fallida…
    expect(journal.fail(id, new RelayerError("RPC_UNREACHABLE", "x"))).toBe(true);
    expect(journal.get(id)?.state).toBe("needs_review");
    expect(thrown(() => journal.forJob(id).signed(envelope(HASH_B, clock.now()))).code).toBe("INTERNAL");
    // …pero su sobre ya no puede aplicarse: otra tarea sí puede firmar.
    const next = journal.accept(job({ requestHash: "h2" }));
    journal.forJob(next).signed(envelope(HASH_B, clock.now(), { sequence: "5002" }));
    expect(journal.pendingAttempt()?.txHash).toBe(HASH_B);
  });

  it("falló en la cadena y no se sabe en qué ledger (lo dijo quien no lo trae): el error se guarda sin él", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job({ idempotencyKey: "k1" }));
    journal.forJob(id).signed(envelope(HASH_A, clock.now()));
    journal.resolve(HASH_A, { state: "failed", txResult: "txFailed" });

    expect(journal.attempts(id)).toMatchObject([{ state: "failed", ledger: null, txResult: "txFailed" }]);
    const stored = errorOf(journal.get(id)?.error);
    expect(stored).toMatchObject({ code: "TX_FAILED", details: { txHash: HASH_A, txResult: "txFailed" } });
    expect(stored.details).not.toHaveProperty("ledger");

    // Lo mismo si lo avisa una tarea cuya petición ya respondió, sin nombre de resultado.
    const orphan = journal.accept(job({ idempotencyKey: "k2" }));
    const task = journal.forJob(orphan);
    task.signed(envelope(HASH_B, clock.now(), { sequence: "5002" }));
    task.release();
    task.settled(HASH_B, { state: "failed" });
    expect(errorOf(journal.get(orphan)?.error)).toMatchObject({ code: "TX_FAILED", details: { txHash: HASH_B, txResult: "txFailed" } });
  });

  it("[TM-DUR-03] \"se aplicó\" no se anota sin un número de ledger que se pueda devolver: el sobre sigue pendiente", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job({ idempotencyKey: "k1" }));
    const task = journal.forJob(id);
    task.signed(envelope(HASH_A, clock.now()));

    for (const ledger of [Number.NaN, 0, -3, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
      expect(() => task.settled(HASH_A, { state: "success", ledger })).toThrow("Un sobre aplicado se asienta con su ledger.");
      expect(() => journal.resolve(HASH_A, { state: "success", ledger })).toThrow("Un sobre aplicado se asienta con su ledger.");
    }
    expect(journal.attempts(id)).toMatchObject([{ state: "pending", ledger: null }]);
    expect(journal.get(id)).toMatchObject({ state: "in_flight", idempotencyKey: "k1", result: null });

    // De un fallo en la cadena, un ledger que no vale simplemente no se guarda.
    journal.resolve(HASH_A, { state: "failed", ledger: Number.NaN, txResult: "txFailed" });
    expect(journal.attempts(id)).toMatchObject([{ state: "failed", ledger: null }]);
    expect(errorOf(journal.get(id)?.error).details).not.toHaveProperty("ledger");
  });

  it("un sobre que ya tiene resultado no se vuelve a decidir; un hash que no consta no hace nada", () => {
    const { journal, id } = inFlight();
    journal.resolve(HASH_A, { state: "success", ledger: 88 });
    expect(journal.resolve(HASH_A, { state: "expired" })).toMatchObject({ id, state: "succeeded" });
    expect(journal.attempts(id)[0]?.state).toBe("success");
    expect(journal.resolve(HASH_C, { state: "expired" })).toBeUndefined();
  });

  it("el reenvío de un sobre pendiente se puede vetar: sin nadie registrado se reenvía, y basta con que lo vete uno", () => {
    const { journal, id } = inFlight();
    const [attempt] = journal.attempts(id);
    if (attempt === undefined) throw new Error("la tarea debería tener su sobre");
    expect(journal.mayResend(attempt)).toBe(true);

    const asked: Array<[number, string]> = [];
    let veto = false;
    journal.guardResend((a) => {
      asked.push([a.jobId, a.txHash]);
      return true;
    });
    journal.guardResend((a) => !(veto && a.jobId === id));
    expect(journal.mayResend(attempt)).toBe(true);
    veto = true;
    expect(journal.mayResend(attempt)).toBe(false);
    expect(asked).toEqual([
      [id, HASH_A],
      [id, HASH_A],
    ]);

    // Vetar no asienta nada: el sobre sigue pendiente y nadie más puede firmar.
    expect(journal.pendingAttempt()).toMatchObject({ txHash: HASH_A, state: "pending" });
    expect(journal.get(id)?.state).toBe("in_flight");
  });
});

describe("llave de idempotencia", () => {
  it("la tarea responde por su llave mientras está abierta y, terminada, hasta que vence su plazo", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job({ idempotencyKey: "k1", ttlMs: HOUR }));
    expect(journal.findByKey("faucet", "k1")?.id).toBe(id);
    expect(journal.findByKey("faucet", "otra")).toBeUndefined();
    // El scope separa las llaves.
    expect(journal.findByKey("mint-resident", "k1")).toBeUndefined();

    journal.forJob(id).signed(envelope(HASH_A, clock.now()));
    journal.forJob(id).settled(HASH_A, { state: "success", ledger: 5 });
    clock.advance(HOUR - 1);
    expect(journal.findByKey("faucet", "k1")?.state).toBe("succeeded");
    clock.advance(1);
    expect(journal.findByKey("faucet", "k1")).toBeUndefined();
  });

  it("vencido el plazo, la misma llave sirve para una tarea nueva", () => {
    const { clock, journal } = setup();
    const old = journal.accept(job({ idempotencyKey: "k1", ttlMs: HOUR }));
    journal.succeed(old, { txHash: HASH_A, ledger: 5 });
    clock.advance(HOUR);

    const fresh = journal.accept(job({ idempotencyKey: "k1", ttlMs: HOUR }));
    expect(fresh).not.toBe(old);
    expect(journal.findByKey("faucet", "k1")?.id).toBe(fresh);
    expect(journal.get(old)).toMatchObject({ state: "succeeded", idempotencyKey: null });
  });

  it("[TM-DUR-03] el plazo se cuenta desde que la tarea termina: resuelta después de días en vuelo, sigue respondiendo el plazo entero", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job({ idempotencyKey: "k1", ttlMs: HOUR }));
    journal.forJob(id).signed(envelope(HASH_A, clock.now()));
    // El relayer estuvo caído tres días; al volver, la red dice que se aplicó.
    clock.advance(3 * 24 * HOUR);
    journal.resolve(HASH_A, { state: "success", ledger: 5 });

    expect(journal.get(id)?.expiresAt).toBe(clock.now() + HOUR);
    clock.advance(HOUR - 1);
    expect(journal.findByKey("faucet", "k1")).toMatchObject({ id, state: "succeeded" });
    expect(journal.purgeExpired(clock.now())).toBe(0);
    clock.advance(1);
    expect(journal.findByKey("faucet", "k1")).toBeUndefined();
    expect(journal.purgeExpired(clock.now())).toBe(1);
  });

  it("[TM-DUR-03] lo mismo al cerrarla a mano, y una tarea fallida se conserva el plazo entero desde que falló", () => {
    const { clock, journal } = setup();
    const reviewed = journal.accept(job({ idempotencyKey: "k1", ttlMs: HOUR }));
    journal.forJob(reviewed).signed(envelope(HASH_A, clock.now()));
    journal.resolve(HASH_A, { state: "unknown" });
    const failed = journal.accept(job({ ttlMs: HOUR }));
    clock.advance(8 * 24 * HOUR);

    journal.settleByOperator(reviewed, { applied: true, ledger: 9 });
    journal.fail(failed, new RelayerError("RPC_UNREACHABLE", "x"));
    expect(journal.get(reviewed)?.expiresAt).toBe(clock.now() + HOUR);
    expect(journal.get(failed)?.expiresAt).toBe(clock.now() + HOUR);
    expect(journal.findByKey("faucet", "k1")).toMatchObject({ id: reviewed, state: "succeeded" });
    expect(journal.purgeExpired(clock.now() + HOUR - 1)).toBe(0);
    expect(journal.purgeExpired(clock.now() + HOUR)).toBe(2);
  });

  it("[TM-DUR-05] una tarea en vuelo o en revisión no vence nunca: su llave no se reutiliza hasta saber qué pasó", () => {
    const { clock, journal } = setup();
    const flying = journal.accept(job({ idempotencyKey: "k-vuelo", ttlMs: HOUR }));
    journal.forJob(flying).signed(envelope(HASH_A, clock.now()));
    clock.advance(30 * 24 * HOUR);
    expect(journal.findByKey("faucet", "k-vuelo")).toMatchObject({ id: flying, state: "in_flight" });
    expect(() => journal.accept(job({ idempotencyKey: "k-vuelo" }))).toThrow(/UNIQUE/);

    journal.resolve(HASH_A, { state: "unknown" });
    clock.advance(30 * 24 * HOUR);
    expect(journal.findByKey("faucet", "k-vuelo")).toMatchObject({ id: flying, state: "needs_review" });
    expect(journal.purgeExpired(clock.now())).toBe(0);
  });

  it("dos tareas sin llave no chocan entre sí", () => {
    const { journal } = setup();
    const a = journal.accept(job());
    const b = journal.accept(job());
    expect(b).toBe(a + 1);
  });
});

describe("al arrancar (recover)", () => {
  it("aborta las tareas que no llegaron a firmar nada: RELAYER_RESTARTED, reintentable, y la llave queda libre", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job({ idempotencyKey: "k1" }));
    clock.advance(60_000);

    expect(journal.recover()).toEqual({ aborted: 1, completed: 0, pending: undefined });
    const closed = journal.get(id);
    expect(closed).toMatchObject({ state: "aborted", idempotencyKey: null, updatedAt: clock.now() });
    expect(errorOf(closed?.error)).toMatchObject({ code: "RELAYER_RESTARTED", retryable: true });
    // Correrlo otra vez no cambia nada.
    expect(journal.recover()).toEqual({ aborted: 0, completed: 0, pending: undefined });
  });

  it("[TM-DUR-05] deja como está la tarea con un sobre sin resultado, y dice cuál es", () => {
    const { clock, journal } = setup();
    const id = journal.accept(job({ idempotencyKey: "k1" }));
    journal.forJob(id).signed(envelope(HASH_A, clock.now()));

    const report = journal.recover();
    expect(report).toMatchObject({ aborted: 0, completed: 0, pending: { jobId: id, txHash: HASH_A, state: "pending" } });
    expect(journal.get(id)).toMatchObject({ state: "in_flight", idempotencyKey: "k1" });
  });

  it("aborta la tarea cuyo último sobre ya no puede tener efecto (rechazado o fallido)", () => {
    for (const outcome of [{ state: "rejected" }, { state: "failed", ledger: 3 }] as const) {
      const { clock, journal } = setup();
      const id = journal.accept(job());
      journal.forJob(id).signed(envelope(HASH_A, clock.now()));
      journal.forJob(id).settled(HASH_A, outcome);

      expect(journal.recover()).toEqual({ aborted: 1, completed: 0, pending: undefined });
      expect(errorOf(journal.get(id)?.error).code).toBe("RELAYER_RESTARTED");
    }
  });

  it("cierra con su resultado la tarea cuyo sobre ya constaba como aplicado", () => {
    const { clock, db, journal } = setup();
    const id = journal.accept(job({ idempotencyKey: "k1" }));
    journal.forJob(id).signed(envelope(HASH_A, clock.now()));
    // Estado que el código no deja a medias (los dos cambios van en una
    // transacción); se fuerza para comprobar que el arranque lo sabría cerrar.
    db.prepare("UPDATE job_attempts SET state = 'success', ledger = 42 WHERE tx_hash = ?").run([HASH_A]);

    expect(journal.recover()).toEqual({ aborted: 0, completed: 1, pending: undefined });
    expect(journal.get(id)).toMatchObject({ state: "succeeded", idempotencyKey: "k1" });
    expect(JSON.parse(journal.get(id)?.result ?? "null")).toEqual({ txHash: HASH_A, ledger: 42 });
  });

  it("no toca las tareas ya cerradas ni las que están en revisión", () => {
    const { clock, journal } = setup();
    const done = journal.accept(job({ idempotencyKey: "k-ok" }));
    journal.succeed(done, { txHash: HASH_B, ledger: 1 });
    const review = journal.accept(job({ idempotencyKey: "k-rev" }));
    journal.forJob(review).signed(envelope(HASH_A, clock.now()));
    journal.resolve(HASH_A, { state: "unknown" });

    expect(journal.recover()).toEqual({ aborted: 0, completed: 0, pending: undefined });
    expect(journal.get(done)?.state).toBe("succeeded");
    expect(journal.get(review)?.state).toBe("needs_review");
  });
});

describe("cierre a mano y limpieza", () => {
  function inReview() {
    const ctx = setup();
    const id = ctx.journal.accept(job({ idempotencyKey: "k1", payload: encodePayload({ address: "GABC" }, { method: "payment" }) }));
    ctx.journal.forJob(id).signed(envelope(HASH_A, ctx.clock.now()));
    ctx.journal.resolve(HASH_A, { state: "unknown" });
    return { ...ctx, id };
  }

  it("quien opera confirma que SÍ se aplicó: la tarea queda con su resultado y responde por su llave", () => {
    const { journal, id } = inReview();
    expect(journal.settleByOperator(id, { applied: true, ledger: 4_400_000 })).toBe(true);
    const closed = journal.get(id);
    expect(closed).toMatchObject({ state: "succeeded", error: null, idempotencyKey: "k1" });
    expect(JSON.parse(closed?.result ?? "null")).toEqual({ txHash: HASH_A, ledger: 4_400_000, method: "payment" });
    expect(journal.attempts(id)[0]).toMatchObject({ state: "success", ledger: 4_400_000 });
  });

  it("quien opera confirma que NO se aplicó: la tarea queda fallida y la llave libre", () => {
    const { journal, id } = inReview();
    expect(journal.settleByOperator(id, { applied: false })).toBe(true);
    expect(journal.get(id)).toMatchObject({ state: "failed", idempotencyKey: null });
    expect(errorOf(journal.get(id)?.error).code).toBe("TX_EXPIRED");
    expect(journal.attempts(id)[0]?.state).toBe("expired");
  });

  it("solo se cierran a mano las tareas en revisión", () => {
    const { clock, journal } = setup();
    const flying = journal.accept(job());
    journal.forJob(flying).signed(envelope(HASH_A, clock.now()));
    expect(journal.settleByOperator(flying, { applied: false })).toBe(false);
    expect(journal.settleByOperator(9_999, { applied: false })).toBe(false);
    expect(journal.get(flying)?.state).toBe("in_flight");
    expect(journal.pendingAttempt()?.txHash).toBe(HASH_A);
  });

  it("la purga borra las tareas terminadas y vencidas con sus sobres, y nada más", () => {
    const { clock, journal } = setup();
    const ok = journal.accept(job({ idempotencyKey: "k-ok", ttlMs: HOUR }));
    journal.forJob(ok).signed(envelope(HASH_A, clock.now()));
    journal.forJob(ok).settled(HASH_A, { state: "success", ledger: 5 });
    const failed = journal.accept(job({ ttlMs: HOUR }));
    journal.fail(failed, new RelayerError("RPC_UNREACHABLE", "x"));
    const recent = journal.accept(job({ ttlMs: 2 * HOUR }));
    journal.succeed(recent, { txHash: HASH_C, ledger: 1 });
    const flying = journal.accept(job({ ttlMs: HOUR }));
    journal.forJob(flying).signed(envelope(HASH_B, clock.now(), { sequence: "5002" }));

    expect(journal.purgeExpired(clock.now() + HOUR - 1)).toBe(0);
    expect(journal.purgeExpired(clock.now() + HOUR)).toBe(2);
    expect(journal.get(ok)).toBeUndefined();
    expect(journal.attempts(ok)).toEqual([]);
    expect(journal.get(failed)).toBeUndefined();
    expect(journal.get(recent)?.state).toBe("succeeded");
    expect(journal.get(flying)?.state).toBe("in_flight");
    expect(journal.attempts(flying)).toHaveLength(1);
  });

  it("un id de tarea no se reutiliza después de purgar", () => {
    const { clock, journal } = setup();
    const first = journal.accept(job({ ttlMs: HOUR }));
    journal.fail(first, new RelayerError("RPC_UNREACHABLE", "x"));
    expect(journal.purgeExpired(clock.now() + HOUR)).toBe(1);
    expect(journal.accept(job())).toBe(first + 1);
  });

  it("cuenta las tareas abiertas y lista las más recientes primero", () => {
    const { clock, journal } = setup();
    expect(journal.counts()).toEqual({ accepted: 0, inFlight: 0, needsReview: 0 });
    const a = journal.accept(job());
    const b = journal.accept(job());
    journal.forJob(b).signed(envelope(HASH_A, clock.now()));
    journal.resolve(HASH_A, { state: "unknown" });
    const c = journal.accept(job());
    journal.forJob(c).signed(envelope(HASH_B, clock.now(), { sequence: "5002" }));
    const d = journal.accept(job());
    journal.succeed(d, { txHash: HASH_C, ledger: 1 });

    expect(journal.counts()).toEqual({ accepted: 1, inFlight: 1, needsReview: 1 });
    expect(journal.list().map((j) => j.id)).toEqual([d, c, b, a]);
    expect(journal.list({ limit: 2 }).map((j) => j.id)).toEqual([d, c]);
    expect(journal.list({ state: "needs_review" }).map((j) => j.id)).toEqual([b]);
  });
});

describe("junto con los cupos y en disco", () => {
  const states: Array<[string, () => RelayerState]> = [
    ["memoria", () => memoryState()],
    ["SQLite", () => sqliteState(freshDatabase())],
  ];

  it.each(states)("[TM-DUR-02] (%s) registrar la tarea y consumir el cupo es una sola unidad: si una parte falla, no queda la otra", (_name, make) => {
    const state = make();
    const limiter = new RateLimiter({ store: state.quotas, now: () => FIXTURE_T0 });
    const consume = () => limiter.consume("faucet:day", "global", 5, HOUR);

    // Falla el registro (la llave ya está tomada por una tarea abierta): el cupo no se consume.
    state.journal.accept(job({ idempotencyKey: "k1" }));
    expect(() =>
      state.atomic(() => {
        consume();
        state.journal.accept(job({ idempotencyKey: "k1" }));
      }),
    ).toThrow(/UNIQUE/);
    expect(limiter.snapshot("faucet:day", "global", 5, HOUR).used).toBe(0);

    // Falla algo después de registrar: la tarea tampoco queda.
    expect(() =>
      state.atomic(() => {
        consume();
        state.journal.accept(job({ idempotencyKey: "k2" }));
        throw new Error("a medias");
      }),
    ).toThrow("a medias");
    expect(state.journal.findByKey("faucet", "k2")).toBeUndefined();
    expect(limiter.snapshot("faucet:day", "global", 5, HOUR).used).toBe(0);

    // Sin fallos quedan las dos cosas.
    state.atomic(() => {
      consume();
      state.journal.accept(job({ idempotencyKey: "k3" }));
    });
    expect(state.journal.findByKey("faucet", "k3")?.state).toBe("accepted");
    expect(limiter.snapshot("faucet:day", "global", 5, HOUR).used).toBe(1);
  });

  it.each(states)("(%s) una unidad dentro de otra es la misma unidad: si la de fuera falla, lo de dentro tampoco queda", (_name, make) => {
    const state = make();
    const limiter = new RateLimiter({ store: state.quotas, now: () => FIXTURE_T0 });

    expect(() =>
      state.atomic(() => {
        const id = state.atomic(() => {
          limiter.consume("faucet:day", "global", 5, HOUR);
          return state.journal.accept(job({ idempotencyKey: "k1" }));
        });
        expect(state.journal.get(id)?.state).toBe("accepted");
        throw new Error("falla la de fuera");
      }),
    ).toThrow("falla la de fuera");
    expect(state.journal.findByKey("faucet", "k1")).toBeUndefined();
    expect(limiter.snapshot("faucet:day", "global", 5, HOUR).used).toBe(0);

    // Y si nada falla, queda todo.
    const kept = state.atomic(() => state.atomic(() => state.journal.accept(job({ idempotencyKey: "k2" }))));
    expect(state.journal.findByKey("faucet", "k2")?.id).toBe(kept);
  });

  it("[TM-DUR-02] lo escrito sigue ahí al cerrar y volver a abrir la base", () => {
    const file = join(tmpDir(), "relayer.db");
    const first = openDatabase(file);
    migrate(first);
    const before = new Journal(first, { now: () => FIXTURE_T0 });
    const done = before.accept(job({ idempotencyKey: "k-ok" }));
    before.forJob(done).signed(envelope(HASH_A, FIXTURE_T0));
    before.forJob(done).settled(HASH_A, { state: "success", ledger: 5 });
    const flying = before.accept(job({ idempotencyKey: "k-vuelo" }));
    before.forJob(flying).signed(envelope(HASH_B, FIXTURE_T0, { sequence: "5002" }));
    first.close();

    const after = new Journal(closing(openDatabase(file)), { now: () => FIXTURE_T0 + 60_000 });
    expect(after.findByKey("faucet", "k-ok")).toMatchObject({ id: done, state: "succeeded" });
    expect(after.findByKey("faucet", "k-vuelo")).toMatchObject({ id: flying, state: "in_flight" });
    expect(after.pendingAttempt()).toMatchObject({ jobId: flying, txHash: HASH_B, envelopeXdr: "xdr-de-b2b2", sourceSequence: "5002" });
  });
});
