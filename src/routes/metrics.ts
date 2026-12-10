/**
 * GET /v1/metrics/contribution — la métrica del aporte (src/events/metric.ts).
 *
 *   GET /v1/metrics/contribution ?fromLedger= &toLedger=
 *
 * Pública, de solo lectura y sin red, como `/v1/events`: cuenta lo que el índice
 * de eventos ya tiene. Solo existe con un despliegue de esquema 2 (con el 1 no
 * hay pagos de v2 que contar, y responde el 404 de cualquier ruta que no
 * existe). Lleva CORS (src/cors.ts). La forma de la respuesta, para el panel
 * (D2) y el job `metric`, está en docs/api.md.
 *
 * Los dos parámetros son obligatorios: números de ledger en decimal, enteros no
 * negativos y sin ceros a la izquierda, `fromLedger <= toLedger`, y como mucho
 * `METRIC_MAX_RANGE_LEDGERS` ledgers en el tramo (los dos extremos incluidos).
 * Las fechas van en segundos Unix, como en el resto de la API.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { RouteContext } from "../app.js";
import { MAX_LEDGER } from "../config.js";
import { publicRead } from "../cors.js";
import { METRIC_MAX_RANGE_LEDGERS, contributionMetric } from "../events/metric.js";
import { configuredEventSources } from "../events/sources.js";
import { parseQuery } from "../schemas.js";

const seconds = (ms: number | null): number | null => (ms === null ? null : Math.floor(ms / 1000));

const ledger = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,9})$/, "debe ser un número de ledger: un entero no negativo, en decimal y sin ceros a la izquierda")
  .transform(Number)
  .refine((n) => n <= MAX_LEDGER, `debe ser un número de ledger: como mucho ${MAX_LEDGER}`);

/** `GET /v1/metrics/contribution`. Estricto: un parámetro que no esté aquí se rechaza. */
export const contributionQuery = z
  .strictObject({ fromLedger: ledger, toLedger: ledger })
  .refine((q) => q.fromLedger <= q.toLedger, { message: "fromLedger no puede ser mayor que toLedger", path: ["toLedger"] })
  .refine((q) => q.toLedger - q.fromLedger + 1 <= METRIC_MAX_RANGE_LEDGERS, {
    message: `el tramo no puede tener más de ${METRIC_MAX_RANGE_LEDGERS} ledgers`,
    path: ["toLedger"],
  });

export function registerMetricRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { config, state } = ctx;
  // La fuente de los pagos de v2 del Pool configurado. Con el esquema 1 no la hay, y la ruta no existe.
  const payments = configuredEventSources(config).find((spec) => spec.kind === "payment" && spec.schemaVersion === 2);
  if (payments === undefined) return;

  publicRead(app, config, "/v1/metrics/contribution", async (req) => {
    const query = parseQuery(contributionQuery, req.query);
    const metric = contributionMetric(state.events, payments, query.fromLedger, query.toLedger);
    return {
      ok: true,
      contractId: metric.contractId,
      fromLedger: metric.fromLedger,
      toLedger: metric.toLedger,
      total: metric.total,
      contributeOn: metric.contributeOn,
      ratio: metric.ratio,
      noData: metric.noData,
      complete: metric.complete,
      incompleteReasons: metric.incompleteReasons,
      source:
        metric.source === null
          ? null
          : { startLedger: metric.source.startLedger, lastLedger: metric.source.lastLedger, updatedAt: seconds(metric.source.updatedAt) },
      gaps: metric.gaps.map((gap) => ({ fromLedger: gap.fromLedger, toLedger: gap.toLedger, reason: gap.reason, detectedAt: seconds(gap.detectedAt) })),
      gapCount: metric.gapCount,
    };
  });
}
