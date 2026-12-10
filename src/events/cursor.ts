/**
 * El cursor de `getEvents` y el id de un evento, que tienen la misma forma:
 *
 *   <19 dígitos>-<10 dígitos>
 *
 * Los 19 primeros son un número de 64 bits con el ledger en los 32 bits altos y
 * la transacción y la operación en los bajos; los 10 últimos, la posición del
 * evento. Como van rellenos con ceros, ordenarlos como texto es ordenarlos por
 * la cadena.
 *
 * El índice solo saca de ahí dos cosas: en qué ledger está un cursor y si ese
 * ledger ya está leído entero. Medido contra el RPC 30.0.1 de testnet
 * (2026-12-09): cuando una página no se llena, el cursor que vuelve es el final
 * del último ledger recorrido (todos los bits bajos a uno y la posición
 * 4294967295); cuando se llena, es el id del último evento devuelto, y su
 * ledger puede tener más. Las notas de la versión 30.0.1 dicen lo mismo de otra
 * forma: para saber si se llegó a la punta, comparar el ledger del cursor con
 * `latestLedger`. La sonda (scripts/sonda.ts) lo vuelve a comprobar contra la
 * red en cada corrida.
 */

const SHAPE = /^(\d{19})-(\d{10})$/;
const LOW_BITS = 0xffff_ffffn;
const LAST_POSITION = 4_294_967_295;

export interface CursorPosition {
  /** El ledger al que apunta el cursor. */
  ledger: number;
  /** `true`: el cursor es el final de ese ledger, que ya está leído entero. */
  endOfLedger: boolean;
}

/** Lee un cursor o un id de evento. `undefined` si no tiene la forma esperada. */
export function parseCursor(cursor: string): CursorPosition | undefined {
  const match = SHAPE.exec(cursor);
  if (match === null) return undefined;
  const packed = BigInt(match[1] as string);
  const ledger = Number(packed >> 32n);
  if (ledger < 1) return undefined;
  return { ledger, endOfLedger: (packed & LOW_BITS) === LOW_BITS && Number(match[2]) === LAST_POSITION };
}

/** Hasta qué ledger (incluido) está todo leído con ese cursor. */
export function scannedThrough(position: CursorPosition): number {
  return position.endOfLedger ? position.ledger : position.ledger - 1;
}

/** ¿Tiene la forma de un id de evento? Es lo que acepta `after` en la API. */
export function isEventId(id: string): boolean {
  return parseCursor(id) !== undefined;
}

/** La posición del evento, tal como la da el RPC: los 10 últimos dígitos de su id. */
export function eventIndexOf(id: string): number {
  return Number(id.slice(-10));
}

/**
 * El menor y el mayor id posibles de un evento de los ledgers `fromLedger` a
 * `toLedger`, los dos incluidos: todo id de un evento de esos ledgers queda
 * entre los dos (comparados como texto, que es compararlos por la cadena).
 */
export function eventIdRange(fromLedger: number, toLedger: number): { first: string; last: string } {
  const packed = (n: bigint): string => n.toString().padStart(19, "0");
  return {
    first: `${packed(BigInt(fromLedger) << 32n)}-${"0".repeat(10)}`,
    last: `${packed((BigInt(toLedger) << 32n) | LOW_BITS)}-${"9".repeat(10)}`,
  };
}
