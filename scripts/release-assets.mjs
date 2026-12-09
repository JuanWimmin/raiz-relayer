#!/usr/bin/env node
// @ts-check
/**
 * Reúne y comprueba lo que se adjunta al Release de una versión, y escribe sus
 * checksums y sus notas. Lo llama el workflow `release` justo antes de crear el
 * Release en borrador.
 *
 *   node scripts/release-assets.mjs --dir <carpeta> --tag v0.4.0 --commit <sha> \
 *     --image ghcr.io/<dueño>/raiz-relayer@sha256:<digest> [--claims docs/threat-model.claims.json] \
 *     [--compose compose.yaml] [--notes <salida.md>]
 *
 * En `--dir` tienen que estar ya, traídos de los jobs anteriores:
 *   claims-report.json  el informe de afirmaciones (scripts/claims-report.mjs)
 *   junit.xml           el reporte de tests del que salió
 *   sbom.spdx.json      el SBOM de la imagen
 *   image-digest.txt    la imagen, con su digest
 *   e1-redeem.json      la evidencia del canje real (scripts/deploy/redeem.ts)
 * Copia ahí `compose.yaml` y escribe `SHA256SUMS`. `--claims` y `--compose` son
 * los del árbol del tag: el workflow corre en su checkout. El repositorio es el de
 * GITHUB_REPOSITORY, que pone GitHub Actions (fuera de él, hay que darlo).
 *
 * No da por buenos unos adjuntos que no hablen de lo mismo: el informe tiene
 * que estar en verde y ser de ese commit, de ese JUnit y del modelo de amenazas
 * del tag; en el JUnit no puede fallar ningún test ni haber ninguno saltado (en la
 * pasada de una versión no se salta nada: lo que se salta a propósito lo hace en
 * Windows o sin bash); la imagen tiene que ser la de este repositorio, y el canje,
 * haberse hecho con ella. Si algo no cuadra sale con 1 y no escribe nada.
 *
 * Sin dependencias: corre con Node, sin `npm ci`.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseJunit } from "./claims-report.mjs";

/** Los adjuntos, en el orden en que se listan. `SHA256SUMS` va aparte: es el que los suma. */
export const ASSETS = /** @type {const} */ (["claims-report.json", "junit.xml", "sbom.spdx.json", "image-digest.txt", "compose.yaml", "e1-redeem.json"]);
export const CHECKSUMS = "SHA256SUMS";

const TAG = /^v([0-9]+\.[0-9]+\.[0-9]+)(-rc\.[0-9]+)?$/;
const IMAGE = /^(ghcr\.io\/[a-z0-9._/-]+)@(sha256:[0-9a-f]{64})$/;
/** Donde se ve una transacción de testnet. */
const EXPLORER = "https://stellar.expert/explorer/testnet/tx/";
/** Lo primero que dicen las notas: el límite de la versión, con las mismas palabras que en la documentación. */
export const BANNER = "Solo testnet, sin auditoría de seguridad, no apto para dinero real.";
/** El archivo de afirmaciones del que tiene que salir el informe, en el árbol del tag. */
const CLAIMS_FILE = "docs/threat-model.claims.json";

/**
 * @typedef {{
 *   dir: string, tag: string, commit: string, image: string, claims: string, compose: string, notes: string | null,
 *   repository: string | null, run: string | null, githubRepository: string | null,
 * }} Options
 */

const sha256 = (/** @type {Buffer} */ content) => createHash("sha256").update(content).digest("hex");
const withoutBom = (/** @type {string} */ text) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/**
 * Los tests del JUnit que fallan y los que están saltados.
 * @param {Buffer} content
 */
function junitOutcome(content) {
  const junit = parseJunit(withoutBom(content.toString("utf8")));
  return {
    junit,
    failed: junit.cases.filter((test) => test.status === "failed"),
    skipped: junit.cases.filter((test) => test.status === "skipped"),
  };
}
/** Los nombres de unos tests, los tres primeros. */
const testNames = (/** @type {{ name: string }[]} */ tests) => tests.slice(0, 3).map((test) => test.name).join(" · ") + (tests.length > 3 ? " · …" : "");

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * @param {Buffer} content
 * @returns {Record<string, unknown> | null}
 */
function json(content) {
  try {
    const parsed = /** @type {unknown} */ (JSON.parse(content.toString("utf8")));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Comprueba los adjuntos. Devuelve lo que no cuadra; vacío si todo está bien.
 * @param {Record<string, Buffer | undefined>} files Cada adjunto por su nombre; `undefined` si falta.
 * @param {{ tag: string, commit: string, image: string, githubRepository: string | null, claimsFile: Buffer | undefined }} expected
 *   `githubRepository` es `<dueño>/<repositorio>`, el de GITHUB_REPOSITORY; `claimsFile`, el archivo de
 *   afirmaciones del árbol del tag (docs/threat-model.claims.json).
 * @returns {string[]}
 */
export function checkAssets(files, expected) {
  /** @type {string[]} */
  const problems = [];
  const tag = TAG.exec(expected.tag);
  const image = IMAGE.exec(expected.image);
  if (tag === null) problems.push(`El tag ${expected.tag} no tiene la forma vX.Y.Z ni vX.Y.Z-rc.N`);
  if (image === null) problems.push(`La imagen tiene que venir con su digest (ghcr.io/…@sha256:…): ${expected.image}`);
  if (!/^[0-9a-f]{40}$/.test(expected.commit)) problems.push(`El commit no es un SHA completo: ${expected.commit}`);
  if (!expected.githubRepository) {
    problems.push("No se sabe de qué repositorio es la versión (GITHUB_REPOSITORY): sin eso no se puede comprobar que la imagen es la suya");
  } else if (image !== null && image[1] !== `ghcr.io/${expected.githubRepository.toLowerCase()}`) {
    // El nombre que le pone el workflow `release`: GHCR solo admite minúsculas.
    problems.push(`La imagen no es la de este repositorio (ghcr.io/${expected.githubRepository.toLowerCase()}): ${expected.image}`);
  }
  if (expected.claimsFile === undefined || expected.claimsFile.length === 0) problems.push(`Falta el archivo de afirmaciones del tag (${CLAIMS_FILE}), o está vacío`);
  for (const name of ASSETS) {
    const content = files[name];
    if (content === undefined || content.length === 0) problems.push(`Falta ${name}, o está vacío`);
  }
  if (problems.length > 0 || tag === null || image === null || expected.claimsFile === undefined) return problems;
  const version = tag[1];
  const digest = image[2];

  const claims = json(/** @type {Buffer} */ (files["claims-report.json"]));
  if (claims === null) {
    problems.push("claims-report.json no es un objeto JSON");
  } else {
    const totals = isRecord(claims.totals) ? claims.totals : {};
    const sources = isRecord(claims.sources) ? claims.sources : {};
    const junitSource = isRecord(sources.junit) ? sources.junit : {};
    const claimsSource = isRecord(sources.claims) ? sources.claims : {};
    if (claims.ok !== true) problems.push("El informe de afirmaciones no está en verde");
    if (!Array.isArray(claims.problems) || claims.problems.length > 0) problems.push("El informe de afirmaciones trae problemas");
    if (typeof totals.claims !== "number" || totals.claims < 1 || totals.claims !== totals.claimsPassed) {
      problems.push("El informe de afirmaciones no respalda todas las afirmaciones");
    }
    if (claims.commit !== expected.commit) problems.push(`El informe de afirmaciones es de otro commit: ${String(claims.commit)}`);
    if (claims.version !== version) problems.push(`El informe de afirmaciones es de otra versión: ${String(claims.version)}`);
    if (junitSource.sha256 !== sha256(/** @type {Buffer} */ (files["junit.xml"]))) problems.push("El JUnit adjunto no es el del informe de afirmaciones");
    // Un informe hecho con otra lista de afirmaciones (una sola, o la de otra versión) saldría en verde igual.
    if (claimsSource.sha256 !== sha256(expected.claimsFile)) problems.push(`El informe de afirmaciones no es del modelo de amenazas de este tag (${CLAIMS_FILE})`);
  }

  // El informe solo mira los tests que citan una afirmación; aquí cuentan todos.
  try {
    const { junit, failed, skipped } = junitOutcome(/** @type {Buffer} */ (files["junit.xml"]));
    if (junit.cases.length === 0 || junit.declared === null || junit.declared.tests !== junit.cases.length) {
      problems.push("El JUnit no dice cuántos tests trae, o no trae todos los que dice");
    }
    if (failed.length > 0) {
      problems.push(`En el JUnit ${failed.length === 1 ? "hay un test que falla" : `hay ${failed.length} tests que fallan`}: ${testNames(failed)}`);
    } else if ((junit.declared?.failures ?? 0) > 0 || (junit.declared?.errors ?? 0) > 0) {
      problems.push("El JUnit dice que hay tests que fallan o que dan error");
    }
    if (skipped.length > 0) {
      problems.push(`En el JUnit ${skipped.length === 1 ? "hay un test saltado" : `hay ${skipped.length} tests saltados`}, y en la pasada de una versión no se salta ninguno: ${testNames(skipped)}`);
    }
  } catch (e) {
    problems.push(`junit.xml no se puede leer: ${e instanceof Error ? e.message : String(e)}`);
  }

  const redeem = json(/** @type {Buffer} */ (files["e1-redeem.json"]));
  if (redeem === null) {
    problems.push("e1-redeem.json no es un objeto JSON");
  } else {
    if (redeem.ok !== true) problems.push("El canje real no terminó bien");
    if (redeem.network !== "testnet") problems.push(`El canje real no es de testnet: ${String(redeem.network)}`);
    if (redeem.digest !== digest || redeem.digestFromRegistry !== true) problems.push(`El canje real no se hizo con la imagen publicada: ${String(redeem.digest)}`);
    if (redeem.version !== version) problems.push(`El canje real es de otra versión: ${String(redeem.version)}`);
    const hash = typeof redeem.txHash === "string" && /^[0-9a-f]{64}$/.test(redeem.txHash) ? redeem.txHash : null;
    if (hash === null) problems.push("El canje real no trae el hash de su transacción");
    // El enlace va tal cual a las notas del Release: tiene que ser el de esa transacción, y no otro.
    else if (redeem.expert !== `${EXPLORER}${hash}`) problems.push("El canje real no trae el enlace a su transacción");
  }

  if (/** @type {Buffer} */ (files["image-digest.txt"]).toString("utf8") !== `${expected.image}\n`) {
    problems.push("image-digest.txt no dice la imagen publicada");
  }

  const sbom = json(/** @type {Buffer} */ (files["sbom.spdx.json"]));
  if (sbom === null || typeof sbom.spdxVersion !== "string" || !sbom.spdxVersion.startsWith("SPDX-") || !Array.isArray(sbom.packages) || sbom.packages.length === 0) {
    problems.push("sbom.spdx.json no es un SBOM en SPDX con paquetes");
  }
  return problems;
}

/**
 * El contenido de `SHA256SUMS`, en el formato de `sha256sum`: lo comprueba `sha256sum -c SHA256SUMS`.
 * @param {Record<string, Buffer | undefined>} files
 * @returns {string}
 */
export function checksums(files) {
  return ASSETS.map((name) => `${sha256(/** @type {Buffer} */ (files[name]))}  ${name}\n`).join("");
}

/**
 * Las notas del Release. Solo de unos adjuntos que ya pasaron `checkAssets`: de
 * un JUnit con tests que fallan o saltados no hay notas (lanza un error).
 * @param {Record<string, Buffer | undefined>} files
 * @param {{ tag: string, image: string, repository: string | null, run: string | null }} context
 * @returns {string}
 */
export function releaseNotes(files, context) {
  const claims = json(/** @type {Buffer} */ (files["claims-report.json"])) ?? {};
  const redeem = json(/** @type {Buffer} */ (files["e1-redeem.json"])) ?? {};
  const totals = isRecord(claims.totals) ? claims.totals : {};
  const { junit, failed, skipped } = junitOutcome(/** @type {Buffer} */ (files["junit.xml"]));
  if (failed.length > 0 || skipped.length > 0) throw new Error("release-assets: no hay notas para un JUnit con tests que fallan o saltados");
  const at = (/** @type {string} */ path) => (context.repository === null ? `\`${path}\`` : `[\`${path}\`](${context.repository}/blob/${context.tag}/${path})`);
  const slug = context.repository === null ? "<dueño>/raiz-relayer" : context.repository.replace(/^https?:\/\/[^/]+\//, "");
  const lines = [
    `> **${BANNER}**`,
    "",
    `Imagen: \`${context.image}\``,
    "",
    `Qué trae esta versión: «Notas de versión», en ${at("README.md")}. Cómo se despliega: ${at("docs/deployment.md")}.`,
    "",
    "## Cómo comprobarla",
    "",
    `Los pasos, con su explicación, están en ${at("docs/build.md")}.`,
    "",
    "```bash",
    "# La firma del tag, sin GitHub: con git y la lista de llaves de la rama principal.",
    "# Desde una copia de la rama principal, no después de `git checkout` del tag.",
    `git fetch origin "+refs/heads/main:refs/remotes/origin/main" "+refs/tags/${context.tag}:refs/tags/${context.tag}"`,
    `bash scripts/verify-tag.sh ${context.tag}`,
    "# De dónde salió la imagen",
    `gh attestation verify oci://${context.image} --repo ${slug}`,
    "# Los adjuntos de esta página, una vez descargados",
    `sha256sum -c ${CHECKSUMS}`,
    "```",
    "",
    "## Adjuntos",
    "",
    "| Archivo | Qué es |",
    "|---|---|",
    `| \`claims-report.json\` | Cada afirmación del modelo de amenazas (${at("docs/threat-model.md")}) con los tests que la respaldan: ${String(totals.claimsPassed)} de ${String(totals.claims)} |`,
    `| \`junit.xml\` | El reporte de tests del que sale ese informe: los ${junit.cases.length} tests pasan, y ninguno está saltado |`,
    "| `sbom.spdx.json` | El SBOM de la imagen, el mismo que va con ella en el registro |",
    "| `image-digest.txt` | La imagen, con su digest |",
    "| `compose.yaml` | El despliegue de referencia de esta versión |",
    `| \`e1-redeem.json\` | Un canje real en testnet hecho con esta imagen: [la transacción](${String(redeem.expert)}) |`,
    `| \`${CHECKSUMS}\` | Los SHA-256 de los demás |`,
  ];
  if (context.run !== null) lines.push("", `Lo generó este run: ${context.run}`);
  return `${lines.join("\n")}\n`;
}

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @returns {Options}
 */
function parseArgs(argv, env) {
  /** @type {Record<string, string>} */
  const given = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i] ?? "";
    const value = argv[i + 1];
    if (!["--dir", "--tag", "--commit", "--image", "--claims", "--compose", "--notes"].includes(flag)) throw new Error(`Opción desconocida: ${flag}`);
    if (value === undefined || value.startsWith("--")) throw new Error(`A ${flag} le falta su valor`);
    given[flag.slice(2)] = value;
  }
  for (const required of ["dir", "tag", "commit", "image"]) {
    if (given[required] === undefined) throw new Error(`Falta --${required}`);
  }
  const repository = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}` : null;
  return {
    dir: /** @type {string} */ (given.dir),
    tag: /** @type {string} */ (given.tag),
    commit: /** @type {string} */ (given.commit),
    image: /** @type {string} */ (given.image),
    claims: given.claims ?? CLAIMS_FILE,
    compose: given.compose ?? "compose.yaml",
    notes: given.notes ?? null,
    repository,
    run: repository !== null && env.GITHUB_RUN_ID ? `${repository}/actions/runs/${env.GITHUB_RUN_ID}` : null,
    githubRepository: env.GITHUB_REPOSITORY || null,
  };
}

/**
 * @param {string[]} argv Los argumentos, sin `node` ni el nombre del script.
 * @param {NodeJS.ProcessEnv} env
 * @param {(line: string) => void} [log]
 * @returns {number} 0 si los adjuntos quedan listos; 1 si algo no cuadra; 2 si no se pudo empezar.
 */
export function main(argv, env, log = (line) => void console.log(line)) {
  /** @type {Options} */
  let options;
  /** @type {Record<string, Buffer | undefined>} */
  const files = {};
  /** @type {Buffer | undefined} */
  let claimsFile;
  try {
    options = parseArgs(argv, env);
    if (!existsSync(options.dir) || !statSync(options.dir).isDirectory()) throw new Error(`No existe la carpeta ${options.dir}`);
    for (const name of ASSETS) {
      const path = name === "compose.yaml" ? resolve(options.compose) : join(options.dir, name);
      files[name] = existsSync(path) ? readFileSync(path) : undefined;
    }
    claimsFile = existsSync(options.claims) ? readFileSync(options.claims) : undefined;
  } catch (e) {
    log(`release-assets: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }

  const problems = checkAssets(files, { tag: options.tag, commit: options.commit, image: options.image, githubRepository: options.githubRepository, claimsFile });
  if (problems.length > 0) {
    for (const problem of problems) log(`release-assets: ${problem}`);
    return 1;
  }

  const target = join(options.dir, "compose.yaml");
  if (resolve(options.compose) !== resolve(target)) copyFileSync(options.compose, target);
  const sums = checksums(files);
  writeFileSync(join(options.dir, CHECKSUMS), sums);
  if (options.notes !== null) writeFileSync(options.notes, releaseNotes(files, options));
  log(sums.trimEnd());
  log(`Adjuntos listos en ${options.dir}: ${[...ASSETS, CHECKSUMS].join(", ")}`);
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2), process.env);
}
