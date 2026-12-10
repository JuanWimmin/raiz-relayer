/**
 * Indexador de eventos: lee `getEvents` del RPC y lo deja en la base.
 *
 * Cada fuente (un contrato y un tipo de evento) avanza por su cuenta con su
 * cursor. Una pasada (`tick`) pide páginas hasta alcanzar la punta de la cadena
 * o agotar su tope, y cada página se confirma entera en una transacción con su
 * cursor (src/events/store.ts). Solo lee: no firma ni pasa por la cola de
 * transacciones.
 *
 * Cómo se comporta `getEvents`, medido contra el RPC 30.0.1 de testnet el
 * 2026-12-09 (la sonda lo repite en cada corrida):
 *
 *  - Recorre unos 10.000 ledgers por llamada y devuelve un cursor aunque la
 *    página venga vacía. Una página corta no significa que no haya más: se
 *    sigue pidiendo mientras el ledger del cursor quede por debajo de
 *    `latestLedger`.
 *  - En la punta devuelve el mismo cursor hasta que cierra otro ledger.
 *  - Con un ledger de inicio o un cursor por debajo del más antiguo que
 *    conserva (unos 7 días) o por encima del último, la llamada falla. El
 *    mensaje no se interpreta: se le pregunta a `getHealth` qué rango conserva
 *    y se decide con eso.
 *  - Ya no devuelve `inSuccessfulContractCall` (se quitó en la 30.0.0). El
 *    índice no lo mira. Tampoco devuelve eventos de diagnóstico desde el
 *    protocolo 23: lo que llega con `type: "contract"` son los eventos que
 *    quedaron en el ledger.
 *  - `queryEvents`, que también trae el SDK, solo lo atiende el RPC de
 *    archivo; el público responde "method not found". No se usa.
 *  - En el filtro de temas, `*` vale por un tema y `**`, solo al final, por
 *    cualquier número de temas (también ninguno). Sin `**` el filtro exige el
 *    número exacto de temas. Cada fuente pide `[símbolo, "**"]`: todo lo que su
 *    contrato emita con ese primer tema, tenga la forma que tenga. Así, si un
 *    evento llegara con otra forma, se ve y queda anotado, en vez de no llegar.
 *  - Se pide un filtro por llamada: con varios, las versiones anteriores a la
 *    28.0.0 podían dejarse eventos.
 *  - Si no termina la búsqueda a tiempo no devuelve una página parcial: falla
 *    con -32001 («request exceeded processing limit threshold»). Se vio con
 *    filtros de número exacto de temas sobre un contrato con mucho movimiento
 *    (el SAC de USDC); con `[símbolo, "**"]`, no. Aquí es un fallo como
 *    cualquier otro: se avisa y se reintenta.
 *
 * Huecos. Si lo que toca leer ya no lo conserva el RPC (el punto de partida
 * configurado es más antiguo, o el relayer estuvo parado más que la retención),
 * se reanuda desde lo más antiguo disponible y el tramo perdido queda anotado
 * con motivo `retention`. Si un evento de la fuente no se puede decodificar, se
 * anota su ledger con motivo `undecodable` y se sigue: el cursor no se queda
 * atascado en un evento. En los dos casos la API responde `complete: false`.
 *
 * Lo que detiene a una fuente (y solo a ella) hasta que alguien mire: que el
 * RPC devuelva un evento ya guardado con otro contenido (o el mismo evento con
 * otro id), un cursor que retrocede —de un ledger a otro o dentro del mismo—,
 * un cursor con otra forma, o un cursor por delante del último ledger que esa
 * misma respuesta dice tener (o una respuesta que no lo dice). También que la
 * fuente ya esté en la base con otra versión del formato. Nada de eso se
 * arregla adivinando.
 */
import type { rpc as sdkRpc } from "@stellar/stellar-sdk";
import { xdr } from "@stellar/stellar-sdk";
import type { Logger } from "../logger.js";
import { parseCursor, scannedThrough } from "./cursor.js";
import { EventDecodeError, decodeEvent } from "./decode.js";
import type { EventSourceSpec } from "./sources.js";
import { type EventSource, type EventStore, EventIndexError, type NewEvent, type NewGap } from "./store.js";

/** Eventos por llamada. El RPC admite hasta 10.000. */
export const EVENT_PAGE_LIMIT = 200;
/**
 * Al empezar desde lo más antiguo que conserva el RPC se deja este margen: la
 * ventana avanza un ledger cada pocos segundos, y pedir justo su borde falla.
 */
export const START_MARGIN_LEDGERS = 120;
/** Páginas por fuente en una pasada. Ponerse al día tras 7 días parado son unas 13. */
export const MAX_PAGES_PER_TICK = 20;

/** Lo que el indexador necesita del RPC. `rpc.Server` del SDK lo cumple. */
export interface EventsRpc {
  /** La respuesta cruda: temas y datos en XDR base64. */
  _getEvents(request: sdkRpc.Api.GetEventsRequest): Promise<sdkRpc.Api.RawGetEventsResponse>;
  /** JSON plano, sin XDR: sigue funcionando cuando la red estrena un protocolo que el SDK no conoce. */
  getHealth(): Promise<{ latestLedger?: number | undefined; oldestLedger?: number | undefined }>;
}

export interface EventIndexerDeps {
  rpc: EventsRpc;
  store: EventStore;
  sources: readonly EventSourceSpec[];
  /**
   * Desde qué ledger dice estar completo el índice, para las fuentes que
   * todavía no existen en la base (`EVENT_INDEX_START_LEDGER`). Sin él, una
   * fuente nueva empieza en lo más antiguo que conserve el RPC.
   */
  startLedger?: number | undefined;
  logger: Pick<Logger, "debug" | "info" | "warn" | "error">;
}

export type SourceOutcome =
  /** Leyó hasta el último ledger que tenía el RPC. */
  | "caught-up"
  /** Agotó las páginas de esta pasada y todavía le queda. */
  | "behind"
  /** El RPC va por detrás de lo que esta fuente ya leyó: no hay nada que pedir todavía. */
  | "waiting"
  /** Falló; se reintenta en la próxima pasada. */
  | "failed"
  /** Se pidió parar a mitad. */
  | "stopped";

export interface SourceReport {
  kind: string;
  outcome: SourceOutcome;
  pages: number;
  inserted: number;
  duplicates: number;
  gaps: number;
  /** Último ledger leído entero según el último paso que terminó en esta pasada; `null` si no terminó ninguno. */
  lastLedger: number | null;
}

interface LedgerRange {
  oldest: number;
  latest: number;
}

interface Step {
  result: "more" | "caught-up" | "waiting" | "stopped";
  inserted: number;
  duplicates: number;
  gaps: number;
  /** Último ledger leído entero después de este paso. */
  lastLedger: number | null;
}

const HEX64 = /^[0-9a-f]{64}$/i;
/** La hora de cierre que da el RPC: ISO 8601 en UTC. Sin la `Z`, `Date.parse` la leería en hora local. */
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const isLedger = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 1;

export class EventIndexer {
  private readonly rpc: EventsRpc;
  private readonly store: EventStore;
  private readonly sources: readonly EventSourceSpec[];
  private readonly startLedger: number | undefined;
  private readonly logger: EventIndexerDeps["logger"];
  private readonly topics: ReadonlyMap<EventSourceSpec, string>;
  /** Fallos seguidos por fuente: para no escribir el mismo aviso cada pocos segundos. */
  private readonly streak = new Map<string, number>();
  /** Fuentes de las que ya se avisó que su punto de partida no es el configurado. */
  private readonly warnedStart = new Set<string>();
  private running: Promise<SourceReport[]> | undefined;
  private stopped = false;

  constructor(deps: EventIndexerDeps) {
    this.rpc = deps.rpc;
    this.store = deps.store;
    this.sources = deps.sources;
    this.startLedger = deps.startLedger;
    this.logger = deps.logger;
    this.topics = new Map(deps.sources.map((spec) => [spec, xdr.ScVal.scvSymbol(spec.topic).toXdr("base64")]));
  }

  /**
   * Una pasada por todas las fuentes. Nunca lanza: el fallo de una fuente queda
   * en su informe y en el log, y no afecta a las demás. Si ya hay una pasada en
   * curso devuelve esa misma: no corren dos a la vez.
   */
  tick(): Promise<SourceReport[]> {
    if (this.running === undefined) {
      this.running = this.pass()
        .catch((e: unknown) => {
          /* `advance` ya recoge el fallo de cada fuente. Llegar aquí es un error de
           * programación, y aun así no puede salir como una promesa rechazada sin
           * dueño: eso reinicia el proceso (src/index.ts). */
          this.logger.error({ err: e }, "índice de eventos: la pasada terminó con un error inesperado");
          return [];
        })
        .finally(() => {
          this.running = undefined;
        });
    }
    return this.running;
  }

  /**
   * Deja de escribir. Una llamada al RPC que ya salió puede volver, pero lo que
   * traiga no se guarda: después de `stop` la base puede estar cerrada.
   */
  stop(): void {
    this.stopped = true;
  }

  private async pass(): Promise<SourceReport[]> {
    const reports: SourceReport[] = [];
    for (const spec of this.sources) {
      if (this.stopped) break;
      reports.push(await this.advance(spec));
    }
    return reports;
  }

  private async advance(spec: EventSourceSpec): Promise<SourceReport> {
    const report: SourceReport = { kind: spec.kind, outcome: "behind", pages: 0, inserted: 0, duplicates: 0, gaps: 0, lastLedger: null };
    try {
      for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
        const step = await this.step(spec);
        report.inserted += step.inserted;
        report.duplicates += step.duplicates;
        report.gaps += step.gaps;
        report.lastLedger = step.lastLedger;
        if (step.result === "more") {
          report.pages += 1;
          continue;
        }
        if (step.result === "caught-up") report.pages += 1;
        report.outcome = step.result;
        break;
      }
      this.streak.delete(spec.kind);
    } catch (e) {
      report.outcome = "failed";
      this.failed(spec, e);
    }
    if (report.inserted > 0 || report.gaps > 0) {
      this.logger.info(
        { kind: spec.kind, inserted: report.inserted, gaps: report.gaps, lastLedger: report.lastLedger },
        "índice de eventos: página confirmada",
      );
    }
    return report;
  }

  /** Un fallo no detiene nada más: se anota y se reintenta. El aviso sale al primer fallo y cada vez que la racha se duplica. */
  private failed(spec: EventSourceSpec, e: unknown): void {
    const count = (this.streak.get(spec.kind) ?? 0) + 1;
    this.streak.set(spec.kind, count);
    const fields = { kind: spec.kind, failures: count, err: e };
    /* Si otro proceso movió el cursor basta con volver a leerlo. Lo demás que
     * rechaza el almacén no es un fallo de red: es algo que el índice no debe aceptar. */
    const halting = e instanceof EventIndexError && e.code !== "CURSOR_MOVED";
    if ((count & (count - 1)) !== 0) {
      this.logger.debug(fields, "índice de eventos: la fuente sigue sin avanzar");
    } else if (halting) {
      this.logger.error({ ...fields, code: e.code }, "índice de eventos: la fuente no avanza hasta que alguien lo revise");
    } else {
      this.logger.warn(fields, "índice de eventos: no se pudo leer; se reintenta en la próxima pasada");
    }
  }

  /** Qué rango de ledgers conserva el RPC ahora mismo. */
  private async range(): Promise<LedgerRange> {
    const health = await this.rpc.getHealth();
    const { oldestLedger: oldest, latestLedger: latest } = health;
    if (!isLedger(oldest) || !isLedger(latest) || oldest > latest) {
      throw new EventIndexError("RANGE_UNKNOWN", "getHealth no dijo qué rango de ledgers conserva el RPC.");
    }
    return { oldest, latest };
  }

  /** Desde dónde empieza una fuente que todavía no existe: lo configurado o, si no, lo más antiguo que conserve el RPC. */
  private async startFor(): Promise<number> {
    if (this.startLedger !== undefined) return this.startLedger;
    const range = await this.range();
    return Math.min(range.oldest + START_MARGIN_LEDGERS, range.latest);
  }

  /** Una página de una fuente: pedirla, decodificarla y confirmarla. */
  private async step(spec: EventSourceSpec): Promise<Step> {
    const nothing = { inserted: 0, duplicates: 0, gaps: 0, lastLedger: null };
    if (this.stopped) return { result: "stopped", ...nothing };
    let source: EventSource | undefined = this.store.source(spec.contractId, spec.kind);
    if (source === undefined) {
      /* La primera vez que se ve la fuente se decide desde dónde empieza, una sola vez. */
      const start = await this.startFor();
      if (this.stopped) return { result: "stopped", ...nothing };
      source = this.store.createSource(spec, start);
      this.logger.info({ kind: spec.kind, contractId: spec.contractId, startLedger: source.startLedger }, "índice de eventos: fuente nueva");
    }
    /* Una fuente es un contrato, un tipo y la versión de su formato. Si la que hay en la base para este
     * contrato y este tipo es de otra versión, lo que tiene se leyó con otro decodificador: no se le
     * aplica este ni se sigue su cursor. */
    if (source.schemaVersion !== spec.schemaVersion) {
      throw new EventIndexError(
        "SOURCE_MISMATCH",
        `La fuente ${spec.kind} de ${spec.contractId} está en la base con la versión ${source.schemaVersion} del formato, y la configurada es la ${spec.schemaVersion}.`,
      );
    }
    if (this.startLedger !== undefined && source.startLedger !== this.startLedger && !this.warnedStart.has(spec.kind)) {
      this.warnedStart.add(spec.kind);
      this.logger.warn(
        { kind: spec.kind, startLedger: source.startLedger, configured: this.startLedger },
        "índice de eventos: EVENT_INDEX_START_LEDGER no cambia una fuente que ya existe; sigue valiendo su punto de partida",
      );
    }
    const unchanged = { ...nothing, lastLedger: source.lastLedger };

    const topic = this.topics.get(spec) as string;
    const filters = [{ type: "contract" as const, contractIds: [spec.contractId], topics: [[topic, "**"]] }];
    /** El primer ledger que todavía no está leído entero. */
    const next = source.lastLedger === null ? source.startLedger : source.lastLedger + 1;
    /** El ledger al que apunta la petición: el del cursor si lo hay; si no, el de inicio. */
    const asked = source.cursor === null ? next : parseCursor(source.cursor)?.ledger;
    if (asked === undefined) {
      throw new EventIndexError("CURSOR_FORMAT", "El cursor guardado de la fuente no tiene la forma esperada.");
    }
    const gaps: NewGap[] = [];

    let page: sdkRpc.Api.RawGetEventsResponse;
    try {
      page = await this.rpc._getEvents(
        source.cursor === null
          ? { filters, startLedger: next, limit: EVENT_PAGE_LIMIT }
          : { filters, cursor: source.cursor, limit: EVENT_PAGE_LIMIT },
      );
    } catch (e) {
      /* ¿Falló porque lo que se pidió ya no está, o porque todavía no existe? Lo dice
       * el rango que conserva el RPC, no el mensaje del error. */
      const range = await this.range();
      if (asked > range.latest) {
        /* Detrás de un balanceador, el nodo que contesta ahora puede ir por detrás del que contestó antes. */
        this.logger.debug({ kind: spec.kind, asked, latest: range.latest }, "índice de eventos: el RPC todavía no llegó a ese ledger");
        return { result: "waiting", ...unchanged };
      }
      /* Lo pedido está dentro de lo que el RPC conserva: el fallo es otra cosa (la red, el propio RPC). */
      if (asked >= range.oldest) throw e;
      /* `resume` nunca queda por detrás de `next`: lo pedido es anterior a `oldest`. */
      const resume = Math.min(range.oldest + START_MARGIN_LEDGERS, range.latest);
      page = await this.rpc._getEvents({ filters, startLedger: resume, limit: EVENT_PAGE_LIMIT });
      if (resume > next) {
        gaps.push({ fromLedger: next, toLedger: resume - 1, reason: "retention" });
        this.logger.warn(
          { kind: spec.kind, fromLedger: next, toLedger: resume - 1, oldestLedger: range.oldest },
          "índice de eventos: el RPC ya no conserva lo que tocaba leer; queda un hueco y se reanuda desde lo más antiguo disponible",
        );
      }
    }
    if (this.stopped) return { result: "stopped", ...unchanged };

    const position = typeof page.cursor === "string" ? parseCursor(page.cursor) : undefined;
    if (position === undefined) {
      throw new EventIndexError("CURSOR_FORMAT", "El cursor que devolvió getEvents no tiene la forma esperada.");
    }
    /* El RPC no puede haber recorrido más allá del último ledger que él mismo dice tener. Guardar un
     * cursor así dejaría a la fuente parada sin que nada lo diga: cada petición con él cae fuera de
     * rango, y eso se lee como «la cadena todavía no llegó» (el `waiting` de arriba) hasta que llegue.
     * Y sin `latestLedger` no hay con qué compararlo: tampoco se acepta. */
    const latest = page.latestLedger;
    if (!isLedger(latest)) {
      throw new EventIndexError("RANGE_UNKNOWN", "getEvents no dijo cuál es su último ledger: no se puede comprobar que el cursor que devolvió no lo pasa.");
    }
    if (position.ledger > latest) {
      throw new EventIndexError(
        "CURSOR_AHEAD",
        `getEvents devolvió un cursor en el ledger ${position.ledger}, por delante del último que esa misma respuesta dice tener (${latest}).`,
      );
    }

    const events: NewEvent[] = [];
    for (const raw of page.events ?? []) {
      /* El filtro ya pide solo esto. Si el RPC devuelve otra cosa, no es de esta fuente. */
      if (raw.type !== "contract" || raw.contractId !== spec.contractId || raw.topic?.[0] !== topic) continue;
      const at = typeof raw.ledgerClosedAt === "string" && UTC_INSTANT.test(raw.ledgerClosedAt) ? Date.parse(raw.ledgerClosedAt) : Number.NaN;
      const idLedger = typeof raw.id === "string" ? parseCursor(raw.id)?.ledger : undefined;
      if (!isLedger(raw.ledger) || idLedger !== raw.ledger || Number.isNaN(at) || typeof raw.txHash !== "string" || !HEX64.test(raw.txHash)) {
        throw new EventIndexError("EVENT_MALFORMED", "getEvents devolvió un evento sin su id, su ledger, su hora o su transacción.");
      }
      try {
        const decoded = decodeEvent(spec, raw);
        events.push({
          id: raw.id,
          ledger: raw.ledger,
          closedAt: at,
          txHash: raw.txHash.toLowerCase(),
          territoryId: decoded.territoryId,
          payload: decoded.payload,
        });
      } catch (e) {
        if (!(e instanceof EventDecodeError)) throw e;
        gaps.push({ fromLedger: raw.ledger, toLedger: raw.ledger, reason: "undecodable" });
        this.logger.warn(
          { kind: spec.kind, eventId: raw.id, ledger: raw.ledger, reason: e.message },
          "índice de eventos: un evento no tiene la forma esperada; su ledger queda anotado como hueco",
        );
      }
    }

    const lastLedger = scannedThrough(position);
    const result = this.store.commit(source.id, { expectedCursor: source.cursor, cursor: page.cursor, lastLedger, events, gaps });
    return { result: position.ledger >= latest ? "caught-up" : "more", ...result, lastLedger };
  }
}

export interface EventIndexLoop {
  stop(): void;
}

/**
 * Corre una pasada ahora y después otra cada `pollMs` desde que termina la
 * anterior (no se solapan). El temporizador no mantiene vivo el proceso.
 */
export function scheduleEventIndex(indexer: EventIndexer, pollMs: number): EventIndexLoop {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const run = (): void => {
    void indexer.tick().finally(() => {
      if (stopped) return;
      timer = setTimeout(run, pollMs);
      timer.unref();
    });
  };
  run();
  return {
    stop: () => {
      stopped = true;
      indexer.stop();
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}
