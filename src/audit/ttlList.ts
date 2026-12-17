/**
 * La lista de las credenciales vivas para la CLI de TTL del monorepo
 * (`raiz-relayer audit ttl-list`; plan del SOW 2, 10.2). La clase `Credential`
 * del Governance se enumera con la regla `list`: la cadena no guarda ningún
 * índice de residentes, así que la lista la da quien opera, y la saca de aquí.
 *
 * Una credencial está viva si el último evento de su residente en ese
 * Governance, en el orden de la cadena, es `credential_issued`. Quién la emitió
 * no importa: el evento no lo dice, y las del admin de un territorio también
 * viven en la cadena. Revocar borra la entrada (contracts/governance), así que
 * una revocada no tiene clave que mantener.
 *
 * Lee lo mismo que `audit reconcile` (`readSnapshot`): las dos fuentes del
 * índice con sus huecos, los eventos y los canjes de la base. Solo lee.
 *
 * La lista llega hasta `ledger`: lo que leyeron las dos fuentes. Lo que una
 * leyó más allá queda para la próxima exportación; si no, una revocación aún
 * sin leer dejaría pasar una credencial que ya no existe.
 *
 * Puede estar incompleta, y entonces sale igual y lo dice (sale con 3):
 *  - si una fuente no cubre el tramo que va del principio a `ledger`: huecos,
 *    lo que no ha leído, o un índice que empezó tarde. El principio es
 *    `--from-ledger` (el ledger del despliegue del Governance, si se sabe) o,
 *    sin él, lo más antiguo que conoce la base: el `start_ledger` de las
 *    fuentes, el primer evento y el primer canje o la primera revocación de ese
 *    Governance. Un canje anterior al índice delata que empezó tarde; sin
 *    canjes así, solo `--from-ledger` lo puede decir;
 *  - si un evento no trae un residente que sea una dirección.
 * Si no hay nada que dar (el índice no tiene las emisiones de ese Governance,
 * no ha leído nada, o no ha llegado a `--from-ledger`), no hay lista: es un
 * error.
 */
import { StrKey } from "@stellar/stellar-sdk";
import { type Range, type ReconcileSnapshot, type SourceCoverage, coverageOf } from "./reconcile.js";

/** Códigos de salida de `audit ttl-list`: la misma convención que `audit reconcile`. */
export const TTL_LIST_EXIT = {
  /** La lista está completa: el índice cubre el tramo entero. */
  ok: 0,
  /** Uso incorrecto (lo decide la CLI, antes de leer nada). */
  usage: 2,
  /** La lista sale, pero puede estar incompleta: el aviso dice por qué. */
  incomplete: 3,
  /** No hay lista: el despliegue no es de v2 o no se lee, la base no está, o el índice no tiene nada que dar. */
  failed: 4,
} as const;

/** El formato que lee tools/ttl/src/lists.ts. */
export const TTL_LIST_SCHEMA = "raiz-ttl-list/1";
/** El nombre de la lista en el manifiesto de TTL (`enumerate: { rule: "list", list: "credentials" }`). */
export const CREDENTIALS_LIST = "credentials";
/** La clase del Governance que enumera. */
export const CREDENTIAL_VARIANT = "Credential";

/** El archivo, con sus campos en el orden del formato. */
export interface TtlList {
  schema: typeof TTL_LIST_SCHEMA;
  list: typeof CREDENTIALS_LIST;
  /** El Governance del despliegue. */
  contract: string;
  variant: typeof CREDENTIAL_VARIANT;
  /** Hasta qué ledger leyeron las dos fuentes del índice. */
  ledger: number;
  /** Un elemento por credencial viva, con su residente; ordenados y sin repetidos. */
  items: string[][];
}

export interface TtlListResult {
  list: TtlList;
  exitCode: 0 | 3;
  /** El tramo que debe cubrir el índice, con los dos extremos incluidos. */
  range: Range;
  /** ¿Salió de `--from-ledger`? Si no, de lo más antiguo que conoce la base. */
  fromGiven: boolean;
  coverage: { issued: SourceCoverage; revoked: SourceCoverage };
  /** Eventos sin un residente que sea una dirección: no entran, y la lista puede estar incompleta. */
  unreadable: number;
}

/** No hay lista que dar. */
export class TtlListError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TtlListError";
  }
}

const isAddress = (text: string): boolean => StrKey.isValidEd25519PublicKey(text) || StrKey.isValidContract(text);

/** Las credenciales vivas de lo leído (`readSnapshot`), y si el índice las cubre todas. */
export function credentialList(snapshot: ReconcileSnapshot, options: { fromLedger?: number | undefined } = {}): TtlListResult {
  const { governance, sources } = snapshot;
  const issued = sources.issued;
  if (issued === undefined) {
    throw new TtlListError(
      `el índice no tiene las credenciales emitidas del Governance ${governance} (credential_issued): no hay lista que dar. ` +
        'Comprueba DEPLOYMENTS_FILE y que el indexador corra (docs/operations.md, "Índice de eventos").',
    );
  }
  if (issued.lastLedger === null) {
    throw new TtlListError(`el índice de credential_issued del Governance ${governance} todavía no ha leído ningún ledger: no hay lista que dar.`);
  }
  const revokedLast = sources.revoked?.lastLedger ?? null;
  const ledger = revokedLast === null ? issued.lastLedger : Math.min(issued.lastLedger, revokedLast);

  const lows = [issued.startLedger, ...(sources.revoked === undefined ? [] : [sources.revoked.startLedger])];
  for (const item of [...snapshot.events, ...snapshot.rows.filter((row) => row.contract === governance)]) {
    if (item.ledger !== null) lows.push(item.ledger);
  }
  const fromLedger = options.fromLedger ?? Math.min(...lows);
  if (fromLedger > ledger) {
    throw new TtlListError(
      `el índice de las credenciales del Governance ${governance} solo ha leído hasta el ledger ${ledger}, antes de --from-ledger ${fromLedger}: ` +
        "todavía no puede decir qué credenciales hay.",
    );
  }
  const range = { fromLedger, toLedger: ledger };

  // El último evento de cada residente, en el orden de la cadena, hasta `ledger`.
  const last = new Map<string, "issued" | "revoked">();
  let unreadable = 0;
  for (const event of snapshot.events) {
    if (event.ledger > ledger) continue;
    if (event.resident === null || !isAddress(event.resident)) {
      unreadable += 1;
      continue;
    }
    last.set(event.resident, event.side);
  }
  const alive = [...last].filter(([, side]) => side === "issued").map(([resident]) => resident);
  alive.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const coverage = { issued: coverageOf(issued, range), revoked: coverageOf(sources.revoked, range) };
  const complete = coverage.issued.uncovered.length === 0 && coverage.revoked.uncovered.length === 0 && unreadable === 0;
  return {
    list: { schema: TTL_LIST_SCHEMA, list: CREDENTIALS_LIST, contract: governance, variant: CREDENTIAL_VARIANT, ledger, items: alive.map((resident) => [resident]) },
    exitCode: complete ? TTL_LIST_EXIT.ok : TTL_LIST_EXIT.incomplete,
    range,
    fromGiven: options.fromLedger !== undefined,
    coverage,
    unreadable,
  };
}
