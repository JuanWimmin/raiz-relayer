/**
 * Los adjuntos del Release (scripts/release-assets.mjs): antes de crear el
 * Release en borrador, el workflow comprueba que el informe de afirmaciones, el
 * JUnit, el SBOM, el digest y la evidencia del canje hablan de lo mismo, que
 * ningún test falla ni está saltado, y que la imagen es la de este repositorio.
 *
 * Las piezas de prueba las escriben los mismos programas que en el workflow
 * (scripts/claims-report.mjs y scripts/deploy/redeem.ts): si uno cambia la
 * forma de lo que escribe, esto lo nota.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main as claimsMain } from "../../scripts/claims-report.mjs";
import { Checklist, packageVersion } from "../../scripts/deploy/common.js";
import { type E2eSettings, writeEvidence } from "../../scripts/deploy/redeem.js";
import { ASSETS, BANNER, CHECKSUMS, checkAssets, checksums, main, releaseNotes } from "../../scripts/release-assets.mjs";
import { tmpDir } from "../helpers/tmp.js";

const VERSION = packageVersion();
const TAG = `v${VERSION}`;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const DIGEST = `sha256:${"ab".repeat(32)}`;
const IMAGE = `ghcr.io/alguien/raiz-relayer@${DIGEST}`;
const TX = "cd".repeat(32);
const REPO_ENV = { GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "alguien/raiz-relayer", GITHUB_RUN_ID: "77" };
const sha256 = (content: Buffer | string): string => createHash("sha256").update(content).digest("hex");

// Las etiquetas de ejemplo se arman aquí para que este archivo no las lleve escritas:
// test/claims/model.test.ts busca en los tests las etiquetas de afirmaciones de verdad.
const tag = (n: number): string => `[${["TM", "AAA", `0${n}`].join("-")}]`;
/** Un JUnit como el de vitest: el tercer test, sin etiqueta, pasa o termina con lo que se diga (`<skipped/>`, `<failure …>`). */
const junit = (third = ""): string =>
  [
    '<?xml version="1.0" encoding="UTF-8" ?>',
    `<testsuites name="vitest tests" tests="3" failures="${third.startsWith("<failure") ? 1 : 0}" errors="0" time="1.5">`,
    `    <testsuite name="test/x.test.ts" tests="3" failures="${third.startsWith("<failure") ? 1 : 0}" errors="0" skipped="${third === "<skipped/>" ? 1 : 0}" time="1">`,
    `        <testcase classname="test/x.test.ts" name="a &gt; ${tag(1)} uno" time="0.1"></testcase>`,
    `        <testcase classname="test/x.test.ts" name="a &gt; ${tag(2)} dos" time="0.1"></testcase>`,
    `        <testcase classname="test/x.test.ts" name="a &gt; sin etiqueta" time="0">${third}</testcase>`,
    "    </testsuite>",
    "</testsuites>",
    "",
  ].join("\n");
const JUNIT = junit();
const CLAIMS = {
  schema: 1,
  document: "docs/threat-model.md",
  claims: [
    { id: "TM-AAA-01", group: "uno", claim: "La primera" },
    { id: "TM-AAA-02", group: "uno", claim: "La segunda" },
  ],
};
const CLAIMS_FILE = Buffer.from(JSON.stringify(CLAIMS));

/** Los valores que deja un canje que terminó bien (scripts/deploy/redeem.ts → run). */
const REDEEM_VALUES = {
  contract: "CBGOVERNANCE",
  function: "mint_resident",
  territoryId: "ce47120000000000000000000000000000000000000000000000000000000001",
  admin: "GADMIN",
  signer: "GSIGNER",
  version: VERSION,
  image: IMAGE,
  txHash: TX,
  ledger: 1234,
  expert: `https://stellar.expert/explorer/testnet/tx/${TX}`,
  resident: "GRESIDENT",
  digest: DIGEST,
  digestFromRegistry: true,
};

/** Escribe en la carpeta el JUnit y el informe de afirmaciones que sale de él, como en el workflow. */
function report(dir: string, claimsFile: string, junitText: string): void {
  writeFileSync(join(dir, "junit.xml"), junitText);
  const code = claimsMain(["--claims", claimsFile, "--junit", join(dir, "junit.xml"), "--out", join(dir, "claims-report.json")], { ...REPO_ENV, GITHUB_SHA: COMMIT, GITHUB_REF_NAME: TAG }, () => {});
  expect(code).toBe(0);
}

/** Una carpeta con lo que los jobs anteriores dejan al de `draft`, y aparte el compose.yaml y el archivo de afirmaciones del tag. */
function scene(junitText = JUNIT): { dir: string; compose: string; claims: string; notes: string; args: string[] } {
  const dir = tmpDir();
  const elsewhere = tmpDir();
  const claims = join(elsewhere, "claims.json");
  writeFileSync(claims, CLAIMS_FILE);
  report(dir, claims, junitText);

  const checks = new Checklist(() => {});
  checks.expect("canje: 200 con su transacción", true, `txHash ${TX}`);
  const settings = { out: join(dir, "e1-redeem.json"), commit: COMMIT, ref: TAG, runUrl: "https://github.com/alguien/raiz-relayer/actions/runs/77" } as E2eSettings;
  writeEvidence(settings, checks, REDEEM_VALUES);

  writeFileSync(join(dir, "image-digest.txt"), `${IMAGE}\n`);
  writeFileSync(join(dir, "sbom.spdx.json"), JSON.stringify({ spdxVersion: "SPDX-2.3", packages: [{ name: "node", versionInfo: "24" }] }));
  const compose = join(elsewhere, "compose.yaml");
  writeFileSync(compose, "services:\n  relayer:\n    image: x\n");
  const notes = join(elsewhere, "notas.md");
  return { dir, compose, claims, notes, args: ["--dir", dir, "--tag", TAG, "--commit", COMMIT, "--image", IMAGE, "--claims", claims, "--compose", compose, "--notes", notes] };
}

function filesOf(s: { dir: string; compose: string }): Record<string, Buffer | undefined> {
  const files: Record<string, Buffer | undefined> = {};
  for (const name of ASSETS) {
    const path = name === "compose.yaml" ? s.compose : join(s.dir, name);
    files[name] = existsSync(path) ? readFileSync(path) : undefined;
  }
  return files;
}
const EXPECTED = { tag: TAG, commit: COMMIT, image: IMAGE, githubRepository: "alguien/raiz-relayer", claimsFile: CLAIMS_FILE };

/** Cambia un JSON de la escena. */
function rewrite(dir: string, name: string, change: (value: Record<string, unknown>) => void): void {
  const value = JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>;
  change(value);
  writeFileSync(join(dir, name), JSON.stringify(value));
}
const sourcesOf = (value: Record<string, unknown>): Record<string, unknown> => value.sources as Record<string, unknown>;

describe("los adjuntos del Release", () => {
  it("lo que dejan el informe de afirmaciones y el canje, tal cual lo escriben, vale", () => {
    const s = scene();
    expect(checkAssets(filesOf(s), EXPECTED)).toEqual([]);
    expect(checkAssets(filesOf(s), { ...EXPECTED, tag: `${TAG}-rc.1` })).toEqual([]);
    // El nombre del repositorio, como lo da GitHub, puede llevar mayúsculas: el de la imagen, no.
    expect(checkAssets(filesOf(s), { ...EXPECTED, githubRepository: "Alguien/Raiz-Relayer" })).toEqual([]);
  });

  it.each<[string, string, (value: Record<string, unknown>) => void, string]>([
    ["el informe no está en verde", "claims-report.json", (v) => void (v.ok = false), "El informe de afirmaciones no está en verde"],
    ["el informe trae problemas", "claims-report.json", (v) => void (v.problems = [{ kind: "unknown-claim" }]), "El informe de afirmaciones trae problemas"],
    ["el informe no trae su lista de problemas", "claims-report.json", (v) => void delete v.problems, "El informe de afirmaciones trae problemas"],
    ["queda una afirmación sin respaldo", "claims-report.json", (v) => void ((v.totals as Record<string, unknown>).claimsPassed = 1), "El informe de afirmaciones no respalda todas las afirmaciones"],
    ["el informe no tiene afirmaciones", "claims-report.json", (v) => void Object.assign(v.totals as object, { claims: 0, claimsPassed: 0 }), "El informe de afirmaciones no respalda todas las afirmaciones"],
    ["el informe no trae totales", "claims-report.json", (v) => void delete v.totals, "El informe de afirmaciones no respalda todas las afirmaciones"],
    ["el informe es de otro commit", "claims-report.json", (v) => void (v.commit = "f".repeat(40)), `El informe de afirmaciones es de otro commit: ${"f".repeat(40)}`],
    ["el informe no dice de qué commit es", "claims-report.json", (v) => void (v.commit = null), "El informe de afirmaciones es de otro commit: null"],
    ["el informe es de otra versión", "claims-report.json", (v) => void (v.version = "9.9.9"), "El informe de afirmaciones es de otra versión: 9.9.9"],
    ["el informe salió de otro JUnit", "claims-report.json", (v) => void ((sourcesOf(v).junit as Record<string, unknown>).sha256 = "0".repeat(64)), "El JUnit adjunto no es el del informe de afirmaciones"],
    ["el informe no dice de qué JUnit salió", "claims-report.json", (v) => void delete sourcesOf(v).junit, "El JUnit adjunto no es el del informe de afirmaciones"],
    ["el informe salió de otro modelo de amenazas", "claims-report.json", (v) => void ((sourcesOf(v).claims as Record<string, unknown>).sha256 = "0".repeat(64)), "El informe de afirmaciones no es del modelo de amenazas de este tag (docs/threat-model.claims.json)"],
    ["el informe no dice de qué modelo de amenazas salió", "claims-report.json", (v) => void delete sourcesOf(v).claims, "El informe de afirmaciones no es del modelo de amenazas de este tag (docs/threat-model.claims.json)"],
    ["el canje no terminó bien", "e1-redeem.json", (v) => void (v.ok = false), "El canje real no terminó bien"],
    ["el canje no es de testnet", "e1-redeem.json", (v) => void (v.network = "mainnet"), "El canje real no es de testnet: mainnet"],
    ["el canje se hizo con otra imagen", "e1-redeem.json", (v) => void (v.digest = `sha256:${"0".repeat(64)}`), `El canje real no se hizo con la imagen publicada: sha256:${"0".repeat(64)}`],
    ["el canje se hizo con una imagen construida en la pasada", "e1-redeem.json", (v) => void (v.digestFromRegistry = false), `El canje real no se hizo con la imagen publicada: ${DIGEST}`],
    ["el canje es de otra versión", "e1-redeem.json", (v) => void (v.version = "9.9.9"), "El canje real es de otra versión: 9.9.9"],
    ["el canje no trae su transacción", "e1-redeem.json", (v) => void delete v.txHash, "El canje real no trae el hash de su transacción"],
    ["el canje trae un hash que no lo es", "e1-redeem.json", (v) => void (v.txHash = "CD".repeat(32)), "El canje real no trae el hash de su transacción"],
    ["el enlace del canje es de otra transacción", "e1-redeem.json", (v) => void (v.expert = `https://stellar.expert/explorer/testnet/tx/${"0".repeat(64)}`), "El canje real no trae el enlace a su transacción"],
    ["el enlace del canje lleva a otro sitio", "e1-redeem.json", (v) => void (v.expert = `https://example.invalid/tx/${TX}`), "El canje real no trae el enlace a su transacción"],
    ["el canje no trae enlace", "e1-redeem.json", (v) => void delete v.expert, "El canje real no trae el enlace a su transacción"],
    ["el SBOM no dice su formato", "sbom.spdx.json", (v) => void delete v.spdxVersion, "sbom.spdx.json no es un SBOM en SPDX con paquetes"],
    ["el SBOM es de otro formato", "sbom.spdx.json", (v) => void (v.spdxVersion = "CycloneDX-1.5"), "sbom.spdx.json no es un SBOM en SPDX con paquetes"],
    ["el SBOM no lista paquetes", "sbom.spdx.json", (v) => void (v.packages = []), "sbom.spdx.json no es un SBOM en SPDX con paquetes"],
  ])("si %s, no vale", (_what, file, change, problem) => {
    const s = scene();
    rewrite(s.dir, file, change);
    expect(checkAssets(filesOf(s), EXPECTED)).toEqual([problem]);
  });

  it("si el informe no dice de qué salió, no vale por las dos cosas", () => {
    const s = scene();
    rewrite(s.dir, "claims-report.json", (v) => void (v.sources = null));
    expect(checkAssets(filesOf(s), EXPECTED)).toEqual([
      "El JUnit adjunto no es el del informe de afirmaciones",
      "El informe de afirmaciones no es del modelo de amenazas de este tag (docs/threat-model.claims.json)",
    ]);
  });

  it.each<[string, string, string, string]>([
    ["el JUnit es otro", "junit.xml", JUNIT.replace("uno", "otro"), "El JUnit adjunto no es el del informe de afirmaciones"],
    ["el digest publicado es otro", "image-digest.txt", `ghcr.io/alguien/raiz-relayer@sha256:${"0".repeat(64)}\n`, "image-digest.txt no dice la imagen publicada"],
    ["el digest viene con algo más", "image-digest.txt", `${IMAGE}\notra línea\n`, "image-digest.txt no dice la imagen publicada"],
    ["el informe no es JSON", "claims-report.json", "<html>", "claims-report.json no es un objeto JSON"],
    ["el informe es una lista", "claims-report.json", "[]", "claims-report.json no es un objeto JSON"],
    ["la evidencia del canje no es JSON", "e1-redeem.json", "no", "e1-redeem.json no es un objeto JSON"],
    ["el SBOM no es JSON", "sbom.spdx.json", "null", "sbom.spdx.json no es un SBOM en SPDX con paquetes"],
  ])("si %s, no vale", (_what, file, content, problem) => {
    const s = scene();
    writeFileSync(join(s.dir, file), content);
    expect(checkAssets(filesOf(s), EXPECTED)).toEqual([problem]);
  });

  it("si un test falla no vale, aunque los etiquetados pasen y el informe de afirmaciones salga en verde", () => {
    const s = scene(junit('<failure message="esperaba 1 y llegó 2" type="AssertionError"></failure>'));
    const claims = JSON.parse(readFileSync(join(s.dir, "claims-report.json"), "utf8")) as { ok: boolean; totals: { failed: number } };
    expect(claims.ok).toBe(true);
    expect(claims.totals.failed).toBe(1);
    expect(checkAssets(filesOf(s), EXPECTED)).toEqual(["En el JUnit hay un test que falla: a > sin etiqueta"]);
  });

  it("si un test está saltado no vale: en la pasada de una versión no se salta ninguno", () => {
    const s = scene(junit("<skipped/>"));
    expect((JSON.parse(readFileSync(join(s.dir, "claims-report.json"), "utf8")) as { ok: boolean }).ok).toBe(true);
    expect(checkAssets(filesOf(s), EXPECTED)).toEqual(["En el JUnit hay un test saltado, y en la pasada de una versión no se salta ninguno: a > sin etiqueta"]);
  });

  it("si el JUnit no dice cuántos tests trae, no vale: no se sabe si está entero", () => {
    const s = scene(JUNIT.replace(/<testsuites [^>]*>/, "<testsuites>"));
    expect((JSON.parse(readFileSync(join(s.dir, "claims-report.json"), "utf8")) as { ok: boolean }).ok).toBe(true);
    expect(checkAssets(filesOf(s), EXPECTED)).toEqual(["El JUnit no dice cuántos tests trae, o no trae todos los que dice"]);
  });

  it.each(ASSETS)("si falta %s, o está vacío, no vale", (name) => {
    const s = scene();
    const files = filesOf(s);
    expect(checkAssets({ ...files, [name]: undefined }, EXPECTED)).toEqual([`Falta ${name}, o está vacío`]);
    expect(checkAssets({ ...files, [name]: Buffer.alloc(0) }, EXPECTED)).toEqual([`Falta ${name}, o está vacío`]);
  });

  it.each<[string, Partial<typeof EXPECTED> | { githubRepository: null } | { claimsFile: undefined }, RegExp]>([
    ["el tag no tiene la forma de una versión", { tag: "0.4.0" }, /^El tag 0\.4\.0 no tiene la forma vX\.Y\.Z ni vX\.Y\.Z-rc\.N$/],
    ["la imagen viene por su tag y no por su digest", { image: "ghcr.io/alguien/raiz-relayer:0.4.0" }, /^La imagen tiene que venir con su digest/],
    ["la imagen no es de GHCR", { image: `docker.io/alguien/raiz-relayer@${DIGEST}` }, /^La imagen tiene que venir con su digest/],
    ["el commit viene abreviado", { commit: "0123456" }, /^El commit no es un SHA completo: 0123456$/],
    ["la imagen es de otro repositorio", { githubRepository: "otra-persona/raiz-relayer" }, /^La imagen no es la de este repositorio \(ghcr\.io\/otra-persona\/raiz-relayer\): ghcr\.io\/alguien\/raiz-relayer@sha256:/],
    ["no se sabe de qué repositorio es la versión", { githubRepository: null }, /^No se sabe de qué repositorio es la versión \(GITHUB_REPOSITORY\)/],
    ["falta el archivo de afirmaciones del tag", { claimsFile: undefined }, /^Falta el archivo de afirmaciones del tag \(docs\/threat-model\.claims\.json\), o está vacío$/],
  ])("si %s, no vale", (_what, change, problem) => {
    const s = scene();
    const problems = checkAssets(filesOf(s), { ...EXPECTED, ...change });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(problem);
  });

  it("el tag de otra versión no vale: ni el informe ni el canje son de ella", () => {
    const s = scene();
    expect(checkAssets(filesOf(s), { ...EXPECTED, tag: "v99.0.0" })).toEqual([
      `El informe de afirmaciones es de otra versión: ${VERSION}`,
      `El canje real es de otra versión: ${VERSION}`,
    ]);
  });
});

describe("SHA256SUMS y las notas", () => {
  it("los checksums van en el formato de sha256sum, uno por adjunto y en su orden", () => {
    const s = scene();
    const files = filesOf(s);
    const lines = checksums(files).split("\n");
    expect(lines.pop()).toBe("");
    expect(lines).toEqual(ASSETS.map((name) => `${sha256(files[name] as Buffer)}  ${name}`));
    expect(ASSETS).not.toContain(CHECKSUMS);
  });

  it("las notas empiezan por el límite de la versión y dicen cómo comprobarla", () => {
    const s = scene();
    const notes = releaseNotes(filesOf(s), { tag: TAG, image: IMAGE, repository: "https://github.com/alguien/raiz-relayer", run: "https://github.com/alguien/raiz-relayer/actions/runs/77" });
    expect(BANNER).toBe("Solo testnet, sin auditoría de seguridad, no apto para dinero real.");
    expect(notes.startsWith(`> **${BANNER}**\n\nImagen: \`${IMAGE}\`\n`)).toBe(true);
    // Con nombres completos: ni un tag llamado `main` u `origin/main` cambia lo que se trae.
    expect(notes).toContain(`git fetch origin "+refs/heads/main:refs/remotes/origin/main" "+refs/tags/${TAG}:refs/tags/${TAG}"\n`);
    expect(notes).toContain(`bash scripts/verify-tag.sh ${TAG}\n`);
    expect(notes).toContain(`gh attestation verify oci://${IMAGE} --repo alguien/raiz-relayer\n`);
    expect(notes).toContain("sha256sum -c SHA256SUMS\n");
    expect(notes).toContain(`[\`docs/build.md\`](https://github.com/alguien/raiz-relayer/blob/${TAG}/docs/build.md)`);
    expect(notes).toContain("con los tests que la respaldan: 2 de 2 |");
    expect(notes).toContain("El reporte de tests del que sale ese informe: los 3 tests pasan, y ninguno está saltado |");
    expect(notes).not.toMatch(/fallan/);
    expect(notes).toContain(`[la transacción](https://stellar.expert/explorer/testnet/tx/${TX})`);
    // Dónde están las notas de la versión, con comillas dobles: en las notas no hay comillas angulares.
    expect(notes).toContain(`Qué trae esta versión: "Notas de versión", en [\`README.md\`](https://github.com/alguien/raiz-relayer/blob/${TAG}/README.md).`);
    expect(notes).not.toMatch(/[«»]/);
    expect(notes.endsWith("Lo generó este run: https://github.com/alguien/raiz-relayer/actions/runs/77\n")).toBe(true);
    // Cada adjunto tiene su fila, y no se nombra ninguno que no se adjunte.
    const rows = [...notes.matchAll(/^\| `([^`]+)` \|/gm)].map((m) => m[1]);
    expect(rows).toEqual([...ASSETS, CHECKSUMS]);
  });

  it("no hay notas de un JUnit con tests que fallan o saltados", () => {
    for (const third of ['<failure message="no" type="AssertionError"></failure>', "<skipped/>"] as const) {
      const s = scene(junit(third));
      expect(() => releaseNotes(filesOf(s), { tag: TAG, image: IMAGE, repository: null, run: null })).toThrow(/no hay notas para un JUnit con tests que fallan o saltados/);
    }
  });

  it("fuera de GitHub las notas nombran los archivos sin enlazarlos", () => {
    const s = scene();
    const notes = releaseNotes(filesOf(s), { tag: TAG, image: IMAGE, repository: null, run: null });
    expect(notes).toContain("Los pasos, con su explicación, están en `docs/build.md`.");
    expect(notes).not.toContain("](https://github.com");
    expect(notes).not.toContain("Lo generó este run");
  });
});

describe("el comando", () => {
  it("con todo en orden copia compose.yaml, escribe SHA256SUMS y las notas, y sale con 0", () => {
    const s = scene();
    const lines: string[] = [];
    expect(main(s.args, REPO_ENV, (line) => lines.push(line))).toBe(0);

    expect(readdirSync(s.dir).sort()).toEqual([...ASSETS, CHECKSUMS].sort());
    expect(readFileSync(join(s.dir, "compose.yaml"), "utf8")).toBe(readFileSync(s.compose, "utf8"));
    const sums = readFileSync(join(s.dir, CHECKSUMS), "utf8");
    // Lo que dice SHA256SUMS es lo que hay en la carpeta que se adjunta.
    expect(sums).toBe(ASSETS.map((name) => `${sha256(readFileSync(join(s.dir, name)))}  ${name}\n`).join(""));
    const notes = readFileSync(s.notes, "utf8");
    expect(notes).toContain(`Imagen: \`${IMAGE}\``);
    expect(notes).toContain("Lo generó este run: https://github.com/alguien/raiz-relayer/actions/runs/77");
    expect(lines.at(-1)).toBe(`Adjuntos listos en ${s.dir}: ${[...ASSETS, CHECKSUMS].join(", ")}`);
  });

  it("sin --notes no escribe notas", () => {
    const s = scene();
    expect(main(s.args.slice(0, -2), { GITHUB_REPOSITORY: "alguien/raiz-relayer" }, () => {})).toBe(0);
    expect(existsSync(s.notes)).toBe(false);
    expect(existsSync(join(s.dir, CHECKSUMS))).toBe(true);
  });

  it("si algo no cuadra dice qué, no escribe nada y sale con 1", () => {
    const s = scene();
    rewrite(s.dir, "e1-redeem.json", (v) => void (v.digestFromRegistry = false));
    rewrite(s.dir, "claims-report.json", (v) => void (v.ok = false));
    const before = readdirSync(s.dir).sort();
    const lines: string[] = [];
    expect(main(s.args, REPO_ENV, (line) => lines.push(line))).toBe(1);
    expect(lines).toEqual([
      "release-assets: El informe de afirmaciones no está en verde",
      `release-assets: El canje real no se hizo con la imagen publicada: ${DIGEST}`,
    ]);
    expect(readdirSync(s.dir).sort()).toEqual(before);
    expect(existsSync(s.notes)).toBe(false);
  });

  it("si un test falla, sale con 1 y no escribe ni SHA256SUMS ni las notas", () => {
    const s = scene(junit('<failure message="no" type="AssertionError"></failure>'));
    const lines: string[] = [];
    expect(main(s.args, REPO_ENV, (line) => lines.push(line))).toBe(1);
    expect(lines).toEqual(["release-assets: En el JUnit hay un test que falla: a > sin etiqueta"]);
    expect(existsSync(join(s.dir, CHECKSUMS))).toBe(false);
    expect(existsSync(s.notes)).toBe(false);
  });

  it("el archivo de afirmaciones es, si no se dice otro, el del árbol en el que corre (docs/threat-model.claims.json)", () => {
    const s = scene();
    const lines: string[] = [];
    // El informe de la escena se hizo con otro archivo de afirmaciones: el de este repositorio no es el suyo.
    const withoutClaims = s.args.filter((_arg, i) => i !== s.args.indexOf("--claims") && i !== s.args.indexOf("--claims") + 1);
    expect(main(withoutClaims, REPO_ENV, (line) => lines.push(line))).toBe(1);
    expect(lines).toEqual(["release-assets: El informe de afirmaciones no es del modelo de amenazas de este tag (docs/threat-model.claims.json)"]);
  });

  it("si falta un adjunto sale con 1 y lo nombra", () => {
    const s = scene();
    const lines: string[] = [];
    expect(main([...s.args.slice(0, 10), "--compose", join(s.dir, "no-existe.yaml")], { GITHUB_REPOSITORY: "alguien/raiz-relayer" }, (line) => lines.push(line))).toBe(1);
    expect(lines).toEqual(["release-assets: Falta compose.yaml, o está vacío"]);
    expect(existsSync(join(s.dir, CHECKSUMS))).toBe(false);
  });

  it("sin GITHUB_REPOSITORY sale con 1: no se puede decir si la imagen es la de este repositorio", () => {
    const s = scene();
    const lines: string[] = [];
    expect(main(s.args, {}, (line) => lines.push(line))).toBe(1);
    expect(lines).toEqual(["release-assets: No se sabe de qué repositorio es la versión (GITHUB_REPOSITORY): sin eso no se puede comprobar que la imagen es la suya"]);
  });

  it.each<[string, (args: string[]) => string[], RegExp]>([
    ["falta una opción obligatoria", (args) => args.slice(2), /^release-assets: Falta --dir$/],
    ["una opción no existe", (args) => [...args, "--otra", "x"], /^release-assets: Opción desconocida: --otra$/],
    ["a una opción le falta su valor", (args) => [...args.slice(0, -1)], /^release-assets: A --notes le falta su valor$/],
    ["la carpeta no existe", (args) => ["--dir", join(args[1] as string, "no-existe"), ...args.slice(2)], /^release-assets: No existe la carpeta /],
  ])("si %s sale con 2", (_what, change, message) => {
    const s = scene();
    const lines: string[] = [];
    expect(main(change(s.args), {}, (line) => lines.push(line))).toBe(2);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(message);
    expect(existsSync(join(s.dir, CHECKSUMS))).toBe(false);
  });
});
