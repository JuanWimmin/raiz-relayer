#!/usr/bin/env node
// @ts-check
/**
 * Informe de afirmaciones del modelo de amenazas.
 *
 * Cruza las afirmaciones de `docs/threat-model.claims.json` con el reporte
 * JUnit de los tests (`reports/junit.xml`, lo escribe `npm run test:ci`) y deja
 * `reports/claims-report.json`: por cada afirmación, los tests que la citan en
 * su nombre (`[TM-INV-06]`) y si pasaron.
 *
 * Sale con 1 si:
 *  - una afirmación no tiene ningún test que pase;
 *  - un test cita una afirmación que no existe, o una etiqueta mal escrita;
 *  - un test etiquetado está saltado o falla;
 *  - el JUnit declara un número de tests distinto del que trae.
 *
 * Uso:
 *   node scripts/claims-report.mjs [--claims <ruta>] [--junit <ruta>] [--out <ruta>] [--summary <ruta>]
 *
 * No tiene dependencias: corre con Node, sin `npm ci`. En GitHub Actions añade
 * el resumen a la página del run (GITHUB_STEP_SUMMARY).
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** @typedef {"passed" | "failed" | "skipped"} TestStatus */
/** @typedef {{ file: string, name: string, status: TestStatus }} TestCase */
/** @typedef {{ tests: number | null, failures: number | null, errors: number | null }} Declared */
/** @typedef {{ cases: TestCase[], declared: Declared | null }} Junit */
/** @typedef {{ id: string, group: string, claim: string }} Claim */
/**
 * @typedef {"no-passing-test" | "tagged-test-failed" | "tagged-test-skipped" | "unknown-claim" | "malformed-tag" | "junit-count-mismatch"} ProblemKind
 */
/** @typedef {{ kind: ProblemKind, message: string, claim?: string, file?: string, test?: string }} Problem */
/**
 * @typedef {Claim & { status: "passed" | "failed", passed: number, failed: number, skipped: number, tests: TestCase[] }} ClaimRow
 */
/**
 * @typedef {{
 *   generatedAt?: string, commit?: string | null, ref?: string | null, run?: string | null, version?: string | null,
 *   sources?: { claims: { path: string, sha256: string }, junit: { path: string, sha256: string } },
 * }} Meta
 */
/**
 * @typedef {{
 *   what: string, ok: boolean, generatedAt: string, commit: string | null, ref: string | null, run: string | null,
 *   version: string | null,
 *   sources: { claims: { path: string, sha256: string }, junit: { path: string, sha256: string } } | null,
 *   totals: { claims: number, claimsPassed: number, tests: number, passed: number, failed: number, skipped: number, tagged: number },
 *   claims: ClaimRow[], problems: Problem[],
 * }} Report
 */

/** `TM-`, el grupo (letras mayúsculas y, detrás de la primera, cifras: `TM-V2-06`) y dos cifras. */
const CLAIM_ID = /^TM-[A-Z][A-Z0-9]*-[0-9]{2}$/;
/** Todo lo que parece una etiqueta de afirmación, bien o mal escrita. */
const TAG_LIKE = /\[\s*TM(?![A-Za-z0-9])[^\]]*\]/gi;
const TAG = /^\[(TM-[A-Z][A-Z0-9]*-[0-9]{2})\]$/;

/** @type {Record<string, string>} */
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * Deshace las entidades de XML de un valor.
 * @param {string} text
 * @returns {string}
 */
export function decodeXml(text) {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, /** @type {string} */ body) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

/**
 * La posición de `needle` a partir de `from`, sin contar lo que esté dentro de
 * una sección CDATA (ahí es texto, no una etiqueta). -1 si no está.
 * @param {string} xml
 * @param {string} needle
 * @param {number} from
 * @returns {number}
 */
function outsideCdata(xml, needle, from) {
  let at = from;
  for (;;) {
    const found = xml.indexOf(needle, at);
    if (found === -1) return -1;
    const cdata = xml.indexOf("<![CDATA[", at);
    if (cdata === -1 || cdata > found) return found;
    const end = xml.indexOf("]]>", cdata);
    if (end === -1) return -1;
    at = end + 3;
  }
}

/**
 * La posición del `>` que cierra la etiqueta que empieza en `from`. Un `>`
 * dentro del valor de un atributo no la cierra.
 * @param {string} xml
 * @param {number} from
 * @returns {number}
 */
function tagEnd(xml, from) {
  let quote = "";
  for (let i = from; i < xml.length; i += 1) {
    const ch = xml[i];
    if (quote !== "") {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/**
 * @param {string} tag La etiqueta de apertura, sin el `>` final.
 * @returns {Record<string, string>}
 */
function attributes(tag) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const match of tag.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const key = match[1];
    if (key !== undefined) out[key] = decodeXml(match[2] ?? match[3] ?? "");
  }
  return out;
}

/**
 * @param {string | undefined} value
 * @returns {number | null}
 */
function count(value) {
  return value !== undefined && /^[0-9]+$/.test(value) ? Number(value) : null;
}

/**
 * Lee los casos de un reporte JUnit (el que escribe vitest). No es un lector de
 * XML general: busca cada `<testcase>`, su nombre, su archivo y si trae un
 * `<failure>`, un `<error>` o un `<skipped>`.
 * @param {string} xml
 * @returns {Junit}
 */
export function parseJunit(xml) {
  /** @type {TestCase[]} */
  const cases = [];
  let at = 0;
  for (;;) {
    const start = outsideCdata(xml, "<testcase", at);
    if (start === -1) break;
    const after = xml[start + "<testcase".length];
    if (after !== undefined && !/[\s/>]/.test(after)) {
      at = start + "<testcase".length; // otra etiqueta que empieza igual
      continue;
    }
    const end = tagEnd(xml, start);
    if (end === -1) throw new Error("JUnit: una etiqueta <testcase> no se cierra");
    const tag = xml.slice(start, end);
    const attrs = attributes(tag);
    let body = "";
    at = end + 1;
    if (!tag.trimEnd().endsWith("/")) {
      const close = outsideCdata(xml, "</testcase>", end + 1);
      if (close === -1) throw new Error(`JUnit: el <testcase> «${attrs.name ?? "?"}» no tiene cierre`);
      body = xml.slice(end + 1, close).replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
      at = close + "</testcase>".length;
    }
    if (attrs.name === undefined) throw new Error("JUnit: un <testcase> no tiene nombre");
    /** @type {TestStatus} */
    const status = /<(?:failure|error)[\s/>]/.test(body) ? "failed" : /<skipped[\s/>]/.test(body) ? "skipped" : "passed";
    cases.push({ file: attrs.classname ?? attrs.file ?? "", name: attrs.name, status });
  }

  const rootStart = xml.indexOf("<testsuites");
  /** @type {Declared | null} */
  let declared = null;
  if (rootStart !== -1 && /[\s>]/.test(xml[rootStart + "<testsuites".length] ?? "")) {
    const rootEnd = tagEnd(xml, rootStart);
    const attrs = attributes(xml.slice(rootStart, rootEnd === -1 ? undefined : rootEnd));
    declared = { tests: count(attrs.tests), failures: count(attrs.failures), errors: count(attrs.errors) };
  }
  return { cases, declared };
}

/**
 * Las afirmaciones que cita el nombre de un test, y las etiquetas que lo
 * parecen pero están mal escritas (`[TM-INV-6]`, `[tm-inv-06]`).
 * @param {string} name
 * @returns {{ ids: string[], malformed: string[] }}
 */
export function claimTags(name) {
  /** @type {Set<string>} */
  const ids = new Set();
  /** @type {string[]} */
  const malformed = [];
  for (const match of name.matchAll(TAG_LIKE)) {
    const id = TAG.exec(match[0])?.[1];
    if (id !== undefined) ids.add(id);
    else malformed.push(match[0]);
  }
  return { ids: [...ids], malformed };
}

/**
 * Valida el archivo de afirmaciones y devuelve la lista.
 * @param {unknown} json
 * @returns {Claim[]}
 */
export function loadClaims(json) {
  if (typeof json !== "object" || json === null || !Array.isArray(/** @type {{ claims?: unknown }} */ (json).claims)) {
    throw new Error("El archivo de afirmaciones no tiene una lista `claims`");
  }
  const list = /** @type {{ claims: unknown[] }} */ (json).claims;
  if (list.length === 0) throw new Error("El archivo de afirmaciones está vacío");
  /** @type {Claim[]} */
  const claims = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const entry of list) {
    const { id, group, claim } = /** @type {{ id?: unknown, group?: unknown, claim?: unknown }} */ (entry ?? {});
    if (typeof id !== "string" || !CLAIM_ID.test(id)) throw new Error(`Afirmación con un id que no vale: ${JSON.stringify(id)}`);
    if (seen.has(id)) throw new Error(`Afirmación repetida: ${id}`);
    if (typeof claim !== "string" || claim.trim() === "") throw new Error(`La afirmación ${id} no tiene texto`);
    if (typeof group !== "string" || group.trim() === "") throw new Error(`La afirmación ${id} no tiene grupo`);
    seen.add(id);
    claims.push({ id, group, claim });
  }
  return claims;
}

/**
 * Cruza afirmaciones y tests.
 * @param {Claim[]} claims
 * @param {Junit} junit
 * @param {Meta} [meta]
 * @returns {Report}
 */
export function buildReport(claims, junit, meta = {}) {
  /** @type {Problem[]} */
  const problems = [];
  /** @type {Map<string, TestCase[]>} */
  const byClaim = new Map(claims.map((claim) => [claim.id, []]));
  let tagged = 0;

  for (const test of junit.cases) {
    const { ids, malformed } = claimTags(test.name);
    for (const tag of malformed) {
      problems.push({ kind: "malformed-tag", file: test.file, test: test.name, message: `La etiqueta ${tag} no tiene la forma [TM-XXX-NN]` });
    }
    if (ids.length > 0) tagged += 1;
    for (const id of ids) {
      const list = byClaim.get(id);
      if (list === undefined) {
        problems.push({ kind: "unknown-claim", claim: id, file: test.file, test: test.name, message: `Un test cita ${id}, que no está en el modelo de amenazas` });
        continue;
      }
      list.push(test);
      if (test.status === "skipped") {
        problems.push({ kind: "tagged-test-skipped", claim: id, file: test.file, test: test.name, message: `Un test de ${id} está saltado` });
      } else if (test.status === "failed") {
        problems.push({ kind: "tagged-test-failed", claim: id, file: test.file, test: test.name, message: `Un test de ${id} falla` });
      }
    }
  }

  /** @type {ClaimRow[]} */
  const rows = claims.map((claim) => {
    const tests = byClaim.get(claim.id) ?? [];
    const of = (/** @type {TestStatus} */ status) => tests.filter((test) => test.status === status).length;
    const passed = of("passed");
    const failed = of("failed");
    const skipped = of("skipped");
    if (passed === 0) {
      problems.push({ kind: "no-passing-test", claim: claim.id, message: `${claim.id} no tiene ningún test que pase` });
    }
    return { ...claim, status: passed > 0 && failed === 0 && skipped === 0 ? "passed" : "failed", passed, failed, skipped, tests };
  });

  const declared = junit.declared?.tests ?? null;
  if (declared !== null && declared !== junit.cases.length) {
    problems.push({
      kind: "junit-count-mismatch",
      message: `El JUnit declara ${declared} tests y trae ${junit.cases.length}: el reporte está incompleto o no se leyó entero`,
    });
  }

  const total = (/** @type {TestStatus} */ status) => junit.cases.filter((test) => test.status === status).length;
  return {
    what: "Informe de afirmaciones del modelo de amenazas de raiz-relayer",
    ok: problems.length === 0,
    generatedAt: meta.generatedAt ?? new Date().toISOString(),
    commit: meta.commit ?? null,
    ref: meta.ref ?? null,
    run: meta.run ?? null,
    version: meta.version ?? null,
    sources: meta.sources ?? null,
    totals: {
      claims: rows.length,
      claimsPassed: rows.filter((row) => row.status === "passed").length,
      tests: junit.cases.length,
      passed: total("passed"),
      failed: total("failed"),
      skipped: total("skipped"),
      tagged,
    },
    claims: rows,
    problems,
  };
}

/**
 * El resumen en Markdown, para la página del run.
 * @param {Report} report
 * @returns {string}
 */
export function renderSummary(report) {
  const cell = (/** @type {string} */ text) => text.replace(/\|/g, "\\|");
  const { totals } = report;
  const lines = [
    "### Informe de afirmaciones del modelo de amenazas",
    "",
    `**${totals.claimsPassed} de ${totals.claims} afirmaciones** tienen al menos un test con nombre que pasa, y ninguno saltado ni fallando.` +
      ` ${report.ok ? "Sin problemas." : `**${report.problems.length} ${report.problems.length === 1 ? "problema" : "problemas"}.**`}`,
    "",
    `Tests: ${totals.tests} (${totals.passed} pasan, ${totals.failed} fallan, ${totals.skipped} saltados); ${totals.tagged} citan alguna afirmación.` +
      (report.commit ? ` Commit \`${report.commit.slice(0, 12)}\`.` : ""),
    "",
    "| ID | Afirmación | Tests que pasan | Estado |",
    "|---|---|---:|---|",
    ...report.claims.map(
      (row) =>
        `| ${row.id} | ${cell(row.claim)} | ${row.passed} | ${row.status === "passed" ? "bien" : `**FALLA**${row.failed > 0 ? ` (${row.failed} fallan)` : ""}${row.skipped > 0 ? ` (${row.skipped} saltados)` : ""}`} |`,
    ),
  ];
  if (report.problems.length > 0) {
    lines.push("", "#### Problemas", "");
    for (const problem of report.problems) {
      lines.push(`- ${cell(problem.message)}${problem.test !== undefined ? `: \`${problem.file ?? ""}\` · ${cell(problem.test)}` : ""}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * @param {string[]} argv
 * @returns {{ claims: string, junit: string, out: string, summary: string | null }}
 */
function parseArgs(argv) {
  const options = { claims: "docs/threat-model.claims.json", junit: "reports/junit.xml", out: "reports/claims-report.json", summary: /** @type {string | null} */ (null) };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag !== "--claims" && flag !== "--junit" && flag !== "--out" && flag !== "--summary") throw new Error(`Opción desconocida: ${String(flag)}`);
    if (value === undefined || value.startsWith("--")) throw new Error(`A ${flag} le falta su valor`);
    options[/** @type {"claims" | "junit" | "out" | "summary"} */ (flag.slice(2))] = value;
    i += 1;
  }
  return options;
}

const sha256 = (/** @type {string | Buffer} */ content) => createHash("sha256").update(content).digest("hex");
const withoutBom = (/** @type {string} */ text) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/**
 * @param {string[]} argv Los argumentos, sin `node` ni el nombre del script.
 * @param {NodeJS.ProcessEnv} env
 * @param {(line: string) => void} [log]
 * @returns {number} El código de salida: 0 bien, 1 hay problemas, 2 no se pudo hacer el informe.
 */
export function main(argv, env, log = (line) => void console.log(line)) {
  /** @type {Report} */
  let report;
  /** @type {ReturnType<typeof parseArgs>} */
  let options;
  try {
    options = parseArgs(argv);
    const claimsText = readFileSync(options.claims);
    const junitText = readFileSync(options.junit);
    const claims = loadClaims(JSON.parse(withoutBom(claimsText.toString("utf8"))));
    const junit = parseJunit(withoutBom(junitText.toString("utf8")));
    /** @type {string | null} */
    let version = null;
    try {
      version = /** @type {{ version?: string }} */ (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))).version ?? null;
    } catch {
      version = null; // el script se puede correr suelto, lejos del repositorio
    }
    const repository = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}` : null;
    report = buildReport(claims, junit, {
      commit: env.GITHUB_SHA ?? null,
      ref: env.GITHUB_REF_NAME ?? null,
      run: repository !== null && env.GITHUB_RUN_ID ? `${repository}/actions/runs/${env.GITHUB_RUN_ID}` : null,
      version,
      sources: {
        claims: { path: options.claims.replace(/\\/g, "/"), sha256: sha256(claimsText) },
        junit: { path: options.junit.replace(/\\/g, "/"), sha256: sha256(junitText) },
      },
    });
  } catch (e) {
    log(`claims-report: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }

  mkdirSync(dirname(resolve(options.out)), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
  const summary = renderSummary(report);
  const summaryFile = options.summary ?? env.GITHUB_STEP_SUMMARY ?? null;
  if (summaryFile !== null && summaryFile !== "") appendFileSync(summaryFile, `${summary}\n`);

  for (const row of report.claims) {
    log(`  ${row.status === "passed" ? "ok   " : "FALLA"} ${row.id.padEnd(10)} ${String(row.passed).padStart(3)} ${row.passed === 1 ? "test " : "tests"}  ${row.claim}`);
  }
  for (const problem of report.problems) {
    log(`  problema: ${problem.message}${problem.test !== undefined ? ` (${problem.file ?? ""} · ${problem.test})` : ""}`);
  }
  const { totals } = report;
  log(`${totals.claimsPassed} de ${totals.claims} afirmaciones respaldadas; ${totals.tests} tests (${totals.passed} pasan, ${totals.failed} fallan, ${totals.skipped} saltados). Informe: ${options.out}`);
  return report.ok ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2), process.env);
}
