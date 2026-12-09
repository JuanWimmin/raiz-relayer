/**
 * Decodificadores de los eventos de los contratos, uno por tipo y versión.
 *
 * Formatos de v1, tal como los emiten los contratos desplegados (y comprobados
 * contra eventos reales de testnet, que están en test/fixtures/events-v1.json):
 *
 *   payment    temas  [Symbol "payment", BytesN<32> barrio]
 *              datos  (Address visitante, Address comercio, i128 monto, i128 propina)
 *   execution  temas  [Symbol "execution", BytesN<32> barrio]
 *              datos  (u64 propuesta, i128 monto, Address destinatario)
 *
 * De un pago NO se guarda la dirección de quien pagó: lo que sale de aquí es
 * `{ merchant, amount, tip }` y su territorio. La transacción sigue siendo
 * pública en la cadena; el relayer no la copia a su base.
 *
 * Decodificar es estricto y solo de forma: el número y el tipo de cada tema y
 * de cada dato tienen que ser exactamente los de arriba. Lo que no cuadra lanza
 * `EventDecodeError` y el indexador lo anota como hueco; no se adivina. Los
 * enteros de 64 bits o más salen como string decimal, igual que los montos del
 * resto de la API.
 */
import { Address, StrKey, scValToBigInt, xdr } from "@stellar/stellar-sdk";
import type { EventKind } from "./sources.js";

/** Lo que el índice guarda de un evento. */
export interface DecodedEvent {
  /** El territorio (en v1, el barrio), en hex de 64 caracteres. */
  territoryId: string;
  payload: Record<string, string>;
}

/** El evento no tiene la forma que su contrato y su versión dicen. */
export class EventDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EventDecodeError";
  }
}

type Decoder = (topics: readonly xdr.ScVal[], value: xdr.ScVal) => DecodedEvent;

function fail(what: string): never {
  throw new EventDecodeError(what);
}

function territoryOf(topics: readonly xdr.ScVal[], name: string): string {
  if (topics.length !== 2) fail(`se esperaban 2 temas y llegaron ${topics.length}`);
  const [symbol, territory] = topics as [xdr.ScVal, xdr.ScVal];
  if (symbol.type !== "scvSymbol" || symbol.sym.toString() !== name) fail(`el primer tema no es el símbolo "${name}"`);
  if (territory.type !== "scvBytes") fail(`el segundo tema es ${territory.type} y se esperaban 32 bytes`);
  const bytes = territory.bytes.value;
  if (bytes.length !== 32) fail(`el territorio mide ${bytes.length} bytes y se esperaban 32`);
  return Buffer.from(bytes).toString("hex");
}

function tupleOf(value: xdr.ScVal, size: number): readonly xdr.ScVal[] {
  if (value.type !== "scvVec" || value.vec === null) fail(`los datos son ${value.type} y se esperaba una tupla`);
  if (value.vec.length !== size) fail(`la tupla trae ${value.vec.length} datos y se esperaban ${size}`);
  return value.vec;
}

/**
 * Una cuenta (G…) o un contrato (C…): lo único que un contrato puede recibir
 * como `Address`. El XDR admite más tipos de dirección (cuenta multiplexada,
 * saldo reclamable, fondo de liquidez); aquí no se esperan y no se aceptan.
 */
function address(value: xdr.ScVal, field: string): string {
  if (value.type !== "scvAddress") fail(`${field} es ${value.type} y se esperaba una dirección`);
  const strkey = Address.fromScVal(value).toString();
  if (!StrKey.isValidEd25519PublicKey(strkey) && !StrKey.isValidContract(strkey)) {
    fail(`${field} no es una cuenta ni un contrato`);
  }
  return strkey;
}

function i128(value: xdr.ScVal, field: string): string {
  if (value.type !== "scvI128") fail(`${field} es ${value.type} y se esperaba un i128`);
  return scValToBigInt(value).toString();
}

function u64(value: xdr.ScVal, field: string): string {
  if (value.type !== "scvU64") fail(`${field} es ${value.type} y se esperaba un u64`);
  return value.u64.toString();
}

const paymentV1: Decoder = (topics, value) => {
  const territoryId = territoryOf(topics, "payment");
  const [visitor, merchant, amount, tip] = tupleOf(value, 4) as [xdr.ScVal, xdr.ScVal, xdr.ScVal, xdr.ScVal];
  // Se comprueba que está y que es una dirección, y no se guarda.
  address(visitor, "el visitante");
  return {
    territoryId,
    payload: { merchant: address(merchant, "el comercio"), amount: i128(amount, "el monto"), tip: i128(tip, "la propina") },
  };
};

const executionV1: Decoder = (topics, value) => {
  const territoryId = territoryOf(topics, "execution");
  const [proposalId, amount, recipient] = tupleOf(value, 3) as [xdr.ScVal, xdr.ScVal, xdr.ScVal];
  return {
    territoryId,
    payload: {
      proposalId: u64(proposalId, "la propuesta"),
      amount: i128(amount, "el monto"),
      recipient: address(recipient, "el destinatario"),
    },
  };
};

const DECODERS: Readonly<Record<string, Decoder>> = {
  "payment/1": paymentV1,
  "execution/1": executionV1,
};

/** ¿Hay decodificador para ese tipo y esa versión? */
export function canDecode(kind: EventKind, schemaVersion: number): boolean {
  return Object.hasOwn(DECODERS, `${kind}/${schemaVersion}`);
}

/**
 * Decodifica un evento a partir de sus temas y sus datos en XDR base64, que es
 * como los entrega `getEvents`. Lanza `EventDecodeError` si no tiene la forma
 * esperada, también cuando el base64 o el XDR no se pueden leer.
 */
export function decodeEvent(
  source: { kind: EventKind; schemaVersion: number },
  raw: { topic?: readonly string[] | undefined; value: string },
): DecodedEvent {
  const decoder = DECODERS[`${source.kind}/${source.schemaVersion}`];
  if (decoder === undefined) fail(`no hay decodificador para ${source.kind} versión ${source.schemaVersion}`);
  let topics: xdr.ScVal[];
  let value: xdr.ScVal;
  try {
    topics = (raw.topic ?? []).map((topic) => xdr.ScVal.fromXdr(topic, "base64"));
    value = xdr.ScVal.fromXdr(raw.value, "base64");
  } catch (e) {
    fail(`el XDR del evento no se puede leer: ${(e as Error).message}`);
  }
  try {
    return decoder(topics, value);
  } catch (e) {
    if (e instanceof EventDecodeError) throw e;
    // Una dirección de un tipo que el SDK no sabe escribir, por ejemplo.
    fail(`no se pudo leer un dato del evento: ${(e as Error).message}`);
  }
}
