/**
 * Los vectores de los contratos v2, copiados byte a byte del monorepo en
 * test/fixtures/vectors/ (de qué commit salen y cómo se actualizan está en
 * test/events/vectors.test.ts, que comprueba su SHA-256).
 *
 *  - events.json: un ejemplo de cada evento de los contratos, como lo entrega
 *    `getEvents` (cada tema y los datos en XDR base64) y ya decodificado.
 *  - payment_v2.json: cinco pagos, cada uno con su llamada y su evento
 *    `payment_v2`.
 *
 * De aquí salen los eventos de v2 de los tests del índice, de la API y de la
 * métrica: el XDR es el que emiten los contratos de verdad, no uno armado a
 * mano. Y lo que se espera de cada evento sale del mismo archivo (`expectedOf`).
 */
import { readFileSync } from "node:fs";
import type { rpc as sdkRpc } from "@stellar/stellar-sdk";
import { type DeploymentV2, deploymentV2 } from "./deployments.js";
import { type EventAt, envelope } from "./events.js";

type RawEvent = sdkRpc.Api.RawEventResponse;

export interface VectorTopic {
  name: string;
  type: string;
  value: unknown;
  xdr: string;
}

export interface VectorField {
  name: string;
  type: string;
  value: unknown;
}

export interface VectorEvent {
  name: string;
  contract_id: string;
  topics: VectorTopic[];
  data: { xdr: string; fields: VectorField[] };
}

interface Territory {
  slug: string;
  name: string;
  id: string;
}

export interface EventsVectors {
  schema: string;
  addresses: Record<string, string>;
  territory: Territory;
  events: Array<{ contract: string; function: string; event: VectorEvent }>;
}

export interface PaymentCase {
  name: string;
  test: string;
  description: string;
  invocation: { contract_id: string; function: string; args: Array<{ name: string; type: string; value: unknown }> };
  returns: { name: string; type: string; value: unknown };
  event: VectorEvent;
}

export interface PaymentVectors {
  schema: string;
  contribution_bps: number;
  addresses: Record<string, string>;
  territory: Territory;
  cases: PaymentCase[];
}

/** Las copias, tal cual. */
export const VECTOR_FILES = ["events.json", "payment_v2.json"] as const;

export function vectorFileBytes(name: (typeof VECTOR_FILES)[number]): Buffer {
  return readFileSync(new URL(`../fixtures/vectors/${name}`, import.meta.url));
}

export const EVENTS = JSON.parse(vectorFileBytes("events.json").toString("utf8")) as EventsVectors;
export const PAYMENTS = JSON.parse(vectorFileBytes("payment_v2.json").toString("utf8")) as PaymentVectors;

/** Una dirección de los vectores por su papel: `pool`, `governance`, `treasury`, `payer`, `merchant`… */
export function addr(role: string): string {
  const value = EVENTS.addresses[role];
  if (value === undefined) throw new Error(`events.json no trae la dirección de "${role}"`);
  return value;
}

/** El único ejemplo de ese evento en events.json. */
export function vectorEvent(name: string): VectorEvent {
  const found = EVENTS.events.filter((entry) => entry.event.name === name);
  if (found.length !== 1) throw new Error(`events.json trae ${found.length} ejemplos de "${name}"`);
  return (found[0] as { event: VectorEvent }).event;
}

/** El caso de payment_v2.json con ese nombre. */
export function paymentCase(name: string): PaymentCase {
  const found = PAYMENTS.cases.find((c) => c.name === name);
  if (found === undefined) throw new Error(`payment_v2.json no trae el caso "${name}"`);
  return found;
}

/** Un argumento de la llamada de un caso de payment_v2.json. */
export function argOf(c: PaymentCase, name: string): unknown {
  const arg = c.invocation.args.find((a) => a.name === name);
  if (arg === undefined) throw new Error(`el caso "${c.name}" no trae el argumento "${name}"`);
  return arg.value;
}

/** Un valor ya decodificado del evento, por su nombre: un tema o un dato. */
export function valueOf(vector: VectorEvent, name: string): unknown {
  const found = [...vector.topics, ...vector.data.fields].find((item) => item.name === name);
  if (found === undefined) throw new Error(`el evento "${vector.name}" no trae "${name}"`);
  return found.value;
}

/** `proposal_id` → `proposalId`: así se llaman los datos en la API. */
export const camel = (name: string): string => name.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());

/**
 * Lo que el decodificador tiene que devolver de un evento de v2, sacado del
 * propio vector: el territorio y, en `payload`, los demás temas (sin el nombre
 * del evento) y todos los datos, cada uno por su nombre en camelCase.
 */
export function expectedOf(vector: VectorEvent): { territoryId: string; payload: Record<string, unknown> } {
  const payload: Record<string, unknown> = {};
  for (const topic of vector.topics) {
    if (topic.name !== "event" && topic.name !== "territory") payload[camel(topic.name)] = topic.value;
  }
  for (const field of vector.data.fields) payload[camel(field.name)] = field.value;
  return { territoryId: valueOf(vector, "territory") as string, payload };
}

/** Los temas y los datos del vector, como los recibe `decodeEvent`. */
export function rawParts(vector: VectorEvent): { topic: string[]; value: string } {
  return { topic: vector.topics.map((topic) => topic.xdr), value: vector.data.xdr };
}

/** El evento del vector como lo entregaría `getEvents` en esa posición: de su contrato, salvo que se diga otro. */
export function rawOf(vector: VectorEvent, at: EventAt, contractId: string = vector.contract_id): RawEvent {
  const { topic, value } = rawParts(vector);
  return envelope(at, contractId, topic, value);
}

/**
 * Un despliegue de esquema 2 con los cinco contratos de los vectores, para que
 * sus eventos sean de los contratos configurados. Lo demás (las claves, el
 * activo, el pool de Blend) es el de `deploymentV2`.
 */
export function deploymentWithVectorContracts(): DeploymentV2 {
  const v2 = deploymentV2();
  for (const name of ["pool", "governance", "treasury", "rewards", "yield_adapter"] as const) {
    v2.json.contracts[name].id = addr(name);
  }
  return v2;
}
