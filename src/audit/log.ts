/**
 * Registro de auditoría: quién emitió, revocó o canjeó qué, y cuándo.
 *
 * Vive en la tabla `audit_events` (migración 0002), que solo admite
 * inserciones: dos triggers abortan cualquier UPDATE o DELETE. Además cada fila
 * encadena la anterior:
 *
 *   hash = SHA-256(prev_hash || JSON canónico de la fila)
 *
 * donde la fila es `{ actor, at, detail, id, kind, requestId, subject }` y el
 * `prev_hash` de la primera son 32 bytes a cero. La tabla íntegra es exactamente
 * los eventos 1 a n, cada uno encadenado con el anterior: `verify()` recorre la
 * cadena, se detiene en la primera fila que no cuadra y falla también si la
 * tabla tiene una fila que no está en ella (un id menor que 1).
 *
 * Qué prueba la cadena y qué no. Quien altera una fila, o quita una de en
 * medio, rompe la cadena de ahí en adelante, y `verify()` lo dice. Pero quien
 * puede escribir en el archivo de la base puede quitar los triggers y recalcular
 * todos los hashes, o recortar las últimas filas: eso solo se detecta
 * comparando con un punto de control guardado FUERA de la base. Para eso
 * `/v1/health` publica el número de eventos y el hash de la cabeza, y `verify`
 * acepta un punto de control anterior.
 *
 * El sujeto de un evento es el id de una invitación, de un lote, de una llave,
 * de una tarea o de un territorio, o la dirección de un comercio o de una
 * credencial de v2. Aquí no entra nunca un código de invitación, ni su hash; ni
 * el nombre ni las coordenadas de un comercio (TM-V2-02).
 */
import { createHash } from "node:crypto";
import type { Db, Statement } from "../db/open.js";
import { transaction } from "../db/tx.js";
import { canonicalJson } from "../idempotency.js";

export type AuditKind =
  | "operator_key.added"
  | "operator_key.retired"
  | "operator.rejected"
  | "invites.issued"
  | "invites.revoked"
  | "invite.reserved"
  | "invite.redeemed"
  | "invite.released"
  | "invite.rejected"
  // Comercios con el esquema 2 (R3): el registro aceptado (sin el nombre ni las coordenadas) y la baja que pide el operador.
  | "merchant.registration_accepted"
  | "merchant.deregistration_accepted"
  | "job.settled"
  | "territory.registration_accepted"
  | "credential.revocation_accepted"
  | "credential.revoked";

export type AuditDetail = Record<string, unknown>;

export interface NewAuditEvent {
  kind: AuditKind;
  /** Quién: `operator:<id de llave>`, `client` (una petición pública) o `relayer` (el propio servicio). */
  actor: string;
  /** Sobre qué: `invite:<id>`, `batch:<id>`, `key:<id de llave>`, `job:<id>`, `territory:<id en hex>`, `merchant:<dirección>` o `credential:<dirección G… o C…>`. */
  subject?: string | undefined;
  /** El id de la petición HTTP, para cruzarlo con los logs. */
  requestId?: string | undefined;
  detail?: AuditDetail | undefined;
}

export interface AuditEvent {
  id: number;
  at: number;
  kind: string;
  actor: string;
  subject: string | null;
  requestId: string | null;
  detail: AuditDetail;
  /** Hash de la fila anterior, en hexadecimal. */
  prevHash: string;
  /** Hash de esta fila, en hexadecimal. */
  hash: string;
}

export interface AuditHead {
  /** Número de eventos. */
  count: number;
  /** Hash del último, en hexadecimal; `null` si no hay ninguno. */
  head: string | null;
}

export type AuditVerification =
  | { ok: true; count: number; head: string | null }
  | {
      ok: false;
      /** Eventos seguidos que sí cuadraban, contados desde el 1. */
      verified: number;
      /**
       * El id de la fila donde se rompe la cadena, o de la que está fuera de ella;
       * `null` si lo que falla es el punto de control. Es un `bigint` solo cuando
       * no cabe exacto en un número, cosa que el relayer no escribe nunca.
       */
      brokenAt: number | bigint | null;
      reason: string;
    };

interface AuditRow {
  id: number;
  at: number;
  kind: string;
  actor: string;
  subject: string | null;
  request_id: string | null;
  detail: string;
  prev_hash: Uint8Array;
  hash: Uint8Array;
}

/**
 * Una fila como la lee `verify()`: con `id` y `at` en texto. `node:sqlite` no
 * devuelve un entero que no cabe en un número de JavaScript: lanza. Leídos como
 * texto, una fila plantada con un id o una fecha así se nombra como cualquier
 * otra que no cuadra, en vez de cortar la verificación con un error.
 */
interface ChainRow {
  id_text: string;
  at_text: string;
  kind: string;
  actor: string;
  subject: string | null;
  request_id: string | null;
  detail: string;
  prev_hash: Uint8Array;
  hash: Uint8Array;
}

/** `prev_hash` de la primera fila. */
export const AUDIT_GENESIS = Buffer.alloc(32);

const VERIFY_PAGE = 500;

/** El hash de una fila, dado el de la anterior. `detail` es el texto tal como se guarda. */
export function auditRowHash(
  prevHash: Uint8Array,
  row: { id: number; at: number; kind: string; actor: string; subject: string | null; requestId: string | null; detail: string },
): Buffer {
  const canonical = canonicalJson({
    id: row.id,
    at: row.at,
    kind: row.kind,
    actor: row.actor,
    subject: row.subject,
    requestId: row.requestId,
    detail: row.detail,
  });
  return createHash("sha256").update(prevHash).update(canonical, "utf8").digest();
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** El id de una fila leído como texto: un número si cabe exacto y, si no, un `bigint`, para nombrarlo sin redondear. */
function exactId(text: string): number | bigint {
  const id = Number(text);
  return Number.isSafeInteger(id) ? id : BigInt(text);
}

function toEvent(row: AuditRow): AuditEvent {
  return {
    id: row.id,
    at: row.at,
    kind: row.kind,
    actor: row.actor,
    subject: row.subject,
    requestId: row.request_id,
    detail: JSON.parse(row.detail) as AuditDetail,
    prevHash: hex(row.prev_hash),
    hash: hex(row.hash),
  };
}

export class AuditLog {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly qLast: Statement<{ id: number; hash: Uint8Array }>;
  private readonly qInsert: Statement;
  private readonly qById: Statement<AuditRow>;
  private readonly qChain: Statement<ChainRow>;
  private readonly qOutside: Statement<{ n: number; first: string | null }>;
  private readonly qTail: Statement<AuditRow>;
  private readonly qOfKind: Statement<AuditRow>;

  constructor(db: Db, opts: { now?: (() => number) | undefined } = {}) {
    this.db = db;
    this.now = opts.now ?? Date.now;
    this.qLast = db.prepare<{ id: number; hash: Uint8Array }>("SELECT id, hash FROM audit_events ORDER BY id DESC LIMIT 1");
    this.qInsert = db.prepare(
      "INSERT INTO audit_events (id, at, kind, actor, subject, request_id, detail, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.qById = db.prepare<AuditRow>("SELECT * FROM audit_events WHERE id = ?");
    this.qChain = db.prepare<ChainRow>(
      "SELECT CAST(id AS TEXT) AS id_text, CAST(at AS TEXT) AS at_text, kind, actor, subject, request_id, detail, prev_hash, hash " +
        "FROM audit_events WHERE id > ? ORDER BY id LIMIT ?",
    );
    /* Lo que la cadena no alcanza: empieza en el 1, y `id < 1` y `id > 0` se reparten todas las filas. */
    this.qOutside = db.prepare<{ n: number; first: string | null }>(
      "SELECT count(*) AS n, CAST(min(id) AS TEXT) AS first FROM audit_events WHERE id < 1",
    );
    this.qTail = db.prepare<AuditRow>("SELECT * FROM audit_events ORDER BY id DESC LIMIT ?");
    this.qOfKind = db.prepare<AuditRow>("SELECT * FROM audit_events WHERE kind = ? AND id > ? ORDER BY id LIMIT ?");
  }

  /**
   * Añade un evento al final de la cadena. Leer la cabeza y escribir la fila es
   * una sola unidad: va en una transacción, o dentro de la que ya tenga abierta
   * quien llama, y así el evento queda o no queda junto con lo que describe.
   */
  append(e: NewAuditEvent): AuditEvent {
    const write = (): AuditEvent => {
      const last = this.qLast.get();
      const id = (last?.id ?? 0) + 1;
      const prevHash = last?.hash ?? AUDIT_GENESIS;
      const row = {
        id,
        at: this.now(),
        kind: e.kind,
        actor: e.actor,
        subject: e.subject ?? null,
        requestId: e.requestId ?? null,
        detail: canonicalJson(e.detail ?? {}),
      };
      const hash = auditRowHash(prevHash, row);
      this.qInsert.run([row.id, row.at, row.kind, row.actor, row.subject, row.requestId, row.detail, prevHash, hash]);
      return { ...row, detail: JSON.parse(row.detail) as AuditDetail, prevHash: hex(prevHash), hash: hex(hash) };
    };
    return this.db.inTransaction ? write() : transaction(this.db, write);
  }

  /** Cuántos eventos hay y el hash del último: lo que un tercero guarda como punto de control. */
  head(): AuditHead {
    const last = this.qLast.get();
    return last === undefined ? { count: 0, head: null } : { count: last.id, head: hex(last.hash) };
  }

  /** Los últimos `limit` eventos, del más antiguo al más reciente. */
  tail(limit: number): AuditEvent[] {
    return this.qTail.all([limit]).map(toEvent).reverse();
  }

  /**
   * Los eventos de un tipo, del más antiguo al más reciente, desde el id
   * `after` (sin incluirlo): una página de `limit` como mucho. La tabla no
   * tiene índice por tipo, así que la recorre; es pequeña (un evento por
   * operación del operador o por canje) y esto no lo usa ninguna ruta pública.
   */
  ofKind(kind: AuditKind, page: { after: number; limit: number }): AuditEvent[] {
    return this.qOfKind.all([kind, page.after, page.limit]).map(toEvent);
  }

  /**
   * Comprueba que la tabla es exactamente la cadena: los eventos 1 a n, cada uno
   * encadenado con el anterior, y ninguna fila más. Recorre la cadena desde el 1
   * y falla en la primera fila cuyo id no es el siguiente, cuyo `prev_hash` no
   * es el hash de la anterior o cuyo hash no sale de su contenido; recorrida
   * entera, falla si queda alguna fila con un id menor que 1, que la cadena no
   * alcanza. Con `checkpoint` (lo que publicó `/v1/health` en algún momento)
   * comprueba además que esa fila sigue ahí con ese hash: es lo que detecta una
   * cadena recortada o recalculada entera.
   */
  verify(checkpoint?: { count: number; head: string | null }): AuditVerification {
    let previous: Uint8Array = AUDIT_GENESIS;
    let verified = 0;
    for (;;) {
      const rows = this.qChain.all([verified, VERIFY_PAGE]);
      for (const row of rows) {
        const broken = (reason: string): AuditVerification => ({ ok: false, verified, brokenAt: exactId(row.id_text), reason });
        const id = verified + 1;
        if (row.id_text !== String(id)) {
          return broken(`después del evento ${verified} viene el ${row.id_text}: falta al menos una fila`);
        }
        if (!Buffer.from(row.prev_hash).equals(Buffer.from(previous))) {
          return broken("su prev_hash no es el hash de la fila anterior");
        }
        const at = Number(row.at_text);
        if (!Number.isSafeInteger(at)) return broken(`su fecha (${row.at_text}) no es una que el relayer pueda haber escrito`);
        const expected = auditRowHash(previous, {
          id,
          at,
          kind: row.kind,
          actor: row.actor,
          subject: row.subject,
          requestId: row.request_id,
          detail: row.detail,
        });
        if (!expected.equals(Buffer.from(row.hash))) return broken("su contenido no corresponde a su hash");
        previous = row.hash;
        verified += 1;
      }
      if (rows.length < VERIFY_PAGE) break;
    }

    const outside = this.qOutside.get();
    if (outside !== undefined && outside.first !== null) {
      return {
        ok: false,
        verified,
        brokenAt: exactId(outside.first),
        reason: `está fuera de la cadena, que empieza en el evento 1 (${outside.n} ${outside.n === 1 ? "fila" : "filas"} con id menor que 1)`,
      };
    }

    const head = verified === 0 ? null : hex(previous);
    if (checkpoint !== undefined && checkpoint.count > 0) {
      const at = this.qById.get([checkpoint.count]);
      if (at === undefined) {
        return {
          ok: false,
          verified,
          brokenAt: null,
          reason: `el punto de control dice que había ${checkpoint.count} eventos y ahora hay ${verified}: la cadena fue recortada`,
        };
      }
      if (hex(at.hash) !== checkpoint.head?.toLowerCase()) {
        return {
          ok: false,
          verified,
          brokenAt: null,
          reason: `el evento ${checkpoint.count} no tiene el hash del punto de control: la cadena fue reescrita`,
        };
      }
    }
    return { ok: true, count: verified, head };
  }
}
