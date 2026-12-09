/**
 * La comprobación del tag de una versión (scripts/verify-tag.sh), que es lo
 * primero que hace el workflow `release` y lo que corre quien recibe la
 * versión. Se prueba con git y ssh-keygen de verdad, sobre un repositorio
 * temporal con llaves de usar y tirar.
 *
 * En Windows necesita el bash de Git; si no está, se salta (en CI corre siempre).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tmpDir } from "../helpers/tmp.js";

const SCRIPT = fileURLToPath(new URL("../../scripts/verify-tag.sh", import.meta.url)).replace(/\\/g, "/");

function findBash(): string | null {
  if (process.platform !== "win32") return "bash";
  try {
    // …/Git/mingw64/libexec/git-core → …/Git/bin/bash.exe
    const candidate = join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "..", "..", "..", "bin", "bash.exe");
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}
const bash = findBash();

interface Repo {
  dir: string;
  env: NodeJS.ProcessEnv;
  commit: string;
}
let repo: Repo;
/** Las carpetas del repositorio de prueba y de sus llaves, que duran lo que el archivo. */
const created: string[] = [];
const suiteDir = (name: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `raiz-verify-tag-${name}-`));
  created.push(dir);
  return dir;
};

const git = (args: string[]): string => execFileSync("git", args, { cwd: repo.dir, env: repo.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function verify(args: string[], extraEnv: NodeJS.ProcessEnv = {}): { code: number | null; out: string; err: string } {
  const result = spawnSync(bash as string, [SCRIPT, ...args], { cwd: repo.dir, env: { ...repo.env, ...extraEnv }, encoding: "utf8" });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

describe.skipIf(bash === null)("el tag de una versión", () => {
  afterAll(() => {
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
  });

  beforeAll(() => {
    const dir = suiteDir("repo");
    const keys = suiteDir("llaves");
    const emptyConfig = join(keys, "gitconfig");
    writeFileSync(emptyConfig, "");
    // Ni la configuración de quien corre el test ni la del sistema: solo lo que se dice aquí.
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1", GITHUB_ACTIONS: "", GITHUB_OUTPUT: "" };
    repo = { dir, env, commit: "" };

    const key = (name: string): { path: string; line: string } => {
      const path = join(keys, name).replace(/\\/g, "/");
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", path], { stdio: "ignore" });
      const [type, body] = readFileSync(`${path}.pub`, "utf8").trim().split(" ");
      return { path, line: `${name} namespaces="git" ${type} ${body}\n` };
    };
    const maintainer = key("mantenedora");
    const stranger = key("otra-persona");
    const write = (file: string, content: string): void => {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), content);
    };
    const commitAll = (message: string): string => {
      git(["add", "-A"]);
      git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", message]);
      return git(["rev-parse", "HEAD"]);
    };
    const signedTag = (name: string, signer: { path: string }, at: string): void => {
      git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "gpg.format=ssh", "-c", `user.signingkey=${signer.path}`, "tag", "-s", name, "-m", name, at]);
    };

    git(["init", "-q", "-b", "main"]);
    git(["config", "core.autocrlf", "false"]);
    write("package.json", '{\n  "name": "x",\n  "version": "0.4.0",\n  "private": true\n}\n');
    commitAll("sin llaves todavía");
    git(["branch", "sin-llaves"]);

    write("allowed_signers", maintainer.line);
    const released = commitAll("llaves de quien firma las versiones");
    repo.commit = released;

    signedTag("v0.4.0", maintainer, released);
    signedTag("v0.4.0-rc.1", maintainer, released);
    signedTag("v0.5.0", maintainer, released); // firmado, pero package.json dice otra versión
    git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "tag", "-a", "v0.4.0-rc.2", "-m", "anotado y sin firma", released]);
    git(["tag", "v0.4.0-rc.3", released]); // ligero
    signedTag("v0.4.0-rc.4", stranger, released); // firma válida, de una llave que no está en la lista
    signedTag("0.4.0", maintainer, released); // sin la v

    // Un commit que no está en main: firmado por quien debe, pero fuera de la rama principal.
    git(["checkout", "-q", "-b", "aparte"]);
    write("nota.txt", "trabajo sin fusionar\n");
    const aside = commitAll("trabajo sin fusionar");
    signedTag("v0.4.0-rc.5", maintainer, aside);

    // Un commit que se añade a sí mismo como firmante: el tag trae consigo la llave que lo daría por bueno.
    write("allowed_signers", maintainer.line + stranger.line);
    const selfSigned = commitAll("me añado a la lista");
    signedTag("v0.4.0-rc.6", stranger, selfSigned);
    git(["checkout", "-q", "main"]);
  }, 120_000);

  it("firmado por una llave de la lista, con la versión de package.json y en la rama principal: vale", () => {
    const { code, out, err } = verify(["v0.4.0", "main"]);
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(out).toContain("tag:      v0.4.0");
    expect(out).toContain("versión:  0.4.0");
    expect(out).toContain(`commit:   ${repo.commit} (está en main)`);
    expect(out).toMatch(/firma: {4}Good "git" signature for mantenedora with ED25519 key SHA256:/);
  });

  it("deja en las salidas del paso el tag sin la v, la versión, el commit y si es un ensayo", () => {
    const outputs = join(tmpDir(), "salidas");
    writeFileSync(outputs, "");
    expect(verify(["v0.4.0", "main"], { GITHUB_OUTPUT: outputs }).code).toBe(0);
    expect(readFileSync(outputs, "utf8")).toBe(`tag=0.4.0\nversion=0.4.0\ncommit=${repo.commit}\nprerelease=false\n`);

    writeFileSync(outputs, "");
    expect(verify(["v0.4.0-rc.1", "main"], { GITHUB_OUTPUT: outputs }).code).toBe(0);
    expect(readFileSync(outputs, "utf8")).toBe(`tag=0.4.0-rc.1\nversion=0.4.0\ncommit=${repo.commit}\nprerelease=true\n`);
  });

  it.each<[string, string[], RegExp]>([
    ["no tiene la forma vX.Y.Z", ["0.4.0", "main"], /el tag 0\.4\.0 no tiene la forma vX\.Y\.Z ni vX\.Y\.Z-rc\.N/],
    ["trae algo más que la versión", ["v0.4.0-beta", "main"], /no tiene la forma/],
    ["no existe", ["v9.9.9", "main"], /no existe el tag v9\.9\.9/],
    ["no es la versión de package.json", ["v0.5.0", "main"], /el tag v0\.5\.0 no corresponde a la versión 0\.4\.0 de package\.json/],
    ["es anotado pero no lleva firma", ["v0.4.0-rc.2", "main"], /no lleva una firma válida de una llave de allowed_signers \(main\)/],
    ["es ligero", ["v0.4.0-rc.3", "main"], /es ligero: no lleva firma/],
    ["lo firma una llave que no está en la lista", ["v0.4.0-rc.4", "main"], /no lleva una firma válida de una llave de allowed_signers/],
    ["su commit no está en la rama principal", ["v0.4.0-rc.5", "main"], /el commit del tag v0\.4\.0-rc\.5 \([0-9a-f]{40}\) no está en main/],
    ["trae en su propio commit la llave que lo firma", ["v0.4.0-rc.6", "main"], /no lleva una firma válida de una llave de allowed_signers \(main\)/],
    ["la rama principal no tiene lista de llaves", ["v0.4.0", "sin-llaves"], /no hay archivo allowed_signers en sin-llaves/],
    ["la rama principal no existe", ["v0.4.0", "origin/main"], /no existe la rama principal origin\/main/],
  ])("si el tag %s, no vale", (_what, args, message) => {
    const outputs = join(tmpDir(), "salidas");
    writeFileSync(outputs, "");
    const { code, err, out } = verify(args, { GITHUB_OUTPUT: outputs });
    expect(err).toMatch(message);
    expect(code).toBe(1);
    expect(out).not.toContain("firma:");
    expect(readFileSync(outputs, "utf8")).toBe("");
  });

  it("en GitHub Actions el motivo sale además como anotación de error", () => {
    const { code, out } = verify(["v0.4.0-rc.3", "main"], { GITHUB_ACTIONS: "true" });
    expect(code).toBe(1);
    expect(out).toContain("::error::el tag v0.4.0-rc.3 es ligero");
  });

  it("sin argumentos explica cómo se usa", () => {
    const { code, err } = verify([]);
    expect(code).toBe(2);
    expect(err).toContain("Uso: bash scripts/verify-tag.sh <tag>");
  });
});
