/**
 * Las fuentes del índice de eventos: qué contrato emite qué.
 *
 * Salen del archivo de despliegue, no de la configuración: con los contratos
 * v1, el Pool emite `payment` y el Treasury, `execution`. Cada fuente lleva la
 * versión del formato de su evento, que es lo que elige el decodificador
 * (src/events/decode.ts). Los eventos de v2 (`payment_v2`, `execution_v2`)
 * entran con el relayer 0.5.0 como fuentes nuevas, con su contrato y su versión.
 */
import type { Deployments } from "../config.js";

/** Tipos de evento que este relayer sabe indexar. */
export const EVENT_KINDS = ["payment", "execution"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export interface EventSourceSpec {
  /** Contrato que emite el evento (C…). */
  contractId: string;
  kind: EventKind;
  /** Versión del formato del evento en ese contrato. */
  schemaVersion: number;
  /** Primer tema del evento: un símbolo que pone el contrato. */
  topic: string;
}

/** Las fuentes de un despliegue v1. */
export function eventSourcesFor(deployments: Pick<Deployments, "pool" | "treasury">): EventSourceSpec[] {
  return [
    { contractId: deployments.pool, kind: "payment", schemaVersion: 1, topic: "payment" },
    { contractId: deployments.treasury, kind: "execution", schemaVersion: 1, topic: "execution" },
  ];
}
