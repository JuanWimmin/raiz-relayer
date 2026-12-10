/**
 * La métrica del aporte (definición 9.5 del plan del SOW 2): de los pagos del
 * Pool en un tramo de ledgers, cuántos se hicieron con el interruptor del
 * aporte encendido.
 *
 *  - Cuenta los eventos `payment_v2` del Pool configurado entre `fromLedger` y
 *    `toLedger`, los dos incluidos, una vez por transacción y posición del
 *    evento: el mismo evento leído en dos páginas cuenta una vez.
 *  - `contributeOn` son los que llevan `contribute: true`, también los de
 *    aporte 0: el interruptor estaba encendido y el 2 % del precio redondeó a 0
 *    (el caso `rounds-to-zero` de los vectores).
 *  - `ratio` = `contributeOn / total`; sin ningún pago no hay proporción
 *    (`null`, y `noData`).
 *  - `complete` solo si se cumplen las tres cosas: la fuente empezó en
 *    `fromLedger` o antes, ya leyó hasta `toLedger`, y ningún hueco suyo toca el
 *    tramo. Si no, `incompleteReasons` dice cuáles fallan, en ese orden; si la
 *    fuente no existe, `no_source` y nada más.
 *
 * Solo lee lo que el índice ya tiene; no toca la red. La fuente se lee antes
 * que los pagos y los huecos: si ya había leído hasta `toLedger`, en el tramo
 * no puede entrar nada nuevo (ni un pago ni un hueco) y lo demás cuadra con
 * ella aunque otro proceso confirme una página entre medias.
 */
import type { EventSourceSpec } from "./sources.js";
import type { EventGap, EventSource, EventStore } from "./store.js";

/**
 * Ancho máximo del tramo, en ledgers: con un ledger cada ~5 s, unos 58 días.
 * Una semana son unos 121 000. Es un tope para que una sola petición pública
 * no recorra el índice entero; quien quiera más pide varios tramos.
 */
export const METRIC_MAX_RANGE_LEDGERS = 1_000_000;

/** Por qué una métrica no es completa. */
export type IncompleteReason =
  /** El índice todavía no tiene la fuente de los pagos de v2 de este Pool. */
  | "no_source"
  /** La fuente empezó a leer después de `fromLedger`: lo anterior no lo tiene. */
  | "starts_after_from"
  /** La fuente todavía no leyó hasta `toLedger`. */
  | "not_read_through"
  /** Un hueco de la fuente toca el tramo. */
  | "gaps";

export interface ContributionMetric {
  /** El Pool configurado. */
  contractId: string;
  fromLedger: number;
  toLedger: number;
  total: number;
  contributeOn: number;
  ratio: number | null;
  noData: boolean;
  complete: boolean;
  incompleteReasons: IncompleteReason[];
  source: EventSource | null;
  /** Los primeros huecos de la fuente que tocan el tramo; `gapCount` es el total. */
  gaps: EventGap[];
  gapCount: number;
}

/**
 * La métrica de un tramo, con la fuente de los pagos de v2 del Pool
 * (`payments`: su contrato, su tipo y su versión).
 */
export function contributionMetric(
  store: EventStore,
  payments: Pick<EventSourceSpec, "contractId" | "kind" | "schemaVersion">,
  fromLedger: number,
  toLedger: number,
): ContributionMetric {
  const range = { contractId: payments.contractId, fromLedger, toLedger };
  const found = store.source(payments.contractId, payments.kind);
  /* Una fuente de este Pool con otra versión del formato no es la de los pagos de v2: sus eventos
   * no tienen interruptor. El indexador tampoco la toca (SOURCE_MISMATCH). */
  if (found === undefined || found.schemaVersion !== payments.schemaVersion) {
    return { ...range, total: 0, contributeOn: 0, ratio: null, noData: true, complete: false, incompleteReasons: ["no_source"], source: null, gaps: [], gapCount: 0 };
  }

  const reasons: IncompleteReason[] = [];
  if (found.startLedger > fromLedger) reasons.push("starts_after_from");
  if (found.lastLedger === null || found.lastLedger < toLedger) reasons.push("not_read_through");
  const { total, contributeOn } = store.contributionCounts(found.id, fromLedger, toLedger);
  const gapCount = store.gapCountTouching(found.id, fromLedger, toLedger);
  if (gapCount > 0) reasons.push("gaps");
  return {
    ...range,
    total,
    contributeOn,
    ratio: total === 0 ? null : contributeOn / total,
    noData: total === 0,
    complete: reasons.length === 0,
    incompleteReasons: reasons,
    source: found,
    gaps: gapCount === 0 ? [] : store.gapsTouching(found.id, fromLedger, toLedger),
    gapCount,
  };
}
