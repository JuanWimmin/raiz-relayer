/**
 * `raiz-relayer audit ttl-list`: la orden y su salida. La lista sale de
 * src/audit/ttlList.ts; aquí se lee el archivo de despliegue para saber qué
 * Governance es el configurado, se abre la base en solo lectura y se escribe.
 *
 * Por la salida estándar va solo la lista, en JSON (`raiz-ttl-list/1`), para
 * pasarla tal cual a la CLI de TTL del monorepo (`--list credentials=…`). El
 * resumen y los avisos van por la de errores. La lista lleva direcciones de
 * residentes, que son públicas en la cadena.
 *
 * Códigos de salida (TTL_LIST_EXIT, la convención de `audit reconcile`): 0 la
 * lista está completa; 2 uso incorrecto (lo decide run.ts); 3 la lista sale
 * pero puede estar incompleta; 4 no hay lista, y la salida estándar queda
 * vacía. Un error inesperado también sale con 4.
 */
import { readSnapshot } from "../audit/reconcile.js";
import { TTL_LIST_EXIT, type TtlListResult, credentialList } from "../audit/ttlList.js";
import { ConfigError, DEFAULT_DEPLOYMENTS_FILE, loadDeployments } from "../config.js";
import { isDbError } from "../db/errors.js";
import type { Db } from "../db/open.js";
import { REASON_LABEL } from "./reconcile.js";
import type { CliIo } from "./run.js";

/** El resumen y los avisos, para la salida de errores. */
export function renderTtlListNotes(result: TtlListResult): string[] {
  const { list, range, coverage } = result;
  const out = [
    `Credenciales vivas del Governance ${list.contract}: ${list.items.length}, según el índice del ledger ${range.fromLedger} al ${list.ledger}.`,
  ];
  if (!result.fromGiven) {
    out.push(
      `Sin --from-ledger, la lista se comprueba desde el ledger ${range.fromLedger}, lo más antiguo que conoce la base: ` +
        "si el Governance es anterior, pasa --from-ledger con el ledger de su despliegue.",
    );
  }
  if (result.exitCode === TTL_LIST_EXIT.ok) return out;
  out.push("Aviso: la lista puede estar incompleta (sale con 3):");
  for (const [kind, source] of [
    ["credential_issued", coverage.issued],
    ["credential_revoked", coverage.revoked],
  ] as const) {
    for (const gap of source.uncovered) out.push(`  ${kind} sin cobertura: ${gap.fromLedger} a ${gap.toLedger} (${REASON_LABEL[gap.reason]})`);
  }
  if (result.unreadable > 0) out.push(`  ${result.unreadable} eventos sin un residente que sea una dirección: no entran en la lista.`);
  out.push('Qué hacer: docs/operations.md, "La lista de credenciales para la CLI de TTL (v2)".');
  return out;
}

/**
 * Corre la orden: lee el despliegue (`DEPLOYMENTS_FILE`, el mismo que el
 * servidor), abre la base con `open` (en solo lectura) y escribe la lista.
 * Devuelve el código de salida.
 */
export function runTtlList(open: () => Db, opts: { fromLedger?: number | undefined }, io: Pick<CliIo, "env" | "out" | "err">): number {
  let result: TtlListResult;
  try {
    const path = io.env.DEPLOYMENTS_FILE ?? DEFAULT_DEPLOYMENTS_FILE;
    const deployments = loadDeployments(path);
    if (deployments.schema !== 2) {
      io.err(
        `Error: DEPLOYMENTS_FILE=${path} es un despliegue de esquema 1 (contratos de v1). audit ttl-list lista las credenciales ` +
          "del Governance de v2: con los de v1 no hay eventos de credenciales.",
      );
      return TTL_LIST_EXIT.failed;
    }
    const db = open();
    try {
      result = credentialList(readSnapshot(db, deployments.contracts.governance), opts);
    } finally {
      db.close();
    }
  } catch (e) {
    if (isDbError(e)) io.err(`Error [${e.code}]: ${e.message}`);
    else if (e instanceof ConfigError) io.err(`Error: ${e.message}`);
    else io.err(`Error: no hay lista: ${e instanceof Error ? e.message : String(e)}`);
    return TTL_LIST_EXIT.failed;
  }
  io.out(JSON.stringify(result.list, null, 2));
  for (const line of renderTtlListNotes(result)) io.err(line);
  return result.exitCode;
}
