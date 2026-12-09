/**
 * Diario de tareas: qué operación se aceptó, qué sobres se firmaron por ella y
 * qué pasó con cada uno. Vive en las tablas `jobs` y `job_attempts`.
 *
 * Extiende a los reinicios la regla de `submit.ts`: NUNCA se construye un
 * segundo sobre mientras el primero pueda aplicarse todavía. Para eso:
 *
 *  - Escritura anticipada. El sobre firmado y su hash quedan en disco ANTES de
 *    salir a la red (`signed`). Si el proceso muere un instante después, el
 *    siguiente sabe qué hash buscar.
 *  - Un solo intento pendiente en toda la base. Lo impone un índice único
 *    (migración 0001), no la buena conducta del código: `signed` falla si hay
 *    otro sobre sin resultado, y entonces ese sobre no se envía.
 *  - Un intento solo deja de estar pendiente con prueba: la red lo aplicó
 *    (`success`, `failed`), lo rechazó en el primer envío (`rejected`) o ya no
 *    puede aplicarse (`expired`). Si no se puede probar nada, queda `unknown` y
 *    la tarea en `needs_review`, que solo cierra una persona.
 *  - "Caducó" lo decide solo la recuperación (src/journal/resolve.ts). El
 *    envío también lo avisa, pero lo deduce de un NOT_FOUND con un cierre
 *    posterior a `maxTime`, sin comprobar que la historia de ese RPC cubra la
 *    vida del sobre: con un nodo recién arrancado, un sobre ya aplicado se
 *    daría por caducado. Ese aviso no se anota; el sobre sigue pendiente, la
 *    tarea no puede firmar otro y la recuperación aplica la regla completa.
 *  - Una tarea solo escribe en el diario mientras su petición la espera. Si la
 *    cola la da por perdida (`JOB_TIMEOUT_MS`), la petición responde y el
 *    trabajo sigue en segundo plano sin dueño: desde ahí (`release`) no firma
 *    nada más, y de lo que avise solo se anota lo que es un hecho de la cadena
 *    (aplicado, con éxito o con fallo). Su "rechazado en el primer envío" ya no
 *    prueba nada, porque la recuperación pudo reenviar ese mismo sobre.
 *
 * Estados de una tarea:
 *   accepted ──▶ in_flight ──▶ succeeded
 *      │             ├───────▶ failed        (la llave de idempotencia se libera)
 *      └─────────────┼───────▶ aborted       (ídem; el relayer se reinició)
 *                    └───────▶ needs_review  (la llave se conserva: falla cerrado)
 *
 * Quien depende del resultado de una tarea (una invitación reservada por un
 * canje, por ejemplo) se suscribe con `subscribe`. Se le avisa cada vez que una
 * tarea termina o pasa a revisión, DENTRO de la transacción que lo anota: lo que
 * escriba queda o no queda junto con ese cambio.
 *
 * Y quien sabe que una tarea ya no debe aplicarse puede vetar que la
 * recuperación reenvíe su sobre (`guardResend`). El diario no decide nada con
 * eso: solo le pasa la pregunta.
 *
 * Todo el acceso es síncrono y con sentencias preparadas. Los métodos que
 * escriben más de una fila lo hacen en una transacción, o se unen a la que ya
 * tenga abierta quien los llama.
 */
import type { Db, Statement } from "../db/open.js";
import { transaction } from "../db/tx.js";
import { type ErrorCode, type ErrorDetails, RelayerError, isRelayerError } from "../errors.js";
import { canonicalJson } from "../idempotency.js";
import type { AttemptJournal } from "../types.js";

export type JobState = "accepted" | "in_flight" | "succeeded" | "failed" | "aborted" | "needs_review";
export type AttemptState = "pending" | "success" | "failed" | "expired" | "rejected" | "unknown";

export interface Job {
  id: number;
  kind: string;
  scope: string;
  /** `null` si la petición no la trajo, o si la tarea falló y la llave se liberó. */
  idempotencyKey: string | null;
  requestHash: string;
  /** JSON canónico: `{ input, extras? }` (ver `encodePayload`). */
  payload: string;
  state: JobState;
  /** JSON del resultado, si terminó bien. */
  result: string | null;
  /** JSON del error (`{ code, message, retryable, details? }`), si no. */
  error: string | null;
  createdAt: number;
  updatedAt: number;
  /**
   * Hasta cuándo responde por su llave y se conserva en el diario. El plazo se
   * cuenta desde que la tarea TERMINA: una que estuvo días en vuelo o en
   * revisión responde todavía durante el plazo entero después de cerrarse.
   * Mientras está abierta vale creación + plazo, y no se usa para nada.
   */
  expiresAt: number;
}

export interface Attempt {
  jobId: number;
  /** Número del intento dentro de la tarea, desde 1. */
  n: number;
  txHash: string;
  envelopeXdr: string;
  /** Número de secuencia del sobre (entero de 64 bits, como texto). */
  sourceSequence: string;
  /** `timeBounds.maxTime` del sobre: SEGUNDOS Unix. */
  maxTime: number;
  state: AttemptState;
  ledger: number | null;
  txResult: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface NewJob {
  kind: string;
  scope: string;
  idempotencyKey?: string | undefined;
  requestHash: string;
  /** Lo que devuelve `encodePayload`. */
  payload: string;
  /** Cuánto tiempo responde la tarea por su llave una vez terminada (`IDEMPOTENCY_TTL_MS`). */
  ttlMs: number;
}

/** Lo que la red dijo de un intento cuando lo resolvió la recuperación (src/journal/resolve.ts). */
export type Resolution =
  | { state: "success"; ledger: number }
  | { state: "failed"; ledger?: number | undefined; txResult: string }
  | { state: "expired" }
  | { state: "unknown" };

export interface StoredError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details?: ErrorDetails;
}

/** El diario de una tarea, para quien la corre (`Journal.forJob`). */
export interface TaskJournal extends AttemptJournal {
  /**
   * La petición que esperaba la tarea ya respondió. Lo que quede corriendo de
   * ella no firma nada más y solo puede anotar hechos de la cadena.
   */
  release(): void;
}

export interface RecoveryReport {
  /** Tareas que no llegaron a firmar nada (o cuyo último sobre ya no puede aplicarse): se abortaron. */
  aborted: number;
  /** Tareas cuyo sobre ya constaba como aplicado: se cerraron con su resultado. */
  completed: number;
  /** El sobre que quedó sin resultado, si lo hay. Lo resuelve la red, no el diario. */
  pending: Attempt | undefined;
}

export interface JobCounts {
  accepted: number;
  inFlight: number;
  needsReview: number;
}

/**
 * Recibe la tarea como quedó: `succeeded`, `failed`, `aborted` o
 * `needs_review`. Corre dentro de la transacción que cambió su estado; si
 * lanza, ese cambio se deshace.
 */
export type JobListener = (job: Job) => void;

/**
 * Decide si un sobre que quedó sin resultado se puede volver a enviar. `false`:
 * lo que su tarea iba a hacer ya no debe hacerse (ver `Journal.guardResend`).
 * Solo lee.
 */
export type ResendGuard = (attempt: Attempt) => boolean;

interface JobRow {
  id: number;
  kind: string;
  scope: string;
  idempotency_key: string | null;
  request_hash: string;
  payload: string;
  state: JobState;
  result: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

interface AttemptRow {
  job_id: number;
  n: number;
  tx_hash: string;
  envelope_xdr: string;
  source_sequence: string;
  max_time: number;
  state: AttemptState;
  ledger: number | null;
  tx_result: string | null;
  created_at: number;
  updated_at: number;
}

function toJob(r: JobRow): Job {
  return {
    id: r.id,
    kind: r.kind,
    scope: r.scope,
    idempotencyKey: r.idempotency_key,
    requestHash: r.request_hash,
    payload: r.payload,
    state: r.state,
    result: r.result,
    error: r.error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    expiresAt: r.expires_at,
  };
}

function toAttempt(r: AttemptRow): Attempt {
  return {
    jobId: r.job_id,
    n: r.n,
    txHash: r.tx_hash,
    envelopeXdr: r.envelope_xdr,
    sourceSequence: r.source_sequence,
    maxTime: r.max_time,
    state: r.state,
    ledger: r.ledger,
    txResult: r.tx_result,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * Lo que se guarda de una tarea: la entrada ya validada y, si los hay, los
 * campos que la respuesta añade a `txHash` y `ledger`. Nunca un código ni un
 * secreto.
 */
export function encodePayload(input: unknown, extras?: Record<string, string>): string {
  return canonicalJson(extras === undefined ? { input } : { input, extras });
}

/** Un número de ledger que se puede guardar y devolver: entero positivo. */
function isLedger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** El resultado de una tarea cuyo sobre se aplicó: los extras guardados más el hash y el ledger. */
function resultOf(job: Job, txHash: string, ledger: number): string {
  const extras = (JSON.parse(job.payload) as { extras?: Record<string, unknown> }).extras ?? {};
  return canonicalJson({ ...extras, txHash, ledger });
}

/** Un error, en la forma en que se guarda y se devuelve. Lo que no es un RelayerError se guarda sin su texto. */
export function toStoredError(e: unknown): StoredError {
  if (isRelayerError(e)) return e.toBody().error;
  return new RelayerError("INTERNAL", "Error interno del relayer.").toBody().error;
}

/** Reconstruye el error guardado en una tarea. */
export function fromStoredError(json: string): RelayerError {
  const e = JSON.parse(json) as StoredError;
  return new RelayerError(e.code, e.message, e.details);
}

/**
 * No se firma: hay otro sobre sin resultado. No salió nada a la red, así que
 * reintentar es seguro.
 */
export function signingBlocked(): RelayerError {
  return new RelayerError(
    "TX_TIMEOUT",
    "El relayer tiene una transacción anterior sin confirmar y no firma otra hasta saber qué pasó con ella. No se envió nada: reintenta en unos segundos.",
    { txHash: null, stage: "pending" },
  );
}

export function restartedError(): RelayerError {
  return new RelayerError(
    "RELAYER_RESTARTED",
    "El relayer se reinició antes de completar esta operación y no quedó ninguna transacción en vuelo. Puedes reintentar.",
  );
}

export function expiredError(txHash: string): RelayerError {
  return new RelayerError(
    "TX_EXPIRED",
    "La transacción caducó sin aplicarse: no se ejecutó nada en la cadena. Puedes reintentar.",
    { txHash },
  );
}

export function failedOnChainError(txHash: string, txResult: string, ledger: number | undefined): RelayerError {
  return new RelayerError("TX_FAILED", `La transacción falló on-chain (${txResult}).`, {
    txResult,
    txHash,
    ...(ledger === undefined ? {} : { ledger }),
  });
}

export function outcomeUnknownError(txHash: string, jobId: number): RelayerError {
  return new RelayerError(
    "TX_OUTCOME_UNKNOWN",
    "No se pudo determinar si la transacción se aplicó. La tiene que revisar quien opera el relayer: no la reintentes.",
    { txHash, jobId },
  );
}

/** La tarea sigue en vuelo: su sobre todavía puede aplicarse. */
export function inFlightError(txHash: string): RelayerError {
  return new RelayerError(
    "TX_TIMEOUT",
    "La transacción fue enviada pero no se confirmó dentro del tiempo del relayer. Puede aplicarse todavía: reintenta con la misma idempotency-key y recibirás lo que pasó en la cadena.",
    { txHash },
  );
}

export class Journal {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly listeners: JobListener[] = [];
  private readonly resendGuards: ResendGuard[] = [];

  private readonly qInsertJob: Statement;
  private readonly qReleaseExpiredKey: Statement;
  private readonly qJobById: Statement<JobRow>;
  private readonly qJobByKey: Statement<JobRow>;
  private readonly qOpenJobs: Statement<JobRow>;
  private readonly qListJobs: Statement<JobRow>;
  private readonly qListJobsByState: Statement<JobRow>;
  private readonly qCounts: Statement<{ state: JobState; n: number }>;
  private readonly qMarkInFlight: Statement;
  private readonly qSucceedJob: Statement;
  private readonly qFailJob: Statement;
  private readonly qReviewJob: Statement;
  private readonly qSettleReviewOk: Statement;
  private readonly qSettleReviewFailed: Statement;
  private readonly qInsertAttempt: Statement;
  private readonly qAttemptsOfJob: Statement<AttemptRow>;
  private readonly qLastAttempt: Statement<AttemptRow>;
  private readonly qAttemptByHash: Statement<AttemptRow>;
  private readonly qPendingAttempt: Statement<AttemptRow>;
  private readonly qSettleAttempt: Statement;
  private readonly qSettleUnknownAttempt: Statement;
  private readonly qPurgeAttempts: Statement;
  private readonly qPurgeJobs: Statement;

  constructor(db: Db, opts: { now?: (() => number) | undefined } = {}) {
    this.db = db;
    this.now = opts.now ?? Date.now;

    this.qInsertJob = db.prepare(
      "INSERT INTO jobs (kind, scope, idempotency_key, request_hash, payload, state, created_at, updated_at, expires_at) " +
        "VALUES (?, ?, ?, ?, ?, 'accepted', ?, ?, ?)",
    );
    this.qReleaseExpiredKey = db.prepare(
      "UPDATE jobs SET idempotency_key = NULL " +
        "WHERE scope = ? AND idempotency_key = ? AND state = 'succeeded' AND expires_at <= ?",
    );
    this.qJobById = db.prepare<JobRow>("SELECT * FROM jobs WHERE id = ?");
    this.qJobByKey = db.prepare<JobRow>("SELECT * FROM jobs WHERE scope = ? AND idempotency_key = ?");
    this.qOpenJobs = db.prepare<JobRow>("SELECT * FROM jobs WHERE state IN ('accepted', 'in_flight') ORDER BY id");
    this.qListJobs = db.prepare<JobRow>("SELECT * FROM jobs ORDER BY id DESC LIMIT ?");
    this.qListJobsByState = db.prepare<JobRow>("SELECT * FROM jobs WHERE state = ? ORDER BY id DESC LIMIT ?");
    this.qCounts = db.prepare<{ state: JobState; n: number }>(
      "SELECT state, count(*) AS n FROM jobs WHERE state IN ('accepted', 'in_flight', 'needs_review') GROUP BY state",
    );
    this.qMarkInFlight = db.prepare("UPDATE jobs SET state = 'in_flight', updated_at = ? WHERE id = ? AND state = 'accepted'");
    this.qSucceedJob = db.prepare(
      "UPDATE jobs SET state = 'succeeded', result = ?1, error = NULL, updated_at = ?2, " +
        "expires_at = ?2 + (expires_at - created_at) WHERE id = ?3 AND state IN ('accepted', 'in_flight')",
    );
    this.qFailJob = db.prepare(
      "UPDATE jobs SET state = ?1, error = ?2, idempotency_key = NULL, updated_at = ?3, " +
        "expires_at = ?3 + (expires_at - created_at) WHERE id = ?4 AND state IN ('accepted', 'in_flight')",
    );
    this.qReviewJob = db.prepare(
      "UPDATE jobs SET state = 'needs_review', error = ?, updated_at = ? WHERE id = ? AND state = 'in_flight'",
    );
    this.qSettleReviewOk = db.prepare(
      "UPDATE jobs SET state = 'succeeded', result = ?1, error = NULL, updated_at = ?2, " +
        "expires_at = ?2 + (expires_at - created_at) WHERE id = ?3 AND state = 'needs_review'",
    );
    this.qSettleReviewFailed = db.prepare(
      "UPDATE jobs SET state = 'failed', error = ?1, idempotency_key = NULL, updated_at = ?2, " +
        "expires_at = ?2 + (expires_at - created_at) WHERE id = ?3 AND state = 'needs_review'",
    );
    this.qInsertAttempt = db.prepare(
      "INSERT INTO job_attempts (job_id, n, tx_hash, envelope_xdr, source_sequence, max_time, state, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
    );
    this.qAttemptsOfJob = db.prepare<AttemptRow>("SELECT * FROM job_attempts WHERE job_id = ? ORDER BY n");
    this.qLastAttempt = db.prepare<AttemptRow>("SELECT * FROM job_attempts WHERE job_id = ? ORDER BY n DESC LIMIT 1");
    this.qAttemptByHash = db.prepare<AttemptRow>("SELECT * FROM job_attempts WHERE tx_hash = ?");
    this.qPendingAttempt = db.prepare<AttemptRow>("SELECT * FROM job_attempts WHERE state = 'pending'");
    this.qSettleAttempt = db.prepare(
      "UPDATE job_attempts SET state = ?, ledger = ?, tx_result = ?, updated_at = ? WHERE tx_hash = ? AND state = 'pending'",
    );
    this.qSettleUnknownAttempt = db.prepare(
      "UPDATE job_attempts SET state = ?, ledger = ?, updated_at = ? WHERE job_id = ? AND state = 'unknown'",
    );
    this.qPurgeAttempts = db.prepare(
      "DELETE FROM job_attempts WHERE job_id IN " +
        "(SELECT id FROM jobs WHERE expires_at <= ? AND state IN ('succeeded', 'failed', 'aborted'))",
    );
    this.qPurgeJobs = db.prepare("DELETE FROM jobs WHERE expires_at <= ? AND state IN ('succeeded', 'failed', 'aborted')");
  }

  /** Corre `fn` en una transacción, o dentro de la que ya esté abierta. */
  private unit<T>(fn: () => T): T {
    return this.db.inTransaction ? fn() : transaction(this.db, fn);
  }

  /** Suscribe a quien quiere enterarse de cada tarea que termina o pasa a revisión (ver `JobListener`). */
  subscribe(listener: JobListener): void {
    this.listeners.push(listener);
  }

  /**
   * Registra a quien puede vetar el REENVÍO de un sobre que quedó sin resultado
   * (la regla 2 de src/journal/resolve.ts). Es para cuando lo que la tarea iba
   * a hacer ya no debe hacerse: el canje de una invitación que revocaron con el
   * sobre ya firmado, por ejemplo. Un veto no asienta nada. El sobre pudo salir
   * a la red antes, así que sigue pendiente, y sin firmarse ningún otro, hasta
   * que haya prueba de qué pasó con él.
   */
  guardResend(guard: ResendGuard): void {
    this.resendGuards.push(guard);
  }

  /** ¿Puede la recuperación volver a enviar ese sobre? No, si alguno de los registrados lo veta. */
  mayResend(attempt: Attempt): boolean {
    return this.resendGuards.every((guard) => guard(attempt));
  }

  /** Avisa de que la tarea cambió de estado. Solo si la sentencia cambió de verdad una fila. */
  private changed(jobId: number, changes: number): void {
    if (changes !== 1 || this.listeners.length === 0) return;
    const job = this.get(jobId);
    if (job === undefined) return;
    for (const listener of this.listeners) listener(job);
  }

  /** Cierra la tarea con su resultado, si seguía abierta. */
  private closeOk(jobId: number, result: string, now: number): void {
    this.changed(jobId, this.qSucceedJob.run([result, now, jobId]).changes);
  }

  // ─── Lecturas ──────────────────────────────────────────────────────────────

  get(id: number): Job | undefined {
    const row = this.qJobById.get([id]);
    return row === undefined ? undefined : toJob(row);
  }

  /**
   * La tarea que responde por esa llave, si la hay. Una tarea terminada deja de
   * responder cuando vence (`expiresAt`); una que sigue abierta o en revisión no
   * vence nunca: mientras no se sepa qué pasó, la llave no se reutiliza.
   */
  findByKey(scope: string, key: string): Job | undefined {
    const row = this.qJobByKey.get([scope, key]);
    if (row === undefined) return undefined;
    if (row.state === "succeeded" && row.expires_at <= this.now()) return undefined;
    return toJob(row);
  }

  attempts(jobId: number): Attempt[] {
    return this.qAttemptsOfJob.all([jobId]).map(toAttempt);
  }

  /** El único sobre sin resultado de toda la base, si lo hay. */
  pendingAttempt(): Attempt | undefined {
    const row = this.qPendingAttempt.get();
    return row === undefined ? undefined : toAttempt(row);
  }

  /** Las tareas más recientes primero. */
  list(opts: { state?: JobState | undefined; limit?: number | undefined } = {}): Job[] {
    const limit = opts.limit ?? 50;
    const rows = opts.state === undefined ? this.qListJobs.all([limit]) : this.qListJobsByState.all([opts.state, limit]);
    return rows.map(toJob);
  }

  /** Tareas abiertas, para `/v1/health`. */
  counts(): JobCounts {
    const counts: JobCounts = { accepted: 0, inFlight: 0, needsReview: 0 };
    for (const row of this.qCounts.all()) {
      if (row.state === "accepted") counts.accepted = row.n;
      else if (row.state === "in_flight") counts.inFlight = row.n;
      else counts.needsReview = row.n;
    }
    return counts;
  }

  // ─── Vida de una tarea ─────────────────────────────────────────────────────

  /**
   * Registra una tarea aceptada y devuelve su id. Se llama dentro de la misma
   * unidad que consume los cupos (`afterPreflight`): o queda todo, o nada.
   */
  accept(task: NewJob): number {
    return this.unit(() => {
      const now = this.now();
      const key = task.idempotencyKey ?? null;
      // Una tarea terminada y ya vencida deja libre su llave para la nueva.
      if (key !== null) this.qReleaseExpiredKey.run([task.scope, key, now]);
      const inserted = this.qInsertJob.run([
        task.kind,
        task.scope,
        key,
        task.requestHash,
        task.payload,
        now,
        now,
        now + task.ttlMs,
      ]);
      return inserted.lastInsertRowid;
    });
  }

  /**
   * El diario de una tarea para quien la corre: los intentos, con la forma que
   * espera `submit.ts`, y `release` para cuando su petición ya respondió. De lo
   * que el envío avisa se anota todo menos "caducó"; después de `release`,
   * tampoco "rechazado", y no se firma nada más (ver la cabecera).
   */
  forJob(jobId: number): TaskJournal {
    let released = false;
    return {
      signed: (a) => {
        if (released) {
          throw new RelayerError("INTERNAL", "La petición de esta tarea ya respondió: no se firma nada más por ella.", { jobId });
        }
        this.signed(jobId, a);
      },
      settled: (hash, o) => {
        if (o.state === "expired") return;
        if (released && o.state === "rejected") return;
        this.settled(jobId, hash, { ...o, state: o.state }, released);
      },
      release: () => {
        released = true;
      },
    };
  }

  /**
   * Escritura anticipada de un sobre firmado. Lanza, y entonces el sobre no se
   * envía, si la tarea ya terminó, si el sobre no caduca, si ya se había
   * registrado ese mismo sobre o si hay otro sin resultado.
   */
  private signed(jobId: number, a: { hash: string; envelopeXdr: string; sequence: string; maxTime: number }): void {
    if (!Number.isSafeInteger(a.maxTime) || a.maxTime <= 0) {
      throw new RelayerError(
        "INTERNAL",
        "El relayer no envía un sobre sin fecha de caducidad: nunca podría probar que ya no puede aplicarse.",
      );
    }
    this.unit(() => {
      const job = this.get(jobId);
      if (job === undefined || (job.state !== "accepted" && job.state !== "in_flight")) {
        throw new RelayerError("INTERNAL", "La tarea ya está cerrada en el diario: no se firma nada más por ella.", {
          jobId,
          state: job?.state ?? "missing",
        });
      }
      // El índice único lo impediría igual; aquí se dice con un error que el cliente entiende.
      if (this.qPendingAttempt.get() !== undefined) throw signingBlocked();
      // Un sobre idéntico a uno ya registrado no se reenvía: el resultado que
      // consta de aquel dejaría de ser cierto.
      if (this.qAttemptByHash.get([a.hash]) !== undefined) {
        throw new RelayerError(
          "TX_TIMEOUT",
          "El sobre reconstruido es idéntico a uno ya registrado y no se reenvía. No se envió nada: reintenta en unos segundos.",
          { txHash: null, stage: "duplicate" },
        );
      }
      const now = this.now();
      const n = (this.qLastAttempt.get([jobId])?.n ?? 0) + 1;
      this.qInsertAttempt.run([jobId, n, a.hash, a.envelopeXdr, a.sequence, a.maxTime, now, now]);
      this.qMarkInFlight.run([now, jobId]);
    });
  }

  /**
   * Resultado definitivo de un intento, visto por `submit.ts`. Con `success` la
   * tarea queda cerrada con su resultado en la misma transacción. Con los demás
   * sigue abierta: quien la corre decide si reconstruye o se rinde, y entonces
   * la cierra (`fail`). Si ya no la corre nadie (`orphan`: su petición ya
   * respondió), un fallo en la cadena la cierra aquí mismo.
   */
  private settled(
    jobId: number,
    hash: string,
    o: { state: "success" | "failed" | "rejected"; ledger?: number | undefined; txResult?: string | undefined },
    orphan: boolean,
  ): void {
    this.unit(() => {
      const row = this.qAttemptByHash.get([hash]);
      if (row === undefined || row.job_id !== jobId) {
        throw new RelayerError("INTERNAL", "Se quiso asentar un sobre que no consta en el diario de esta tarea.", { jobId });
      }
      if (row.state !== "pending") {
        // Ya lo asentó la recuperación con lo mismo que vio la red: nada que hacer.
        if (row.state === o.state) return;
        throw new RelayerError("INTERNAL", "El diario y la red no coinciden sobre el resultado de un sobre.", {
          txHash: hash,
          recorded: row.state,
          reported: o.state,
        });
      }
      // Sin un ledger que se pueda devolver, "se aplicó" no se anota: el sobre
      // sigue pendiente y lo asienta la recuperación.
      const ledger = isLedger(o.ledger) ? o.ledger : undefined;
      if (o.state === "success" && ledger === undefined) {
        throw new RelayerError("INTERNAL", "Un sobre aplicado se asienta con su ledger.", { txHash: hash });
      }
      const now = this.now();
      this.qSettleAttempt.run([o.state, ledger ?? null, o.txResult ?? null, now, hash]);
      if (o.state === "success" && ledger !== undefined) {
        const job = this.get(jobId);
        if (job !== undefined) this.closeOk(jobId, resultOf(job, hash, ledger), now);
      } else if (o.state === "failed" && orphan) {
        this.closeFailed(jobId, "failed", failedOnChainError(hash, o.txResult ?? "txFailed", ledger), now);
      }
    });
  }

  /**
   * Resultado de un intento, decidido por la recuperación cuando ya nadie corre
   * la tarea. Cierra la tarea en la misma transacción: aplicado → `succeeded`;
   * falló en la cadena o caducó → `failed` y la llave se libera; no se pudo
   * probar nada → `needs_review`. Si el intento ya no estaba pendiente no hace
   * nada. Devuelve la tarea como quedó.
   */
  resolve(hash: string, r: Resolution): Job | undefined {
    return this.unit(() => {
      const row = this.qAttemptByHash.get([hash]);
      if (row === undefined) return undefined;
      const jobId = row.job_id;
      if (row.state !== "pending") return this.get(jobId);

      // Sin un ledger que se pueda devolver, "se aplicó" no se anota: el sobre sigue pendiente.
      if (r.state === "success" && !isLedger(r.ledger)) {
        throw new RelayerError("INTERNAL", "Un sobre aplicado se asienta con su ledger.", { txHash: hash });
      }
      const ledger = (r.state === "success" || r.state === "failed") && isLedger(r.ledger) ? r.ledger : undefined;
      const now = this.now();
      const txResult = r.state === "failed" ? r.txResult : r.state === "expired" ? "txTooLate" : null;
      this.qSettleAttempt.run([r.state, ledger ?? null, txResult, now, hash]);

      const job = this.get(jobId);
      if (job !== undefined) {
        switch (r.state) {
          case "success":
            this.closeOk(jobId, resultOf(job, hash, r.ledger), now);
            break;
          case "failed":
            this.closeFailed(jobId, "failed", failedOnChainError(hash, r.txResult, ledger), now);
            break;
          case "expired":
            this.closeFailed(jobId, "failed", expiredError(hash), now);
            break;
          case "unknown":
            this.changed(jobId, this.qReviewJob.run([JSON.stringify(toStoredError(outcomeUnknownError(hash, jobId))), now, jobId]).changes);
            break;
        }
      }
      return this.get(jobId);
    });
  }

  /** La tarea terminó bien. No hace nada si ya estaba cerrada (la cerró `settled` con el mismo resultado). */
  succeed(jobId: number, result: unknown): void {
    this.unit(() => this.closeOk(jobId, canonicalJson(result), this.now()));
  }

  /**
   * La tarea terminó mal y su llave se libera: el cliente puede reintentar.
   * Devuelve `false`, sin tocar nada, si la tarea tiene un sobre sin resultado:
   * mientras pueda aplicarse, la tarea sigue en vuelo.
   */
  fail(jobId: number, error: unknown): boolean {
    return this.unit(() => {
      if (this.qPendingAttempt.get()?.job_id === jobId) return false;
      this.closeFailed(jobId, "failed", error, this.now());
      return true;
    });
  }

  private closeFailed(jobId: number, state: "failed" | "aborted", error: unknown, now: number): void {
    this.changed(jobId, this.qFailJob.run([state, JSON.stringify(toStoredError(error)), now, jobId]).changes);
  }

  // ─── Arranque, operador y limpieza ─────────────────────────────────────────

  /**
   * Lo primero que corre al arrancar, antes de atender a nadie. Ninguna tarea
   * abierta tiene ya quien la corra:
   *  - sin ningún sobre firmado, o con el último ya sin efecto (rechazado,
   *    caducado o fallido): se aborta con RELAYER_RESTARTED y su llave se libera;
   *  - con el último sobre aplicado: se cierra con su resultado;
   *  - con un sobre sin resultado: se deja como está. Qué pasó con él solo lo
   *    sabe la red (src/journal/resolve.ts).
   * Los cupos que consumieron las tareas abortadas no se devuelven.
   */
  recover(): RecoveryReport {
    return this.unit(() => {
      const now = this.now();
      let aborted = 0;
      let completed = 0;
      for (const row of this.qOpenJobs.all()) {
        const last = this.qLastAttempt.get([row.id]);
        if (last?.state === "pending") continue;
        if (last?.state === "success" && last.ledger !== null) {
          this.closeOk(row.id, resultOf(toJob(row), last.tx_hash, last.ledger), now);
          completed += 1;
        } else {
          this.closeFailed(row.id, "aborted", restartedError(), now);
          aborted += 1;
        }
      }
      return { aborted, completed, pending: this.pendingAttempt() };
    });
  }

  /**
   * Cierra a mano una tarea en revisión (`raiz-relayer jobs settle`). Quien
   * opera ya comprobó en un explorador qué pasó con el hash. Devuelve `false`
   * si la tarea no existe o no está en revisión.
   */
  settleByOperator(jobId: number, outcome: { applied: true; ledger: number } | { applied: false }): boolean {
    return this.unit(() => {
      const job = this.get(jobId);
      if (job === undefined || job.state !== "needs_review") return false;
      const attempt = this.qLastAttempt.get([jobId]);
      if (attempt === undefined) return false;
      const now = this.now();
      if (outcome.applied) {
        this.qSettleUnknownAttempt.run(["success", outcome.ledger, now, jobId]);
        this.changed(jobId, this.qSettleReviewOk.run([resultOf(job, attempt.tx_hash, outcome.ledger), now, jobId]).changes);
      } else {
        this.qSettleUnknownAttempt.run(["expired", null, now, jobId]);
        this.changed(
          jobId,
          this.qSettleReviewFailed.run([JSON.stringify(toStoredError(expiredError(attempt.tx_hash))), now, jobId]).changes,
        );
      }
      return true;
    });
  }

  /**
   * Borra las tareas terminadas cuyo plazo ya venció, con sus sobres. Las que
   * siguen abiertas o en revisión no se borran nunca solas. Devuelve cuántas.
   */
  purgeExpired(now: number): number {
    return this.unit(() => {
      this.qPurgeAttempts.run([now]);
      return this.qPurgeJobs.run([now]).changes;
    });
  }
}
