/**
 * GET /v1/events — lo que el índice tiene de los eventos de los contratos.
 *
 *   GET /v1/events ?kind= &territoryId= &after= &limit=
 *
 * Público, como `/v1/health`: son datos que ya están en la cadena. Solo lo acota
 * el limitador por IP. Con un despliegue de esquema 2 lleva CORS (src/cors.ts);
 * con el 1, como en la 0.4.0, no.
 *
 * Sirve los pagos y las ejecuciones (`payment`, `execution`), de v1 y de v2: cada
 * evento lleva la versión de su formato en `schemaVersion`. Las credenciales de
 * residente que se indexan con el esquema 2 (`credential_issued`,
 * `credential_revoked`) no salen por aquí: ni sus eventos, ni sus fuentes, ni sus
 * huecos, y `?kind=` no las acepta. Son para `audit reconcile` (R7).
 *
 * Qué devuelve:
 *  - `events`: en el orden de la cadena. Para seguir leyendo se pasa en `after`
 *    el `id` del último (`nextAfter` lo trae cuando la página vino llena).
 *  - `throughLedger`: hasta qué ledger, incluido, están leídas TODAS las fuentes
 *    de la consulta. Los eventos de ledgers posteriores no se devuelven todavía
 *    aunque alguna fuente ya los tenga: cada fuente avanza por su cuenta, y así
 *    quien pagina con `after` no se salta nunca un evento que entra después con
 *    un id anterior. `null` si alguna fuente aún no ha leído nada.
 *  - `sources`: de dónde sale cada tipo de evento, desde qué ledger
 *    (`startLedger`) y hasta cuál lleva leído (`lastLedger`).
 *  - `complete` y `gaps`: `complete` es `true` cuando entre el `startLedger` de
 *    cada fuente y `throughLedger` no consta que falte nada. Si hay huecos van
 *    en `gaps` (los primeros; `gapCount` es el total) y `complete` es `false`.
 *
 * Las fechas van en segundos Unix y los enteros de 64 bits o más, como string
 * decimal: igual que en el resto de la API.
 */
import type { FastifyInstance } from "fastify";
import type { RouteContext } from "../app.js";
import { publicRead } from "../cors.js";
import { EVENT_KINDS, configuredEventSources } from "../events/sources.js";
import { type EventGap, type EventSource, type StoredEvent, readThrough } from "../events/store.js";
import { listEventsQuery, parseQuery } from "../schemas.js";

export const EVENT_LIST_DEFAULT = 100;

const seconds = (ms: number | null): number | null => (ms === null ? null : Math.floor(ms / 1000));

function describeEvent(event: StoredEvent) {
  return {
    id: event.id,
    kind: event.kind,
    schemaVersion: event.schemaVersion,
    contractId: event.contractId,
    ledger: event.ledger,
    closedAt: seconds(event.closedAt),
    txHash: event.txHash,
    eventIndex: event.eventIndex,
    territoryId: event.territoryId,
    payload: event.payload,
  };
}

function describeGap(gap: EventGap) {
  return {
    kind: gap.kind,
    contractId: gap.contractId,
    fromLedger: gap.fromLedger,
    toLedger: gap.toLedger,
    reason: gap.reason,
    detectedAt: seconds(gap.detectedAt),
  };
}

export function registerEventRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { config, state } = ctx;
  const store = state.events;
  const configured = configuredEventSources(config);

  const describeSource = (source: EventSource) => ({
    kind: source.kind,
    contractId: source.contractId,
    schemaVersion: source.schemaVersion,
    /** `false`: es de un despliegue anterior; ya no se lee, y lo que tiene se sigue sirviendo. */
    active: configured.some((spec) => spec.contractId === source.contractId && spec.kind === source.kind),
    startLedger: source.startLedger,
    lastLedger: source.lastLedger,
    updatedAt: seconds(source.updatedAt),
  });

  publicRead(app, config, "/v1/events", async (req) => {
    const query = parseQuery(listEventsQuery, req.query);
    const limit = query.limit ?? EVENT_LIST_DEFAULT;
    /* Los tipos de la consulta: el pedido o, sin `?kind=`, todos los que se sirven. Las fuentes, el
     * horizonte, los eventos y los huecos salen solo de esos: lo demás del índice no se ve aquí. */
    const kinds: readonly string[] = query.kind === undefined ? EVENT_KINDS : [query.kind];
    const sources = store.sources(kinds);
    const throughLedger = readThrough(
      configured.filter((spec) => kinds.includes(spec.kind)),
      sources,
    );
    const events =
      throughLedger === null
        ? []
        : store.list({ kind: kinds, territoryId: query.territoryId, after: query.after, throughLedger, limit });
    const gapCount = store.gapCount(kinds);
    const last = events[events.length - 1];
    return {
      ok: true,
      events: events.map(describeEvent),
      /* Para pedir la página siguiente con `after`; `null` si esta no vino llena. */
      nextAfter: last !== undefined && events.length === limit ? last.id : null,
      throughLedger,
      complete: throughLedger !== null && gapCount === 0,
      sources: sources.map(describeSource),
      gaps: store.gaps(kinds).map(describeGap),
      gapCount,
    };
  });
}
