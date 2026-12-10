/**
 * Almacén del índice de eventos (migración 0003): fuentes, eventos y huecos.
 *
 * Lo que garantiza, y por qué:
 *
 *  - **Cada evento de la cadena queda una sola vez.** Una página de `getEvents`
 *    se confirma entera en una transacción: sus eventos, los huecos que se
 *    detectaron y el cursor nuevo de la fuente (`commit`). Si el proceso muere
 *    antes, no queda nada y la página se vuelve a pedir con el cursor anterior;
 *    si muere después, ya está todo y el cursor apunta a la siguiente. El id del
 *    evento es la llave primaria: un evento que llega repetido no se duplica.
 *    Tampoco entra dos veces con dos ids: la transacción y la posición de un
 *    evento son la otra llave única de la tabla.
 *  - **Lo que no cuadra no se acepta en silencio.** Un evento que llega con un
 *    id ya guardado y otro contenido, o con la transacción y la posición de
 *    otro ya guardado y otro id; una página pedida con un cursor que ya no es
 *    el de la fuente (otro proceso la movió), o un cursor que retrocede —de un
 *    ledger a otro o dentro del mismo— hacen fallar el `commit` entero con
 *    `EventIndexError`: no se escribe nada y el cursor no avanza.
 *  - **Los huecos no se borran.** Son rangos de ledgers en los que el índice
 *    puede no tenerlo todo: los que el RPC ya no conservaba cuando se fueron a
 *    leer (`retention`) y los de un evento que esta versión no supo decodificar
 *    (`undecodable`).
 *
 * Los eventos y los huecos no se purgan nunca. Aquí no entra la dirección de
 * quien pagó: el decodificador no la devuelve (src/events/decode.ts).
 *
 * Las consultas por tipo aceptan un tipo o una lista: `GET /v1/events` pide
 * solo los tipos que sirve (src/events/sources.ts), y las credenciales, que
 * también están aquí, no salen por ella.
 */
import type { Db, Statement } from "../db/open.js";
import { transaction } from "../db/tx.js";
import { canonicalJson } from "../idempotency.js";
import { eventIdRange, eventIndexOf } from "./cursor.js";
import type { EventPayload } from "./decode.js";
import type { EventSourceSpec } from "./sources.js";

export type EventGapReason = "retention" | "undecodable";

export type EventIndexErrorCode =
  /**
   * Llegó un evento con un id que ya está guardado y con otro contenido, o con
   * la transacción y la posición de otro ya guardado y otro id.
   */
  | "EVENT_CONFLICT"
  /** La página se pidió con un cursor que ya no es el de la fuente. */
  | "CURSOR_MOVED"
  /** El cursor nuevo queda por detrás de lo que ya estaba leído, o del cursor que ya tenía la fuente. */
  | "CURSOR_REGRESSED"
  /** El cursor nuevo queda por delante del último ledger que el propio RPC dice tener. */
  | "CURSOR_AHEAD"
  /** El cursor o el id de un evento no tienen la forma esperada. */
  | "CURSOR_FORMAT"
  /** Un evento llegó sin alguno de sus datos de cabecera (ledger, hora, transacción). */
  | "EVENT_MALFORMED"
  /** El RPC no dijo qué rango de ledgers conserva (`getHealth`) o cuál es su último ledger (`getEvents`). */
  | "RANGE_UNKNOWN"
  /**
   * La fuente de ese contrato y ese tipo ya está en la base con otra versión del
   * formato: lo guardado no se leyó con el decodificador que toca ahora.
   */
  | "SOURCE_MISMATCH"
  /** La fuente no existe. Es un error de programación. */
  | "SOURCE_UNKNOWN";

export class EventIndexError extends Error {
  readonly code: EventIndexErrorCode;

  constructor(code: EventIndexErrorCode, message: string) {
    super(message);
    this.name = "EventIndexError";
    this.code = code;
  }
}

export interface EventSource {
  id: number;
  contractId: string;
  kind: string;
  schemaVersion: number;
  /** Primer ledger que el índice dice cubrir para esta fuente. */
  startLedger: number;
  /** Cursor del RPC para la página siguiente; `null` si todavía no se leyó ninguna. */
  cursor: string | null;
  /** Último ledger leído entero; `null` si todavía no se leyó ninguno. */
  lastLedger: number | null;
  /** Cuándo se confirmó la última página (milisegundos Unix). */
  updatedAt: number | null;
}

export interface NewEvent {
  /** El id que da el RPC. */
  id: string;
  ledger: number;
  /** Cierre del ledger, en milisegundos Unix. */
  closedAt: number;
  txHash: string;
  territoryId: string | null;
  payload: EventPayload;
}

export interface NewGap {
  fromLedger: number;
  toLedger: number;
  reason: EventGapReason;
}

export interface PageCommit {
  /** El cursor con el que se pidió la página (`null` si fue la primera). */
  expectedCursor: string | null;
  /** El cursor que devolvió el RPC. */
  cursor: string;
  /** Hasta qué ledger queda todo leído con ese cursor. */
  lastLedger: number;
  events: readonly NewEvent[];
  gaps?: readonly NewGap[] | undefined;
}

export interface CommitResult {
  /** Eventos nuevos. */
  inserted: number;
  /** Eventos que ya estaban, idénticos. */
  duplicates: number;
  /** Huecos nuevos. */
  gaps: number;
}

export interface StoredEvent {
  id: string;
  kind: string;
  schemaVersion: number;
  contractId: string;
  ledger: number;
  closedAt: number;
  txHash: string;
  eventIndex: number;
  territoryId: string | null;
  payload: EventPayload;
}

export interface EventGap {
  kind: string;
  contractId: string;
  fromLedger: number;
  toLedger: number;
  detectedAt: number;
  reason: EventGapReason;
}

/** Un tipo de evento, o una lista de tipos (una lista vacía no casa con nada). Sin él, todos. */
export type KindFilter = string | readonly string[] | undefined;

/** Lo que cuenta la métrica del aporte en un tramo (src/events/metric.ts). */
export interface ContributionCounts {
  /** Pagos, cada uno una vez por transacción y posición. */
  total: number;
  /** De esos, los que llevan `contribute: true`. */
  contributeOn: number;
}

export interface EventQuery {
  kind?: KindFilter;
  territoryId?: string | undefined;
  /** Solo eventos posteriores a este id. */
  after?: string | undefined;
  /** Solo eventos de ledgers hasta este, incluido. */
  throughLedger: number;
  limit: number;
}

/**
 * Hasta qué ledger (incluido) están leídas TODAS las fuentes de `expected`.
 * `null` si alguna no existe todavía o no ha leído nada: entonces no hay ningún
 * ledger del que se pueda decir que está entero.
 */
export function readThrough(
  expected: ReadonlyArray<Pick<EventSourceSpec, "contractId" | "kind">>,
  sources: readonly EventSource[],
): number | null {
  let through: number | null = null;
  for (const spec of expected) {
    const source = sources.find((s) => s.contractId === spec.contractId && s.kind === spec.kind);
    if (source === undefined || source.lastLedger === null) return null;
    through = through === null ? source.lastLedger : Math.min(through, source.lastLedger);
  }
  return through;
}

/** Eventos por página que devuelve la API, como mucho. */
export const EVENT_LIST_MAX = 200;
/** Huecos que devuelve la API, como mucho; el total va aparte. */
export const EVENT_GAPS_MAX = 100;

interface SourceRow {
  id: number;
  contract_id: string;
  kind: string;
  schema_version: number;
  start_ledger: number;
  cursor: string | null;
  last_ledger: number | null;
  updated_at: number | null;
}

interface EventRow {
  id: string;
  source_id: number;
  ledger: number;
  closed_at: number;
  tx_hash: string;
  event_index: number;
  territory_id: string | null;
  payload: string;
  kind: string;
  schema_version: number;
  contract_id: string;
}

interface GapRow {
  kind: string;
  contract_id: string;
  from_ledger: number;
  to_ledger: number;
  detected_at: number;
  reason: EventGapReason;
}

function toSource(row: SourceRow): EventSource {
  return {
    id: row.id,
    contractId: row.contract_id,
    kind: row.kind,
    schemaVersion: row.schema_version,
    startLedger: row.start_ledger,
    cursor: row.cursor,
    lastLedger: row.last_ledger,
    updatedAt: row.updated_at,
  };
}

function toEvent(row: EventRow): StoredEvent {
  return {
    id: row.id,
    kind: row.kind,
    schemaVersion: row.schema_version,
    contractId: row.contract_id,
    ledger: row.ledger,
    closedAt: row.closed_at,
    txHash: row.tx_hash,
    eventIndex: row.event_index,
    territoryId: row.territory_id,
    payload: JSON.parse(row.payload) as EventPayload,
  };
}

function toGap(row: GapRow): EventGap {
  return {
    kind: row.kind,
    contractId: row.contract_id,
    fromLedger: row.from_ledger,
    toLedger: row.to_ledger,
    detectedAt: row.detected_at,
    reason: row.reason,
  };
}

/** El filtro de tipo como lo lee el SQL: `null` (todos) o la lista en JSON, que se recorre con `json_each`. */
function kindsParam(kind: KindFilter): string | null {
  if (kind === undefined) return null;
  return JSON.stringify(typeof kind === "string" ? [kind] : kind);
}

const SELECT_EVENT =
  "SELECT e.id, e.source_id, e.ledger, e.closed_at, e.tx_hash, e.event_index, e.territory_id, e.payload, " +
  "s.kind, s.schema_version, s.contract_id FROM events e JOIN event_sources s ON s.id = e.source_id ";
const SELECT_GAP =
  "SELECT s.kind, s.contract_id, g.from_ledger, g.to_ledger, g.detected_at, g.reason " +
  "FROM event_gaps g JOIN event_sources s ON s.id = g.source_id ";
/** `?1`: el filtro de tipo de `kindsParam`. Un parámetro NULL no filtra. */
const KIND_IN = "(?1 IS NULL OR s.kind IN (SELECT value FROM json_each(?1)))";

export class EventStore {
  private readonly db: Db;
  private readonly now: () => number;

  private readonly qSource: Statement<SourceRow>;
  private readonly qSourceById: Statement<SourceRow>;
  private readonly qSources: Statement<SourceRow>;
  private readonly qCreateSource: Statement;
  private readonly qAdvance: Statement;
  private readonly qInsertEvent: Statement;
  private readonly qEventById: Statement<EventRow>;
  private readonly qEventIdAt: Statement<{ id: string }>;
  private readonly qList: Statement<EventRow>;
  private readonly qInsertGap: Statement;
  private readonly qGaps: Statement<GapRow>;
  private readonly qGapCount: Statement<{ n: number }>;
  private readonly qContribution: Statement<{ total: number; contribute_on: number }>;
  private readonly qGapsTouching: Statement<GapRow>;
  private readonly qGapCountTouching: Statement<{ n: number }>;

  constructor(db: Db, opts: { now?: (() => number) | undefined } = {}) {
    this.db = db;
    this.now = opts.now ?? Date.now;

    this.qSource = db.prepare<SourceRow>("SELECT * FROM event_sources WHERE contract_id = ? AND kind = ?");
    this.qSourceById = db.prepare<SourceRow>("SELECT * FROM event_sources WHERE id = ?");
    // Filtros opcionales sin armar SQL: un parámetro NULL no filtra.
    this.qSources = db.prepare<SourceRow>(`SELECT * FROM event_sources s WHERE ${KIND_IN} ORDER BY s.id`);
    this.qCreateSource = db.prepare("INSERT INTO event_sources (contract_id, kind, schema_version, start_ledger) VALUES (?, ?, ?, ?)");
    // `cursor IS ?2`: también casa cuando los dos son NULL (la primera página).
    this.qAdvance = db.prepare(
      "UPDATE event_sources SET cursor = ?3, last_ledger = ?4, updated_at = ?5 WHERE id = ?1 AND cursor IS ?2",
    );
    /* Sin columna en el ON CONFLICT: vale para las dos llaves únicas de la tabla, el id y
     * (transacción, posición, fuente). Con cualquiera de las dos la fila no entra, y `commit`
     * mira con cuál chocó. */
    this.qInsertEvent = db.prepare(
      "INSERT INTO events (id, source_id, ledger, closed_at, tx_hash, event_index, territory_id, payload) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
    );
    this.qEventById = db.prepare<EventRow>(`${SELECT_EVENT}WHERE e.id = ?`);
    this.qEventIdAt = db.prepare<{ id: string }>("SELECT id FROM events WHERE tx_hash = ? AND event_index = ? AND source_id = ?");
    this.qList = db.prepare<EventRow>(
      `${SELECT_EVENT}WHERE ${KIND_IN} AND (?2 IS NULL OR e.territory_id = ?2) ` +
        "AND (?3 IS NULL OR e.id > ?3) AND e.ledger <= ?4 ORDER BY e.id LIMIT ?5",
    );
    this.qInsertGap = db.prepare(
      "INSERT INTO event_gaps (source_id, from_ledger, to_ledger, detected_at, reason) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (source_id, from_ledger, to_ledger, reason) DO NOTHING",
    );
    this.qGaps = db.prepare<GapRow>(`${SELECT_GAP}WHERE ${KIND_IN} ORDER BY g.from_ledger, g.id LIMIT ?2`);
    this.qGapCount = db.prepare<{ n: number }>(
      `SELECT count(*) AS n FROM event_gaps g JOIN event_sources s ON s.id = g.source_id WHERE ${KIND_IN}`,
    );
    /* La métrica del aporte. Los eventos de un tramo de ledgers se buscan por id (`?2`-`?3`, de
     * `eventIdRange`): el id empieza por el ledger, y así se recorre solo el tramo del índice
     * (source_id, id). Cada pago cuenta una vez por transacción y posición, que es como lo define el
     * plan (9.5): la tabla no admite dos filas de una fuente con las mismas (su UNIQUE), y aun así la
     * consulta agrupa por ellas. `contribute` es el booleano del payload de v2: un pago de v1 no lo
     * lleva y no cuenta como encendido. */
    this.qContribution = db.prepare<{ total: number; contribute_on: number }>(
      "SELECT count(*) AS total, coalesce(sum(contribute), 0) AS contribute_on FROM (" +
        "SELECT max(json_type(payload, '$.contribute') = 'true') AS contribute FROM events " +
        "WHERE source_id = ?1 AND id BETWEEN ?2 AND ?3 AND ledger BETWEEN ?4 AND ?5 GROUP BY tx_hash, event_index)",
    );
    // Un hueco toca el tramo [?2, ?3] si empieza antes de que el tramo acabe y acaba después de que empiece.
    const touching = "WHERE g.source_id = ?1 AND g.from_ledger <= ?3 AND g.to_ledger >= ?2";
    this.qGapsTouching = db.prepare<GapRow>(`${SELECT_GAP}${touching} ORDER BY g.from_ledger, g.id LIMIT ?4`);
    this.qGapCountTouching = db.prepare<{ n: number }>(`SELECT count(*) AS n FROM event_gaps g ${touching}`);
  }

  /** La fuente de ese contrato y ese tipo, si ya existe. */
  source(contractId: string, kind: string): EventSource | undefined {
    const row = this.qSource.get([contractId, kind]);
    return row === undefined ? undefined : toSource(row);
  }

  /** Todas las fuentes, o las de un tipo o una lista de tipos. */
  sources(kind?: KindFilter): EventSource[] {
    return this.qSources.all([kindsParam(kind)]).map(toSource);
  }

  /**
   * Crea la fuente con su punto de partida. Si ya existía no cambia nada: el
   * punto de partida de una fuente se decide una sola vez.
   */
  createSource(spec: EventSourceSpec, startLedger: number): EventSource {
    // Mirar y crear van en la misma transacción: dos procesos no crean la misma fuente con dos puntos de partida.
    const create = (): SourceRow => {
      const known = this.qSource.get([spec.contractId, spec.kind]);
      if (known !== undefined) return known;
      this.qCreateSource.run([spec.contractId, spec.kind, spec.schemaVersion, startLedger]);
      return this.qSource.get([spec.contractId, spec.kind]) as SourceRow;
    };
    return toSource(this.db.inTransaction ? create() : transaction(this.db, create));
  }

  /**
   * Confirma una página: eventos, huecos y cursor, todo o nada. Va en una
   * transacción, o dentro de la que ya tenga abierta quien llama.
   */
  commit(sourceId: number, page: PageCommit): CommitResult {
    const write = (): CommitResult => {
      const source = this.qSourceById.get([sourceId]);
      if (source === undefined) throw new EventIndexError("SOURCE_UNKNOWN", `No existe la fuente de eventos ${sourceId}.`);
      if (source.cursor !== page.expectedCursor) {
        throw new EventIndexError(
          "CURSOR_MOVED",
          `La fuente ${source.kind} ya no está en el cursor con el que se pidió la página: otro proceso la avanzó. No se escribe nada.`,
        );
      }
      const floor = source.last_ledger ?? source.start_ledger - 1;
      if (page.lastLedger < floor) {
        throw new EventIndexError(
          "CURSOR_REGRESSED",
          `El RPC devolvió para ${source.kind} un cursor en el ledger ${page.lastLedger}, por detrás de lo ya leído (${floor}). No se escribe nada.`,
        );
      }
      /* Dentro de un ledger también hay un antes y un después, y `last_ledger` no lo ve. Los cursores
       * tienen ancho fijo: compararlos como texto es compararlos por la cadena (src/events/cursor.ts).
       * El mismo cursor no es un retroceso: en la punta el RPC lo repite hasta que cierra otro ledger. */
      if (source.cursor !== null && page.cursor < source.cursor) {
        throw new EventIndexError(
          "CURSOR_REGRESSED",
          `El RPC devolvió para ${source.kind} un cursor (${page.cursor}) anterior al que ya tenía la fuente (${source.cursor}). No se escribe nada.`,
        );
      }

      const at = this.now();
      let gaps = 0;
      for (const gap of page.gaps ?? []) {
        gaps += this.qInsertGap.run([sourceId, gap.fromLedger, gap.toLedger, at, gap.reason]).changes;
      }

      let inserted = 0;
      let duplicates = 0;
      for (const event of page.events) {
        const payload = canonicalJson(event.payload);
        const eventIndex = eventIndexOf(event.id);
        const changes = this.qInsertEvent.run([
          event.id,
          sourceId,
          event.ledger,
          event.closedAt,
          event.txHash,
          eventIndex,
          event.territoryId,
          payload,
        ]).changes;
        if (changes === 1) {
          inserted += 1;
          continue;
        }
        const known = this.qEventById.get([event.id]);
        if (known === undefined) {
          /* No chocó el id: chocó la otra llave única. Ese lugar de esa transacción ya lo ocupa un evento con otro id. */
          const other = this.qEventIdAt.get([event.txHash, eventIndex, sourceId]) as { id: string };
          throw new EventIndexError(
            "EVENT_CONFLICT",
            `El evento ${event.id} llega con la transacción y la posición de ${other.id}, que ya está guardado con otro id. ` +
              "No se escribe nada de esta página: hay que mirar qué está devolviendo el RPC.",
          );
        }
        const same =
          known.source_id === sourceId &&
          known.ledger === event.ledger &&
          known.closed_at === event.closedAt &&
          known.tx_hash === event.txHash &&
          known.territory_id === event.territoryId &&
          known.payload === payload;
        if (!same) {
          throw new EventIndexError(
            "EVENT_CONFLICT",
            `El evento ${event.id} ya está guardado con otro contenido. No se escribe nada de esta página: hay que mirar qué está devolviendo el RPC.`,
          );
        }
        duplicates += 1;
      }

      /* Dentro de esta misma transacción ya se comprobó el cursor: cambia una fila, siempre. */
      this.qAdvance.run([sourceId, page.expectedCursor, page.cursor, page.lastLedger, at]);
      return { inserted, duplicates, gaps };
    };
    return this.db.inTransaction ? write() : transaction(this.db, write);
  }

  /** Eventos en el orden de la cadena. */
  list(query: EventQuery): StoredEvent[] {
    return this.qList
      .all([kindsParam(query.kind), query.territoryId ?? null, query.after ?? null, query.throughLedger, query.limit])
      .map(toEvent);
  }

  /** Los primeros `limit` huecos, del ledger más antiguo al más reciente. */
  gaps(kind?: KindFilter, limit: number = EVENT_GAPS_MAX): EventGap[] {
    return this.qGaps.all([kindsParam(kind), limit]).map(toGap);
  }

  /** Cuántos huecos hay en total. */
  gapCount(kind?: KindFilter): number {
    return (this.qGapCount.get([kindsParam(kind)]) as { n: number }).n;
  }

  /**
   * Los pagos de una fuente entre dos ledgers (los dos incluidos), cada uno una
   * vez, y cuántos de ellos con el interruptor del aporte encendido.
   */
  contributionCounts(sourceId: number, fromLedger: number, toLedger: number): ContributionCounts {
    const { first, last } = eventIdRange(fromLedger, toLedger);
    const row = this.qContribution.get([sourceId, first, last, fromLedger, toLedger]) as { total: number; contribute_on: number };
    return { total: row.total, contributeOn: row.contribute_on };
  }

  /** Los primeros `limit` huecos de una fuente que tocan el tramo entre dos ledgers (los dos incluidos). */
  gapsTouching(sourceId: number, fromLedger: number, toLedger: number, limit: number = EVENT_GAPS_MAX): EventGap[] {
    return this.qGapsTouching.all([sourceId, fromLedger, toLedger, limit]).map(toGap);
  }

  /** Cuántos huecos de una fuente tocan ese tramo. */
  gapCountTouching(sourceId: number, fromLedger: number, toLedger: number): number {
    return (this.qGapCountTouching.get([sourceId, fromLedger, toLedger]) as { n: number }).n;
  }
}
