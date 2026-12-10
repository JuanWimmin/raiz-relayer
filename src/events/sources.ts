/**
 * Las fuentes del índice de eventos: qué contrato emite qué.
 *
 * Salen del archivo de despliegue, no de una variable. Cada fuente es un
 * contrato, un tipo de evento, la versión del formato de ese evento en ese
 * contrato (lo que elige el decodificador, src/events/decode.ts) y su primer
 * tema, el símbolo con el que se pide a `getEvents` (D-14 del plan del SOW 2).
 *
 *  - Esquema 1 (contratos v1): el Pool emite `payment` y el Treasury,
 *    `execution`. Versión 1.
 *  - Esquema 2 (contratos v2): el Pool emite `payment_v2`, el Treasury
 *    `execution_v2` y Governance `credential_issued` y `credential_revoked`.
 *    Versión 2. Los decodificadores de v1 no se aplican a estos contratos ni
 *    los de v2 a los de v1: cada fuente lleva su versión.
 *
 * Los pagos y las ejecuciones de las dos versiones se sirven en
 * `GET /v1/events` con el mismo tipo (`payment`, `execution`) y su versión en
 * `schemaVersion`. Las credenciales se indexan para `audit reconcile` (R7) y
 * NO se sirven: llevan la dirección de un residente, y esa ruta es pública.
 * `EVENT_KINDS` son los tipos que sí se sirven.
 */
import type { Config, ContractName } from "../config.js";

/** Tipos de evento que sirve `GET /v1/events` (y que acepta su `?kind=`). */
export const EVENT_KINDS = ["payment", "execution"] as const;
export type PublicEventKind = (typeof EVENT_KINDS)[number];
/** Tipos de evento que se indexan y no se sirven en la API pública. */
export const CREDENTIAL_EVENT_KINDS = ["credential_issued", "credential_revoked"] as const;
/** Tipos de evento que este relayer sabe indexar. */
export type EventKind = PublicEventKind | (typeof CREDENTIAL_EVENT_KINDS)[number];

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

/** Las fuentes de un despliegue v2, a partir de sus contratos (la forma de cada evento está en los vectores de los contratos). */
export function eventSourcesV2For(contracts: Pick<Record<ContractName, string>, "pool" | "treasury" | "governance">): EventSourceSpec[] {
  return [
    { contractId: contracts.pool, kind: "payment", schemaVersion: 2, topic: "payment_v2" },
    { contractId: contracts.treasury, kind: "execution", schemaVersion: 2, topic: "execution_v2" },
    { contractId: contracts.governance, kind: "credential_issued", schemaVersion: 2, topic: "credential_issued" },
    { contractId: contracts.governance, kind: "credential_revoked", schemaVersion: 2, topic: "credential_revoked" },
  ];
}

/**
 * Lo que se dice una vez al arrancar si el índice no tiene fuentes. Con los dos
 * esquemas que existen no pasa; queda por si un despliegue no tuviera ningún
 * contrato cuyos eventos sepa leer esta versión.
 */
export const EVENT_INDEX_NO_SOURCES_WARNING =
  "índice de eventos sin fuentes: esta versión no sabe leer los eventos de ninguno de los contratos del despliegue; GET /v1/events responde como un índice vacío";

/** Las fuentes que lee este relayer: las de v1 con un archivo de esquema 1, y las de v2 con uno de esquema 2. */
export function configuredEventSources(config: Pick<Config, "deploymentsSchema" | "contracts">): EventSourceSpec[] {
  return config.deploymentsSchema === 1 ? eventSourcesFor(config.contracts) : eventSourcesV2For(config.contracts);
}
