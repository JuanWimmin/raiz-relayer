/**
 * Los sobres que cobró este relayer, con qué transacción, y lo que pasó con los
 * intentos de cobrar cada llave.
 *
 * Un cobro es una tarea del diario, y el diario borra las suyas pasado
 * IDEMPOTENCY_TTL_MS. El mismo sobre tiene que devolver siempre el mismo
 * resultado, así que el resultado se queda aquí. Que un sobre esté pagado lo
 * dice la cadena; esto solo añade la transacción.
 */
import type { Db, Statement } from "../db/open.js";
import { type Job, encodePayload } from "../journal/store.js";
import type { SubmitResult } from "../types.js";

/** Tipo de la tarea de un cobro en el diario, y ámbito de su idempotencia. Su llave es el digest del sobre. */
export const REDEEM_JOB_KIND = "pocket_redeem";

/** La entrada de la tarea de un cobro: qué llave de qué bolsillo gasta. */
export interface RedeemTarget {
  readonly contract: string;
  readonly pocketId: string;
  readonly keyIndex: number;
}

/** Lo que recuerda el diario de las transacciones que este relayer mandó para una llave. */
export interface RedeemHistory {
  /** El ledger de la última que entró en uno, bien o mal. 0 si no hay ninguna. */
  readonly lastLedger: number;
  /** Cuántas fallaron en la cadena. Cada una costó una comisión y dejó la llave como estaba. */
  readonly failures: number;
  /** Cuándo olvida el diario la primera de las que fallaron (ms Unix). */
  readonly forgottenAt: number;
}

export class SettlementStore {
  private readonly now: () => number;
  private readonly select: Statement<SubmitResult>;
  private readonly insert: Statement;
  private readonly selectHistory: Statement<RedeemHistory>;

  constructor(db: Db, opts: { now?: (() => number) | undefined } = {}) {
    this.now = opts.now ?? Date.now;
    this.select = db.prepare<SubmitResult>("SELECT tx_hash AS txHash, ledger FROM pocket_settlements WHERE digest = ?");
    // `DO NOTHING`: un fallo aquí dejaría sin cerrar la tarea, y con ella parado al relayer entero.
    this.insert = db.prepare("INSERT INTO pocket_settlements (digest, tx_hash, ledger, settled_at) VALUES (?, ?, ?, ?) ON CONFLICT (digest) DO NOTHING");
    this.selectHistory = db.prepare<RedeemHistory>(
      "SELECT coalesce(max(a.ledger), 0) AS lastLedger, count(*) FILTER (WHERE a.state = 'failed') AS failures, " +
        "coalesce(min(j.expires_at) FILTER (WHERE a.state = 'failed'), 0) AS forgottenAt " +
        "FROM jobs j JOIN job_attempts a ON a.job_id = j.id " +
        `WHERE j.kind = '${REDEEM_JOB_KIND}' AND j.payload = ? AND j.expires_at > ?`,
    );
  }

  /** Con qué transacción cobró este relayer ese sobre. `undefined` si no lo cobró él. */
  find(digest: string): SubmitResult | undefined {
    return this.select.get([digest]);
  }

  historyOf(target: RedeemTarget): RedeemHistory {
    return this.selectHistory.get([encodePayload(target), this.now()]) as RedeemHistory;
  }

  /** Suscrito al diario (src/state.ts): corre dentro de la transacción en que la tarea cambia de estado. */
  onJobClosed(job: Job): void {
    if (job.kind !== REDEEM_JOB_KIND || job.state !== "succeeded") return;
    const { txHash, ledger } = JSON.parse(job.result as string) as SubmitResult;
    this.insert.run([job.idempotencyKey, txHash, ledger, this.now()]);
  }
}
