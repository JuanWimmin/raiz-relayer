/**
 * Las fuentes del índice de eventos: qué contrato emite qué.
 *
 * Salen del archivo de despliegue, no de una variable: con los contratos v1,
 * el Pool emite `payment` y el Treasury, `execution`. Cada fuente lleva la
 * versión del formato de su evento, que es lo que elige el decodificador
 * (src/events/decode.ts).
 *
 * Con un despliegue de esquema 2 no hay fuentes todavía: los contratos de v2
 * emiten otros eventos (`payment_v2`, `execution_v2`…), y aplicarles los
 * decodificadores de v1 sería inventar. Sus fuentes y decodificadores entran
 * aparte (R6 del plan del SOW 2), con su contrato y su versión.
 */
import type { Config, ContractName } from "../config.js";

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

/** Las fuentes de un despliegue v1, a partir de sus contratos. */
export function eventSourcesFor(contracts: Pick<Record<ContractName, string>, "pool" | "treasury">): EventSourceSpec[] {
  return [
    { contractId: contracts.pool, kind: "payment", schemaVersion: 1, topic: "payment" },
    { contractId: contracts.treasury, kind: "execution", schemaVersion: 1, topic: "execution" },
  ];
}

/** Lo que se dice una vez al arrancar cuando el índice no tiene fuentes (esquema 2). */
export const EVENT_INDEX_NO_SOURCES_WARNING =
  "índice de eventos sin fuentes: el despliegue es de esquema 2 y los eventos de sus contratos todavía no se leen (los decodificadores de v1 no se les aplican); GET /v1/events responde como un índice vacío";

/**
 * Las fuentes que lee este relayer: las de v1 con un archivo de esquema 1, y
 * ninguna con uno de esquema 2 (ver la cabecera).
 */
export function configuredEventSources(config: Pick<Config, "deploymentsSchema" | "contracts">): EventSourceSpec[] {
  return config.deploymentsSchema === 1 ? eventSourcesFor(config.contracts) : [];
}
