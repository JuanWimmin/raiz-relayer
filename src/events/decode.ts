/**
 * Decodificadores de los eventos de los contratos, uno por tipo y versión.
 *
 * Versión 1, tal como la emiten los contratos v1 desplegados (comprobada contra
 * eventos reales de testnet, que están en test/fixtures/events-v1.json). Los
 * datos son una tupla:
 *
 *   payment    temas  [Symbol "payment", BytesN<32> barrio]
 *              datos  (Address visitante, Address comercio, i128 monto, i128 propina)
 *   execution  temas  [Symbol "execution", BytesN<32> barrio]
 *              datos  (u64 propuesta, i128 monto, Address destinatario)
 *
 * Versión 2, la de los contratos v2, tal como la fijan sus vectores
 * (contracts/vectors/ del monorepo; copias en test/fixtures/vectors/). Los
 * datos son un mapa, y cada dato se lee por su nombre:
 *
 *   payment             temas  [Symbol "payment_v2", BytesN<32> territorio, Address comercio]
 *                       datos  { asset: Address, contribute: bool, contribution: i128, price: i128 }
 *   execution           temas  [Symbol "execution_v2", BytesN<32> territorio]
 *                       datos  { amount: i128, proposal_id: u64, recipient: Address }
 *   credential_issued   temas  [Symbol "credential_issued", BytesN<32> territorio, Address residente]
 *                       datos  { issued_at: u64 }
 *   credential_revoked  temas  [Symbol "credential_revoked", BytesN<32> territorio, Address residente]
 *                       datos  { issued_at: u64 }
 *
 * Lo que sale de aquí es el territorio y un `payload` con los demás temas y los
 * datos por su nombre en camelCase (`proposal_id` → `proposalId`). De un pago
 * de v1 NO se guarda la dirección de quien pagó: sale `{ merchant, amount, tip }`.
 * En v2 quien paga ni siquiera va en el evento (D-21).
 *
 * Decodificar es estricto y solo de forma: el número y el tipo de cada tema, y
 * cada dato con su tipo —todas las claves y ninguna más—, tienen que ser
 * exactamente los de arriba. Lo que no cuadra lanza `EventDecodeError` y el
 * indexador lo anota como hueco; no se adivina. Los enteros de 64 bits o más
 * salen como string decimal, igual que los montos del resto de la API; el
 * interruptor del aporte, como booleano.
 */
import { Address, StrKey, scValToBigInt, xdr } from "@stellar/stellar-sdk";
import type { EventKind } from "./sources.js";

/** Lo decodificado de un evento, por nombre: texto (direcciones y enteros en decimal) o un booleano. */
export type EventPayload = Record<string, string | boolean>;

/** Lo que el índice guarda de un evento. */
export interface DecodedEvent {
  /** El territorio (en v1, el barrio), en hex de 64 caracteres. */
  territoryId: string;
  payload: EventPayload;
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

/** Comprueba cuántos temas hay y el nombre del evento, y devuelve el territorio (el segundo tema). */
function territoryOf(topics: readonly xdr.ScVal[], name: string, count = 2): string {
  if (topics.length !== count) fail(`se esperaban ${count} temas y llegaron ${topics.length}`);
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
 * Los datos de un evento de v2: un mapa con exactamente estas claves, cada una
 * un símbolo y una sola vez. Devuelve cada valor por su clave. Faltar una o
 * sobrar una es no tener la forma del evento.
 */
function fieldsOf<K extends string>(value: xdr.ScVal, keys: readonly K[]): Record<K, xdr.ScVal> {
  if (value.type !== "scvMap" || value.map === null) fail(`los datos son ${value.type} y se esperaba un mapa`);
  const found = new Map<string, xdr.ScVal>();
  for (const entry of value.map) {
    if (entry.key.type !== "scvSymbol") fail(`una clave de los datos es ${entry.key.type} y se esperaba un símbolo`);
    const key = entry.key.sym.toString();
    if (found.has(key)) fail(`el dato "${key}" está repetido`);
    found.set(key, entry.val);
  }
  const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(", ");
  const missing = keys.filter((key) => !found.has(key));
  if (missing.length > 0) fail(`faltan datos: ${quoted(missing)}`);
  const extra = [...found.keys()].filter((key) => !(keys as readonly string[]).includes(key));
  if (extra.length > 0) fail(`sobran datos: ${quoted(extra)}`);
  return Object.fromEntries(keys.map((key) => [key, found.get(key)])) as Record<K, xdr.ScVal>;
}

/** Cómo se nombra un dato de v2 en los mensajes. */
const dataField = (key: string): string => `el dato "${key}"`;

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

function bool(value: xdr.ScVal, field: string): boolean {
  if (value.type !== "scvBool") fail(`${field} es ${value.type} y se esperaba un booleano`);
  return value.b;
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

const paymentV2: Decoder = (topics, value) => {
  const territoryId = territoryOf(topics, "payment_v2", 3);
  const merchant = address(topics[2] as xdr.ScVal, "el tercer tema");
  const data = fieldsOf(value, ["asset", "contribute", "contribution", "price"]);
  return {
    territoryId,
    payload: {
      merchant,
      asset: address(data.asset, dataField("asset")),
      price: i128(data.price, dataField("price")),
      contribution: i128(data.contribution, dataField("contribution")),
      contribute: bool(data.contribute, dataField("contribute")),
    },
  };
};

const executionV2: Decoder = (topics, value) => {
  const territoryId = territoryOf(topics, "execution_v2");
  const data = fieldsOf(value, ["amount", "proposal_id", "recipient"]);
  return {
    territoryId,
    payload: {
      proposalId: u64(data.proposal_id, dataField("proposal_id")),
      amount: i128(data.amount, dataField("amount")),
      recipient: address(data.recipient, dataField("recipient")),
    },
  };
};

/** `credential_issued` y `credential_revoked` tienen la misma forma; cada uno exige su nombre. */
const credentialV2 =
  (name: "credential_issued" | "credential_revoked"): Decoder =>
  (topics, value) => {
    const territoryId = territoryOf(topics, name, 3);
    const resident = address(topics[2] as xdr.ScVal, "el tercer tema");
    const data = fieldsOf(value, ["issued_at"]);
    return { territoryId, payload: { resident, issuedAt: u64(data.issued_at, dataField("issued_at")) } };
  };

const DECODERS: Readonly<Record<string, Decoder>> = {
  "payment/1": paymentV1,
  "execution/1": executionV1,
  "payment/2": paymentV2,
  "execution/2": executionV2,
  "credential_issued/2": credentialV2("credential_issued"),
  "credential_revoked/2": credentialV2("credential_revoked"),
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
