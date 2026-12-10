/**
 * Lo que la sonda decide sin tocar la red: qué despliegues vigila, qué espera
 * de cada esquema, cuándo salta la alarma de TTL y cómo dice qué esquema avisó.
 *
 * Vigila dos despliegues mientras conviven (D-39, hasta el 22-ene-2027): el de
 * v1, del que depende la demo pública (la app de Fly `raiz-relayer`), y el de
 * v2. El de v1 es el archivo de la imagen. El de v2 lo escribe el workflow
 * `deploy-testnet` del monorepo; mientras no esté en este repo, la parte de v2
 * se salta y lo dice, sin fallar.
 */
import { DEFAULT_DEPLOYMENTS_FILE } from "../../src/config.js";
import type { EventSourceSpec } from "../../src/events/sources.js";

export type Status = "ok" | "aviso" | "fallo";
export interface Check {
  id: string;
  title: string;
  status: Status;
  detail: string;
  data?: Record<string, unknown>;
}

export type Schema = 1 | 2;
export type Label = "v1" | "v2";
/** Un despliegue que vigilar: su esquema y el archivo del que se lee. */
export interface Target {
  label: Label;
  schema: Schema;
  file: string;
}
/** Un despliegue que esta pasada no vigila, y por qué. */
export interface Skipped extends Target {
  reason: string;
}
export interface Plan {
  run: Target[];
  skipped: Skipped[];
}
/** Lo que salió de un esquema: sus comprobaciones, o por qué se saltó. */
export interface SchemaResult extends Target {
  outcome: "ran" | "skipped";
  reason?: string;
  checks: readonly Check[];
}

/** El despliegue de v1: el de la imagen, el mismo que lee el relayer por defecto. */
export const V1_DEPLOYMENTS_FILE = DEFAULT_DEPLOYMENTS_FILE;
/** Donde la sonda busca el despliegue de v2 de testnet. */
export const V2_DEPLOYMENTS_FILE = "config/deployments.v2.testnet.json";

const LABEL: Record<Schema, Label> = { 1: "v1", 2: "v2" };
const DEFAULT_FILE: Record<Schema, string> = { 1: V1_DEPLOYMENTS_FILE, 2: V2_DEPLOYMENTS_FILE };

/** Por qué se salta v2 cuando su archivo no está. */
export const V2_MISSING_REASON =
  `no hay despliegue de v2 en el repo (${V2_DEPLOYMENTS_FILE}). Lo escribe el workflow deploy-testnet del monorepo, ` +
  "que todavía no ha corrido; hasta que se copie aquí, la sonda solo vigila v1";

/**
 * Qué despliegues mira esta pasada. Con `SONDA_ESQUEMA` vacía o sin definir,
 * los dos; con 1 o 2, solo ese. La ruta de cada uno es la de
 * `SONDA_V1_DEPLOYMENTS_FILE` o `SONDA_V2_DEPLOYMENTS_FILE`, si está, y si no,
 * la del repo. Solo se salta el de v2 cuando no se pidió una ruta y la del repo
 * no existe: una ruta pedida que no existe se intenta leer, y falla. El de v1
 * no se salta nunca: la demo depende de él.
 */
export function planTargets(env: Record<string, string | undefined>, exists: (path: string) => boolean): Plan {
  const choice = (env["SONDA_ESQUEMA"] ?? "").trim();
  if (choice !== "" && choice !== "1" && choice !== "2") {
    throw new Error(`SONDA_ESQUEMA debe ser 1 (solo v1), 2 (solo v2) o quedar vacía (los dos), y vale "${choice}"`);
  }
  const schemas: Schema[] = choice === "" ? [1, 2] : [Number(choice) as Schema];
  const plan: Plan = { run: [], skipped: [] };
  for (const schema of schemas) {
    const label = LABEL[schema];
    const asked = (env[`SONDA_V${schema}_DEPLOYMENTS_FILE`] ?? "").trim();
    if (asked !== "") {
      plan.run.push({ label, schema, file: asked });
      continue;
    }
    const file = DEFAULT_FILE[schema];
    if (schema === 2 && !exists(file)) plan.skipped.push({ label, schema, file, reason: V2_MISSING_REASON });
    else plan.run.push({ label, schema, file });
  }
  return plan;
}

/**
 * La alarma de TTL, la misma para los dos esquemas: con un umbral
 * (`SONDA_TTL_MIN_DIAS` > 0), por debajo de él es un fallo, y así el job
 * programado avisa antes de que el estado se archive; sin umbral nunca falla, y
 * por debajo de 14 días es un aviso.
 */
export function ttlStatus(minDays: number, thresholdDays: number): Status {
  if (thresholdDays > 0 && minDays < thresholdDays) return "fallo";
  return minDays < 14 ? "aviso" : "ok";
}

/** Un error de contrato que la sonda espera ver, con el código del relayer y el número del contrato. */
export interface ExpectedError {
  code: string;
  contract: "pool" | "governance";
  contractCode: number;
}

/** Lo que cambia de un esquema a otro en lo que mira la sonda. */
export interface SchemaExpectations {
  /** La llamada con la que el canje emite la credencial. */
  canjeCall: string;
  /** La lectura del Pool que lista los territorios, sin argumentos. */
  listMethod: "list_barrios" | "list_territories";
  /** Lo que responde la lectura previa del canje en un territorio que no existe. */
  missingTerritory: ExpectedError;
  /** Lo que responde para una dirección que ya tiene su credencial. */
  alreadyResident: ExpectedError;
  /** El número de MerchantNotFound en el Pool. */
  merchantNotFound: number;
  /** La variable con una dirección que ya es residente, para comprobar el rechazo. */
  residentEnv: "SONDA_RESIDENTE" | "SONDA_RESIDENTE_V2";
  /** Qué hacer cuando el TTL se acaba. */
  ttlRemedy: string;
}

const EXPECTATIONS: Record<Schema, SchemaExpectations> = {
  1: {
    canjeCall: "Governance.mint_resident",
    listMethod: "list_barrios",
    // v1: Governance no sabe de territorios; uno que no existe no tiene admin.
    missingTerritory: { code: "BARRIO_ADMIN_NOT_SET", contract: "governance", contractCode: 4 },
    alreadyResident: { code: "ALREADY_RESIDENT", contract: "governance", contractCode: 5 },
    merchantNotFound: 4,
    residentEnv: "SONDA_RESIDENTE",
    ttlRemedy:
      "corre el workflow ttl-demo, que restaura y extiende el estado de la demo (docs/operations.md, runbook de TTL); " +
      "RestoreFootprint y ExtendFootprintTTL los puede enviar cualquiera",
  },
  2: {
    canjeCall: "Governance.issue_credential",
    listMethod: "list_territories",
    // v2: el relayer pregunta antes al Pool, porque Governance no conoce sus territorios.
    missingTerritory: { code: "TERRITORY_NOT_FOUND", contract: "pool", contractCode: 102 },
    alreadyResident: { code: "ALREADY_RESIDENT", contract: "governance", contractCode: 202 },
    merchantNotFound: 104,
    residentEnv: "SONDA_RESIDENTE_V2",
    ttlRemedy:
      "ttl-demo es de v1 y no cubre v2: extiende (ExtendFootprintTTL) o restaura (RestoreFootprint) las entradas de la lista, " +
      "que puede enviar cualquiera (docs/operations.md, runbook de TTL)",
  },
};

export function expectationsFor(schema: Schema): SchemaExpectations {
  return EXPECTATIONS[schema];
}

/**
 * La fuente de control del índice: los `transfer` del contrato del activo, que
 * siempre tiene movimiento, leídos con el decodificador de pagos del esquema.
 * No son pagos: tienen que pasar las comprobaciones de cabecera y quedar
 * anotados como no decodificables, sin detener la lectura.
 */
export function controlSource(config: { deploymentsSchema: Schema; asset: { contract: string } }): EventSourceSpec {
  return { contractId: config.asset.contract, kind: "payment", schemaVersion: config.deploymentsSchema, topic: "transfer" };
}

const MARK: Record<Status, string> = { ok: "✔", aviso: "▲", fallo: "✘" };

/** Cómo sale una comprobación en la consola: con el esquema delante del identificador. */
export function consoleLine(label: Label, check: Check): string {
  return `${MARK[check.status]} [${label} ${check.id}] ${check.title}\n    ${check.detail.replace(/\n/g, "\n    ")}`;
}

/** La anotación de GitHub Actions de una comprobación que avisó o falló, con el esquema en el título. */
export function annotationLine(label: Label, check: Check): string | undefined {
  if (check.status === "ok") return undefined;
  const level = check.status === "fallo" ? "error" : "warning";
  return `::${level} title=sonda ${label} ${check.id}::${check.title} — ${check.detail.replace(/\n/g, " · ")}`;
}

/** La anotación de un esquema saltado: informativa, no es un aviso ni un fallo. */
export function skipAnnotation(skipped: Skipped): string {
  return `::notice title=sonda ${skipped.label}::${skipped.label} (esquema ${skipped.schema}) saltada — ${skipped.reason}`;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

function counts(checks: readonly Check[]): string {
  const by = (status: Status): number => checks.filter((c) => c.status === status).length;
  return `${by("ok")} ok · ${plural(by("aviso"), "aviso")} · ${plural(by("fallo"), "fallo")}`;
}

/** Las comprobaciones que fallaron y las que avisaron, por su identificador. */
function flagged(checks: readonly Check[], quote: (id: string) => string): string | undefined {
  const parts: string[] = [];
  for (const status of ["fallo", "aviso"] as const) {
    const ids = checks.filter((c) => c.status === status).map((c) => quote(c.id));
    if (ids.length > 0) parts.push(`${status}: ${ids.join(", ")}`);
  }
  return parts.length > 0 ? parts.join("; ") : undefined;
}

/** El resumen de la consola: una línea por esquema, con lo que avisó o falló. */
export function summaryText(results: readonly SchemaResult[], protocolVersion?: number): string {
  const lines = results.map((r) => {
    const head = `  ${r.label} (esquema ${r.schema}, ${r.file}): `;
    if (r.outcome === "skipped") return `${head}saltada — ${r.reason ?? ""}`;
    const notes = flagged(r.checks, (id) => id);
    return `${head}${counts(r.checks)}${notes === undefined ? "" : ` — ${notes}`}`;
  });
  return `resultado:\n${lines.join("\n")}${protocolVersion ? `\nred en protocolo ${protocolVersion}` : ""}`;
}

/** El resumen del job de GitHub Actions (`GITHUB_STEP_SUMMARY`): una fila por esquema. */
export function summaryMarkdown(results: readonly SchemaResult[]): string {
  const rows = results.map((r) => {
    const name = `${r.label} (esquema ${r.schema})`;
    if (r.outcome === "skipped") return `| ${name} | \`${r.file}\` | saltada | ${r.reason ?? ""} |`;
    return `| ${name} | \`${r.file}\` | ${counts(r.checks)} | ${flagged(r.checks, (id) => `\`${id}\``) ?? "—"} |`;
  });
  return ["### Sonda de testnet", "", "| Esquema | Despliegue | Resultado | Avisos y fallos |", "|---|---|---|---|", ...rows, ""].join("\n");
}

/** 1 si falla cualquier comprobación de cualquier esquema. Un aviso o un esquema saltado no cambian el resultado. */
export function exitCodeOf(results: readonly SchemaResult[]): 0 | 1 {
  return results.some((r) => r.checks.some((c) => c.status === "fallo")) ? 1 : 0;
}
