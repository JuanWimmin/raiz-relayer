/**
 * Invitaciones: los códigos que emite el operador y que una persona canjea por
 * su credencial de residente. Tabla `invites` (migración 0002).
 *
 * Aquí no entra nunca un código. Entra su hash (src/invites/code.ts), que es lo
 * único que se guarda, y de aquí no sale ni eso: lo que se lee de una
 * invitación son sus metadatos.
 *
 * Estados:
 *
 *   issued ──▶ reserved ──▶ redeemed
 *     │  ▲         │
 *     │  └─────────┤   el canje no se aplicó: vuelve a quedar libre…
 *     ▼            ▼
 *   revoked ◀──────┘   …salvo que la revocaran mientras tanto
 *
 *  - `issued`: emitida. Se puede canjear si no venció y la llave que la emitió
 *    sigue activa. "Vencida" no es un estado: lo decide la fecha.
 *  - `reserved`: un canje la tomó para una dirección y su tarea está en el
 *    diario. La reserva y la tarea se escriben en la misma transacción.
 *  - `redeemed`: la credencial se emitió. Guarda la transacción.
 *  - `revoked`: la revocó el operador.
 *
 * Qué pasa con una invitación reservada lo decide su tarea, y se anota en la
 * misma transacción en que la tarea cambia de estado (`onJobClosed`, suscrito
 * al diario): si se aplicó, `redeemed`; si falló de forma definitiva, vuelve a
 * `issued`; si no se pudo saber (`needs_review`), sigue reservada hasta que
 * quien opera cierre la tarea.
 *
 * Revocar una invitación reservada la deja marcada (`revoked_at`), y lo que
 * pasa después depende de hasta dónde llegó su canje. Si todavía no registró
 * ningún sobre firmado, se detiene ahí: la ruta pregunta `haltReason` justo
 * antes de la escritura anticipada, el canje responde INVITE_REVOKED y la
 * invitación queda `revoked`. Una vez firmado el sobre, el canje no se puede
 * cortar —el sobre puede estar ya en la red—: queda `redeemed` si se aplica y
 * `revoked` si no. Mientras tanto ninguna otra dirección puede tomarla.
 *
 * Lo mismo si lo que pasa con el canje en curso es que se retira la llave que
 * emitió la invitación, con una diferencia: si el canje no se aplica, la
 * invitación no queda `revoked` sino `issued`, y se rechaza por su llave
 * (INVITE_ISSUER_RETIRED). En los dos casos la recuperación deja de reenviar
 * por su cuenta el sobre de ese canje (`Journal.guardResend`): solo comprueba
 * si se aplicó, y cuando caduca cierra la tarea.
 */
import { randomBytes } from "node:crypto";
import type { AuditLog } from "../audit/log.js";
import type { Db, Statement } from "../db/open.js";
import { transaction } from "../db/tx.js";
import { RelayerError } from "../errors.js";
import type { Job, StoredError } from "../journal/store.js";

/** Tipo de la tarea de un canje en el diario, y ámbito de su idempotencia. */
export const REDEEM_JOB_KIND = "redeem-invite";
/** Códigos por lote, como mucho. */
export const INVITE_BATCH_MAX = 500;
/** Un código vence entre 5 minutos y 90 días después de emitirse. */
export const INVITE_MIN_LIFETIME_MS = 5 * 60_000;
export const INVITE_MAX_LIFETIME_MS = 90 * 86_400_000;
/**
 * Margen de esos dos límites. El vencimiento lo calcula el CLI con el reloj de
 * la máquina del operador y lo comprueba el relayer con el suyo, un momento
 * después: sin margen, pedir justo 90 días fallaría con un segundo de desfase.
 * Es el mismo margen de reloj que admite la firma del operador.
 */
export const INVITE_CLOCK_TOLERANCE_MS = 120_000;
/** Invitaciones por página al listar, como mucho. */
export const INVITE_LIST_MAX = 500;
/**
 * Más allá de este largo, la lista de ids no se copia al evento de auditoría.
 * No vale para una revocación por `ids` de hasta `INVITE_BATCH_MAX` (lo más que
 * la API admite en una llamada): esa lista se copia siempre, y son unos pocos KB.
 */
const AUDIT_IDS_MAX_CHARS = 2_000;

export type InviteStatus = "issued" | "reserved" | "redeemed" | "revoked";
export const INVITE_STATUSES: readonly InviteStatus[] = ["issued", "reserved", "redeemed", "revoked"];

/** Lo que se sabe de una invitación. Tiempos en milisegundos Unix. */
export interface Invite {
  id: number;
  batchId: string;
  /** Territorio para el que vale (en v1, el id del barrio): 64 caracteres hex. */
  territoryId: string;
  /** Llave del operador que la emitió. */
  issuerKeyId: string;
  /** ¿Esa llave sigue activa? Si no, la invitación ya no se canjea. */
  issuerActive: boolean;
  status: InviteStatus;
  issuedAt: number;
  expiresAt: number;
  /** La tarea del canje, mientras conste en el diario. */
  jobId: number | null;
  /** Para quién se reservó o se canjeó. */
  residentAddress: string | null;
  redeemedAt: number | null;
  txHash: string | null;
  ledger: number | null;
  /** Si no es `null` en una invitación reservada: la revocaron con el canje en curso. */
  revokedAt: number | null;
  revokedBy: string | null;
}

export type InviteRejectionCode =
  | "INVITE_NOT_FOUND"
  | "INVITE_REVOKED"
  | "INVITE_EXPIRED"
  | "INVITE_ISSUER_RETIRED"
  | "INVITE_ALREADY_REDEEMED"
  | "INVITE_IN_USE";

const REJECTION_MESSAGES: Record<InviteRejectionCode, string> = {
  INVITE_NOT_FOUND: "Ese código de invitación no existe. Revisa que esté bien escrito.",
  INVITE_REVOKED: "Este código de invitación fue revocado. Pide uno nuevo a quien te lo dio.",
  INVITE_EXPIRED: "Este código de invitación venció. Pide uno nuevo a quien te lo dio.",
  INVITE_ISSUER_RETIRED:
    "Este código de invitación ya no es válido: se retiró la llave con la que se emitió. Pide uno nuevo a quien te lo dio.",
  INVITE_ALREADY_REDEEMED: "Este código de invitación ya fue canjeado por otra dirección.",
  INVITE_IN_USE:
    "Otra dirección está canjeando este código ahora mismo. Si su canje no se completa, el código vuelve a quedar libre: reintenta en unos minutos.",
};

/** El canje se rechaza por el estado del código (y no por la dirección, la red o un cupo). */
export class InviteRejected extends RelayerError {
  /** La invitación, si el código existe. `null`: ese código no lo emitió nadie. */
  readonly inviteId: number | null;

  constructor(code: InviteRejectionCode, inviteId: number | null) {
    super(code, REJECTION_MESSAGES[code]);
    this.inviteId = inviteId;
  }
}

export interface IssueInput {
  /** Llave del operador que firma la emisión. */
  issuerKeyId: string;
  territoryId: string;
  /** Milisegundos Unix. */
  expiresAt: number;
  /** SHA-256 con prefijo de dominio de cada código (32 bytes). Los códigos no viajan. */
  codeHashes: readonly Uint8Array[];
  requestId?: string | undefined;
}

export interface IssueResult {
  batchId: string;
  count: number;
  /** `true` si ese mismo lote ya estaba emitido: no se escribió nada. */
  replayed: boolean;
}

/** Qué se revoca: unas invitaciones concretas, un lote, todo lo que emitió una llave, o todo lo pendiente. */
export type RevokeSelector = { ids: readonly number[] } | { batchId: string } | { issuerKeyId: string } | { all: true };

export interface RevokeResult {
  /** Estaban libres: quedan revocadas. */
  revoked: number[];
  /** Tenían un canje en curso: quedan marcadas (ver la cabecera). */
  inFlight: number[];
  /** No cambiaron: no existen, ya estaban canjeadas o ya estaban revocadas. Solo con `ids`. */
  unchanged: number[];
}

export interface InviteFilter {
  batchId?: string | undefined;
  issuerKeyId?: string | undefined;
  status?: InviteStatus | undefined;
  /** Solo invitaciones con id mayor que este (para paginar). */
  after?: number | undefined;
  limit?: number | undefined;
}

export interface InviteCounts {
  issued: number;
  reserved: number;
  redeemed: number;
  revoked: number;
  /** De las `issued`, cuántas vencieron ya. */
  expired: number;
}

interface InviteRow {
  id: number;
  batch_id: string;
  territory_id: string;
  issuer_key_id: string;
  issuer_status: string;
  status: InviteStatus;
  issued_at: number;
  expires_at: number;
  job_id: number | null;
  resident_address: string | null;
  redeemed_at: number | null;
  tx_hash: string | null;
  ledger: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
}

function toInvite(r: InviteRow): Invite {
  return {
    id: r.id,
    batchId: r.batch_id,
    territoryId: r.territory_id,
    issuerKeyId: r.issuer_key_id,
    issuerActive: r.issuer_status === "active",
    status: r.status,
    issuedAt: r.issued_at,
    expiresAt: r.expires_at,
    jobId: r.job_id,
    residentAddress: r.resident_address,
    redeemedAt: r.redeemed_at,
    txHash: r.tx_hash,
    ledger: r.ledger,
    revokedAt: r.revoked_at,
    revokedBy: r.revoked_by,
  };
}

/** Todas las columnas menos el hash del código, más el estado de la llave emisora. */
const SELECT_INVITE =
  "SELECT i.id, i.batch_id, i.territory_id, i.issuer_key_id, k.status AS issuer_status, i.status, i.issued_at, i.expires_at, " +
  "i.job_id, i.resident_address, i.redeemed_at, i.tx_hash, i.ledger, i.revoked_at, i.revoked_by " +
  "FROM invites i JOIN operator_keys k ON k.key_id = i.issuer_key_id ";

/** Pendiente de revocar: libre, o reservada y todavía sin marcar. */
const PENDING = "(status = 'issued' OR (status = 'reserved' AND revoked_at IS NULL))";

/** `[3, 4, 5, 9]` → `"3-5,9"`. Los ids de un lote son consecutivos, así que casi siempre cabe en poco. */
export function compactIds(ids: readonly number[]): string {
  const sorted = [...ids].sort((a, b) => a - b);
  const parts: string[] = [];
  let start: number | undefined;
  let prev: number | undefined;
  const flush = (): void => {
    if (start === undefined || prev === undefined) return;
    parts.push(start === prev ? String(start) : `${start}-${prev}`);
  };
  for (const id of sorted) {
    if (prev !== undefined && id === prev) continue;
    if (prev !== undefined && id === prev + 1) {
      prev = id;
      continue;
    }
    flush();
    start = id;
    prev = id;
  }
  flush();
  return parts.join(",");
}

function invalid(field: string, message: string): RelayerError {
  return new RelayerError("VALIDATION_ERROR", `${field}: ${message}`, { field });
}

export class InviteStore {
  /**
   * Canjes rechazados que no dejan evento de auditoría, contados desde que
   * arrancó este proceso: códigos mal formados y códigos que nadie emitió. Solo
   * se cuentan, para que desde fuera no se pueda inflar la auditoría.
   */
  readonly unaudited = { malformed: 0, unknown: 0 };

  private readonly db: Db;
  private readonly now: () => number;
  private readonly audit: AuditLog;

  private readonly qByHash: Statement<InviteRow>;
  private readonly qById: Statement<InviteRow>;
  private readonly qReservedByJob: Statement<InviteRow>;
  private readonly qList: Statement<InviteRow>;
  private readonly qCounts: Statement<{ status: InviteStatus; n: number; expired: number }>;
  private readonly qIssuedHash: Statement<{ batch_id: string; territory_id: string; issuer_key_id: string; expires_at: number }>;
  private readonly qBatchSize: Statement<{ n: number }>;
  private readonly qInsert: Statement;
  private readonly qReserve: Statement;
  private readonly qRedeem: Statement;
  private readonly qRelease: Statement;
  private readonly qRevokeIssued: Statement;
  private readonly qRevokeReserved: Statement;
  private readonly qPendingOfBatch: Statement<{ id: number }>;
  private readonly qPendingOfIssuer: Statement<{ id: number }>;
  private readonly qPendingAll: Statement<{ id: number }>;

  constructor(db: Db, opts: { audit: AuditLog; now?: (() => number) | undefined }) {
    this.db = db;
    this.audit = opts.audit;
    this.now = opts.now ?? Date.now;

    this.qByHash = db.prepare<InviteRow>(`${SELECT_INVITE}WHERE i.code_hash = ?`);
    this.qById = db.prepare<InviteRow>(`${SELECT_INVITE}WHERE i.id = ?`);
    this.qReservedByJob = db.prepare<InviteRow>(`${SELECT_INVITE}WHERE i.job_id = ? AND i.status = 'reserved'`);
    // Filtros opcionales sin armar SQL: un parámetro NULL no filtra.
    this.qList = db.prepare<InviteRow>(
      `${SELECT_INVITE}WHERE (?1 IS NULL OR i.batch_id = ?1) AND (?2 IS NULL OR i.issuer_key_id = ?2) ` +
        "AND (?3 IS NULL OR i.status = ?3) AND i.id > ?4 ORDER BY i.id LIMIT ?5",
    );
    this.qCounts = db.prepare<{ status: InviteStatus; n: number; expired: number }>(
      "SELECT status, count(*) AS n, coalesce(sum(expires_at <= ?3), 0) AS expired FROM invites " +
        "WHERE (?1 IS NULL OR batch_id = ?1) AND (?2 IS NULL OR issuer_key_id = ?2) GROUP BY status",
    );
    this.qIssuedHash = db.prepare("SELECT batch_id, territory_id, issuer_key_id, expires_at FROM invites WHERE code_hash = ?");
    this.qBatchSize = db.prepare<{ n: number }>("SELECT count(*) AS n FROM invites WHERE batch_id = ?");
    this.qInsert = db.prepare(
      "INSERT INTO invites (code_hash, territory_id, issuer_key_id, batch_id, issued_at, expires_at, status) " +
        "VALUES (?, ?, ?, ?, ?, ?, 'issued')",
    );
    // La reserva: una sola sentencia que comprueba y toma. Si dos canjes llegan
    // a la vez, solo uno cambia la fila.
    this.qReserve = db.prepare(
      "UPDATE invites SET status = 'reserved', job_id = ?1, resident_address = ?2 " +
        "WHERE id = ?3 AND status = 'issued' AND expires_at > ?4 " +
        "AND (SELECT status FROM operator_keys WHERE key_id = invites.issuer_key_id) = 'active'",
    );
    this.qRedeem = db.prepare(
      "UPDATE invites SET status = 'redeemed', redeemed_at = ?, tx_hash = ?, ledger = ? WHERE id = ? AND status = 'reserved'",
    );
    this.qRelease = db.prepare(
      "UPDATE invites SET status = CASE WHEN revoked_at IS NULL THEN 'issued' ELSE 'revoked' END, " +
        "job_id = NULL, resident_address = NULL WHERE id = ? AND status = 'reserved'",
    );
    this.qRevokeIssued = db.prepare(
      "UPDATE invites SET status = 'revoked', revoked_at = ?, revoked_by = ? WHERE id = ? AND status = 'issued'",
    );
    this.qRevokeReserved = db.prepare(
      "UPDATE invites SET revoked_at = ?, revoked_by = ? WHERE id = ? AND status = 'reserved' AND revoked_at IS NULL",
    );
    this.qPendingOfBatch = db.prepare<{ id: number }>(`SELECT id FROM invites WHERE batch_id = ? AND ${PENDING} ORDER BY id`);
    this.qPendingOfIssuer = db.prepare<{ id: number }>(`SELECT id FROM invites WHERE issuer_key_id = ? AND ${PENDING} ORDER BY id`);
    this.qPendingAll = db.prepare<{ id: number }>(`SELECT id FROM invites WHERE ${PENDING} ORDER BY id`);
  }

  /** Corre `fn` en una transacción, o dentro de la que ya esté abierta. */
  private unit<T>(fn: () => T): T {
    return this.db.inTransaction ? fn() : transaction(this.db, fn);
  }

  // ─── Lecturas ──────────────────────────────────────────────────────────────

  /** La invitación de ese código, por su hash. */
  findByHash(codeHash: Uint8Array): Invite | undefined {
    const row = this.qByHash.get([codeHash]);
    return row === undefined ? undefined : toInvite(row);
  }

  get(id: number): Invite | undefined {
    const row = this.qById.get([id]);
    return row === undefined ? undefined : toInvite(row);
  }

  /** Metadatos de las invitaciones, por id ascendente. */
  list(filter: InviteFilter = {}): Invite[] {
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), INVITE_LIST_MAX);
    return this.qList
      .all([filter.batchId ?? null, filter.issuerKeyId ?? null, filter.status ?? null, filter.after ?? 0, limit])
      .map(toInvite);
  }

  /** Cuántas hay en cada estado (de un lote, de una llave o de todas). */
  counts(filter: Pick<InviteFilter, "batchId" | "issuerKeyId"> = {}): InviteCounts {
    const counts: InviteCounts = { issued: 0, reserved: 0, redeemed: 0, revoked: 0, expired: 0 };
    for (const row of this.qCounts.all([filter.batchId ?? null, filter.issuerKeyId ?? null, this.now()])) {
      counts[row.status] = row.n;
      if (row.status === "issued") counts.expired = row.expired;
    }
    return counts;
  }

  /**
   * Por qué esa dirección no puede canjear ahora esa invitación. `undefined` si
   * puede, o si la invitación ya es suya (la reservó o la canjeó ella): ahí lo
   * que toca es devolverle su resultado.
   */
  rejection(invite: Invite, address: string, now: number = this.now()): InviteRejected | undefined {
    const mine = invite.residentAddress === address;
    switch (invite.status) {
      case "redeemed":
        return mine ? undefined : new InviteRejected("INVITE_ALREADY_REDEEMED", invite.id);
      case "reserved":
        if (mine) return undefined;
        // Revocada con un canje en curso: para cualquier otra dirección ya no existe.
        return new InviteRejected(invite.revokedAt === null ? "INVITE_IN_USE" : "INVITE_REVOKED", invite.id);
      case "revoked":
        return new InviteRejected("INVITE_REVOKED", invite.id);
      case "issued":
        if (invite.expiresAt <= now) return new InviteRejected("INVITE_EXPIRED", invite.id);
        if (!invite.issuerActive) return new InviteRejected("INVITE_ISSUER_RETIRED", invite.id);
        return undefined;
    }
  }

  // ─── Emisión ───────────────────────────────────────────────────────────────

  /**
   * Emite un lote. Todo o nada: si uno solo de los hashes ya estaba emitido no
   * se emite ninguno (`INVITE_ALREADY_ISSUED`), salvo que sea exactamente el
   * mismo lote otra vez. En ese caso responde lo mismo que la primera vez sin
   * escribir nada: es lo que permite al CLI reintentar una emisión cuya
   * respuesta se perdió, sin haber mostrado todavía ningún código.
   */
  issue(input: IssueInput): IssueResult {
    const hashes = input.codeHashes;
    if (hashes.length < 1 || hashes.length > INVITE_BATCH_MAX) {
      throw invalid("codeHashes", `debe traer entre 1 y ${INVITE_BATCH_MAX} hashes`);
    }
    const distinct = new Set<string>();
    for (const hash of hashes) {
      if (hash.length !== 32) throw invalid("codeHashes", "cada hash debe medir 32 bytes");
      distinct.add(Buffer.from(hash).toString("hex"));
    }
    if (distinct.size !== hashes.length) throw invalid("codeHashes", "trae un hash repetido");

    return this.unit(() => {
      const now = this.now();
      const already = hashes.map((hash) => this.qIssuedHash.get([hash])).filter((row) => row !== undefined);
      const first = already[0];
      if (first !== undefined) {
        const sameBatch =
          already.length === hashes.length &&
          already.every((row) => row.batch_id === first.batch_id) &&
          first.territory_id === input.territoryId &&
          first.issuer_key_id === input.issuerKeyId &&
          first.expires_at === input.expiresAt &&
          this.qBatchSize.get([first.batch_id])?.n === hashes.length;
        if (sameBatch) return { batchId: first.batch_id, count: hashes.length, replayed: true };
        throw new RelayerError(
          "INVITE_ALREADY_ISSUED",
          "Alguno de esos códigos ya estaba emitido. No se emitió ninguno: genera códigos nuevos.",
          { alreadyIssued: already.length },
        );
      }

      const earliest = now + INVITE_MIN_LIFETIME_MS - INVITE_CLOCK_TOLERANCE_MS;
      const latest = now + INVITE_MAX_LIFETIME_MS + INVITE_CLOCK_TOLERANCE_MS;
      if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt < earliest || input.expiresAt > latest) {
        throw invalid("expiresAt", "el vencimiento debe quedar entre 5 minutos y 90 días a partir de ahora");
      }

      const batchId = randomBytes(8).toString("hex");
      let firstId = 0;
      let lastId = 0;
      for (const hash of hashes) {
        lastId = this.qInsert.run([hash, input.territoryId, input.issuerKeyId, batchId, now, input.expiresAt]).lastInsertRowid;
        if (firstId === 0) firstId = lastId;
      }
      this.audit.append({
        kind: "invites.issued",
        actor: `operator:${input.issuerKeyId}`,
        subject: `batch:${batchId}`,
        requestId: input.requestId,
        detail: { count: hashes.length, territoryId: input.territoryId, expiresAt: input.expiresAt, firstId, lastId },
      });
      return { batchId, count: hashes.length, replayed: false };
    });
  }

  // ─── Canje ─────────────────────────────────────────────────────────────────

  /**
   * Toma la invitación para esa dirección y esa tarea. Va DENTRO de la unidad
   * que registra la tarea y consume el cupo: o queda todo, o nada. Si la
   * invitación ya no está libre (otro canje llegó antes, venció, la revocaron,
   * se retiró su llave) lanza el rechazo que corresponde y la unidad se deshace.
   */
  reserve(inviteId: number, jobId: number, address: string, requestId?: string): void {
    if (!this.db.inTransaction) {
      throw new Error("La reserva de una invitación va dentro de la transacción que registra su tarea.");
    }
    const now = this.now();
    if (this.qReserve.run([jobId, address, inviteId, now]).changes !== 1) {
      const current = this.get(inviteId);
      const why = current === undefined ? undefined : this.rejection(current, address, now);
      throw why ?? new InviteRejected("INVITE_IN_USE", inviteId);
    }
    this.audit.append({ kind: "invite.reserved", actor: "client", subject: `invite:${inviteId}`, requestId, detail: { jobId } });
  }

  /**
   * Por qué el canje que corre esa tarea ya no debe seguir: revocaron su
   * invitación con el canje en curso, o se retiró la llave que la emitió.
   * `undefined` si puede seguir, y también si esa tarea no tiene ninguna
   * invitación reservada (no es un canje, o ya se cerró).
   *
   * Lo preguntan los dos sitios donde un canje todavía se puede detener: la
   * ruta, justo antes de registrar un sobre recién firmado, y la recuperación,
   * antes de volver a enviar uno que quedó sin resultado. El vencimiento no
   * cuenta aquí: la invitación se reservó a tiempo.
   */
  haltReason(jobId: number): InviteRejected | undefined {
    const row = this.qReservedByJob.get([jobId]);
    if (row === undefined) return undefined;
    if (row.revoked_at !== null) return new InviteRejected("INVITE_REVOKED", row.id);
    if (row.issuer_status !== "active") return new InviteRejected("INVITE_ISSUER_RETIRED", row.id);
    return undefined;
  }

  /**
   * Deja constancia de un canje rechazado. Si el código existe, un evento de
   * auditoría (sin la dirección que lo intentó); si no, solo se cuenta.
   */
  noteRejection(e: InviteRejected, requestId?: string): void {
    if (e.inviteId === null) {
      this.unaudited.unknown += 1;
      return;
    }
    this.audit.append({
      kind: "invite.rejected",
      actor: "client",
      subject: `invite:${e.inviteId}`,
      requestId,
      detail: { reason: e.code },
    });
  }

  /**
   * La tarea de un canje terminó. Se suscribe al diario (`Journal.subscribe`) y
   * corre dentro de la transacción que cambió el estado de la tarea.
   */
  onJobClosed(job: Job): void {
    if (job.kind !== REDEEM_JOB_KIND) return;
    const row = this.qReservedByJob.get([job.id]);
    if (row === undefined) return;
    const subject = `invite:${row.id}`;

    if (job.state === "succeeded") {
      const result = JSON.parse(job.result ?? "{}") as { txHash?: unknown; ledger?: unknown };
      const txHash = typeof result.txHash === "string" ? result.txHash : null;
      const ledger = typeof result.ledger === "number" && Number.isSafeInteger(result.ledger) ? result.ledger : null;
      /* El Governance de la emisión sale de la carga que escribió la ruta al
       * aceptar la tarea, nunca de la configuración de ahora: una tarea aceptada
       * antes de que la ruta lo guardara queda con `null` (sin atribuir). */
      const input = (JSON.parse(job.payload) as { input?: { contract?: unknown } | null }).input;
      const contract = typeof input?.contract === "string" ? input.contract : null;
      this.qRedeem.run([this.now(), txHash, ledger, row.id]);
      this.audit.append({
        kind: "invite.redeemed",
        actor: "relayer",
        subject,
        detail: { jobId: job.id, address: row.resident_address, txHash, ledger, contract },
      });
      return;
    }
    if (job.state === "failed" || job.state === "aborted") {
      const error = job.error === null ? undefined : (JSON.parse(job.error) as Partial<StoredError>);
      this.qRelease.run([row.id]);
      this.audit.append({
        kind: "invite.released",
        actor: "relayer",
        subject,
        detail: { jobId: job.id, reason: error?.code ?? null, to: row.revoked_at === null ? "issued" : "revoked" },
      });
    }
    // `needs_review`: no se sabe si se aplicó. Sigue reservada.
  }

  // ─── Revocación ────────────────────────────────────────────────────────────

  /** Revoca lo que diga el selector y todavía no esté canjeado. Deja un evento por llamada. */
  revoke(selector: RevokeSelector, by: { keyId: string; requestId?: string | undefined }): RevokeResult {
    return this.unit(() => {
      const now = this.now();
      let ids: number[];
      let how: "ids" | "batch" | "issuer" | "all";
      let subject: string | undefined;
      const detail: Record<string, unknown> = {};
      if ("ids" in selector) {
        how = "ids";
        ids = [...new Set(selector.ids)].sort((a, b) => a - b);
      } else if ("batchId" in selector) {
        how = "batch";
        subject = `batch:${selector.batchId}`;
        ids = this.qPendingOfBatch.all([selector.batchId]).map((row) => row.id);
      } else if ("issuerKeyId" in selector) {
        how = "issuer";
        detail["issuerKeyId"] = selector.issuerKeyId;
        ids = this.qPendingOfIssuer.all([selector.issuerKeyId]).map((row) => row.id);
      } else {
        how = "all";
        ids = this.qPendingAll.all().map((row) => row.id);
      }

      const result: RevokeResult = { revoked: [], inFlight: [], unchanged: [] };
      for (const id of ids) {
        if (this.qRevokeIssued.run([now, by.keyId, id]).changes === 1) result.revoked.push(id);
        else if (this.qRevokeReserved.run([now, by.keyId, id]).changes === 1) result.inFlight.push(id);
        else result.unchanged.push(id);
      }

      const touched = compactIds([...result.revoked, ...result.inFlight]);
      // Quien revoca por `ids` nombra como mucho INVITE_BATCH_MAX por llamada: el evento dice siempre cuáles cambiaron.
      const listed = (how === "ids" && ids.length <= INVITE_BATCH_MAX) || touched.length <= AUDIT_IDS_MAX_CHARS;
      this.audit.append({
        kind: "invites.revoked",
        actor: `operator:${by.keyId}`,
        subject,
        requestId: by.requestId,
        detail: {
          ...detail,
          by: how,
          revoked: result.revoked.length,
          inFlight: result.inFlight.length,
          // Qué invitaciones, en rangos. Si la lista no cabe, queda en cada fila (`revoked_at`, `revoked_by`).
          ids: listed ? touched : null,
        },
      });
      return result;
    });
  }
}
