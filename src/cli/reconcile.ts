/**
 * `raiz-relayer audit reconcile`: la orden y su salida. El cruce está en
 * src/audit/reconcile.ts; aquí se lee el archivo de despliegue para saber qué
 * Governance es el configurado, se abre la base en solo lectura y se muestra el
 * resultado, en texto o en JSON.
 *
 * La salida lleva direcciones de residentes, territorios, transacciones y
 * ledgers, que son públicos en la cadena; nunca un código de invitación ni su
 * hash (docs/data-inventory.md).
 *
 * Códigos de salida (RECONCILE_EXIT): 0 todo cuadra y el rango está cubierto
 * entero; 1 hay descuadres; 2 uso incorrecto (lo decide run.ts); 3 sin
 * descuadres, pero algo no se puede afirmar; 4 no se pudo conciliar. Un error
 * inesperado también sale con 4: el 1 solo dice que hay descuadres.
 */
import {
  type CredentialSide,
  type MismatchType,
  RECONCILE_EXIT,
  type ReconcileItem,
  type ReconcileOptions,
  type ReconcileReport,
  type RowType,
  type UncoveredReason,
  readSnapshot,
  reconcile,
} from "../audit/reconcile.js";
import { ConfigError, DEFAULT_DEPLOYMENTS_FILE, loadDeployments } from "../config.js";
import { isDbError } from "../db/errors.js";
import type { Db } from "../db/open.js";
import type { CliIo } from "./run.js";

export interface ReconcileCommand extends ReconcileOptions {
  json: boolean;
}

const MISMATCH_LABEL: Record<MismatchType, string> = {
  issued_outside_redemption: "credencial emitida por fuera del canje",
  redemption_without_event: "canje sin su credential_issued",
  revoked_outside_relayer: "revocación hecha por fuera del relayer",
  revocation_without_event: "revocación sin su credential_revoked",
};
const ROW_LABEL: Record<RowType, string> = { redemption: "canje", revocation: "revocación" };
const SIDE_LABEL: Record<CredentialSide, string> = { issued: "emisión", revoked: "revocación" };
/** Por qué el índice no cubre un tramo, en palabras. Lo usa también `audit ttl-list`. */
export const REASON_LABEL: Record<UncoveredReason, string> = {
  no_source: "el índice no tiene esta fuente de este Governance",
  not_read: "la fuente todavía no ha leído ningún ledger",
  before_start: "antes de que empezara el índice",
  after_last: "después de lo último que leyó el índice",
  retention: "retención del RPC",
  undecodable: "un evento que no se pudo decodificar",
};

const shown = (value: string | number | null): string => (value === null ? "-" : String(value));

/** Una línea por elemento: qué es, su territorio, su residente, su transacción y su ledger. */
const itemLine = (label: string, item: ReconcileItem, extra = ""): string =>
  `  ${label}: territorio ${shown(item.territoryId)}, residente ${shown(item.resident)}, transacción ${shown(item.txHash)}, ledger ${shown(item.ledger)}${extra}`;

/** El informe en texto, una línea por elemento de la lista. */
export function renderReconcile(report: ReconcileReport): string[] {
  const { range, coverage, counts } = report;
  const out: string[] = [];
  if (range === null) {
    out.push(`Conciliación de credenciales del Governance ${report.governance}.`);
    out.push(
      "No hay nada que conciliar: el índice no tiene las credenciales de este Governance, y la base no tiene canjes ni revocaciones que cuenten.",
    );
  } else {
    out.push(`Conciliación de credenciales del Governance ${report.governance}, ledgers ${range.fromLedger} a ${range.toLedger}.`);
    out.push("Cobertura del índice:");
    for (const [kind, source] of [
      ["credential_issued", coverage.issued],
      ["credential_revoked", coverage.revoked],
    ] as const) {
      const read =
        source.startLedger === null
          ? "sin fuente"
          : source.lastLedger === null
            ? `desde el ledger ${source.startLedger}, sin nada leído todavía`
            : `del ledger ${source.startLedger} al ${source.lastLedger}`;
      out.push(`  ${kind}: ${read}; ${source.uncovered.length === 0 ? "cubre el rango entero" : `huecos que tocan el rango: ${source.gapCount}`}.`);
      for (const gap of source.uncovered) out.push(`    sin cobertura: ${gap.fromLedger} a ${gap.toLedger} (${REASON_LABEL[gap.reason]})`);
    }
  }
  out.push(
    `Emisiones: ${counts.issued.events} credential_issued en la cadena y ${counts.issued.redemptions} canjes en la base; cuadran ${counts.issued.matched}.`,
  );
  out.push(
    `Revocaciones: ${counts.revoked.events} credential_revoked en la cadena y ${counts.revoked.revocations} en la base; cuadran ${counts.revoked.matched}.`,
  );
  out.push(
    `Descuadres: ${counts.mismatches}. Sin cobertura: ${counts.uncovered}. Sin atribuir: ${counts.unattributed}. En curso: ${counts.inFlight}. ` +
      `De territorios con admin propio: ${counts.territoryAdmin}. De otro contrato (no cuentan): ${counts.otherContract}.`,
  );

  const section = (title: string, lines: string[]): void => {
    if (lines.length === 0) return;
    out.push("", title, ...lines);
  };
  section(
    "Descuadres:",
    report.mismatches.map((item) => itemLine(MISMATCH_LABEL[item.type], item)),
  );
  section(
    "Sin cobertura (el índice no puede decir si su evento está):",
    report.uncovered.map((item) => itemLine(ROW_LABEL[item.type], item)),
  );
  section(
    "Sin atribuir (la base no dice contra qué Governance se hicieron; no cuentan):",
    report.unattributed.map((item) => itemLine(ROW_LABEL[item.type], item, item.eventFound ? ", con su evento en el índice" : ", sin evento en el índice")),
  );
  section(
    "En curso (su tarea sigue abierta):",
    report.inFlight.map((item) => itemLine(`${ROW_LABEL[item.type]} de la tarea #${item.jobId}`, item)),
  );
  section(
    "De territorios con admin propio (no pasan por el relayer):",
    report.territoryAdmin.map((item) => itemLine(SIDE_LABEL[item.type], item)),
  );

  out.push("");
  if (report.exitCode === RECONCILE_EXIT.ok) {
    out.push("Todo cuadra: cada credencial emitida y revocada en el rango tiene su canje o su revocación, y el índice lo cubre entero.");
  } else if (report.exitCode === RECONCILE_EXIT.mismatches) {
    out.push('Hay descuadres (sale con 1). Qué hacer con cada uno: docs/operations.md, "Conciliar las credenciales (v2)".');
  } else {
    const why = [
      ...(range === null ? ["no hay nada que conciliar"] : coverage.complete ? [] : ["el índice no cubre el rango entero"]),
      ...(counts.uncovered > 0 ? [`${counts.uncovered} sin cobertura`] : []),
      ...(counts.unattributed > 0 ? [`${counts.unattributed} sin atribuir`] : []),
      ...(counts.inFlight > 0 ? [`${counts.inFlight} en curso`] : []),
    ];
    out.push(`Sin descuadres, pero no todo se puede afirmar (sale con 3): ${why.join(", ")}.`);
  }
  return out;
}

/**
 * Corre la orden: lee el despliegue (`DEPLOYMENTS_FILE`, el mismo que el
 * servidor), abre la base con `open` (en solo lectura) y muestra el informe.
 * Devuelve el código de salida.
 */
export function runReconcile(open: () => Db, opts: ReconcileCommand, io: Pick<CliIo, "env" | "out" | "err">): number {
  let report: ReconcileReport;
  try {
    const path = io.env.DEPLOYMENTS_FILE ?? DEFAULT_DEPLOYMENTS_FILE;
    const deployments = loadDeployments(path);
    if (deployments.schema !== 2) {
      io.err(
        `Error: DEPLOYMENTS_FILE=${path} es un despliegue de esquema 1 (contratos de v1). audit reconcile concilia las credenciales ` +
          "de los contratos de v2: con los de v1 no hay eventos de credenciales que cruzar.",
      );
      return RECONCILE_EXIT.failed;
    }
    const db = open();
    try {
      report = reconcile(readSnapshot(db, deployments.contracts.governance), opts);
    } finally {
      db.close();
    }
  } catch (e) {
    if (isDbError(e)) io.err(`Error [${e.code}]: ${e.message}`);
    else if (e instanceof ConfigError) io.err(`Error: ${e.message}`);
    else io.err(`Error: no se pudo conciliar: ${e instanceof Error ? e.message : String(e)}`);
    return RECONCILE_EXIT.failed;
  }
  if (opts.json) io.out(JSON.stringify(report, null, 2));
  else for (const line of renderReconcile(report)) io.out(line);
  return report.exitCode;
}
