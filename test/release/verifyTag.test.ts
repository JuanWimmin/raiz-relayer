/**
 * La comprobación del tag de una versión (scripts/verify-tag.sh), que es lo
 * primero que hace el workflow `release` y lo que corre quien recibe la
 * versión. Se prueba con git y ssh-keygen de verdad, sobre un repositorio
 * temporal con llaves de usar y tirar.
 *
 * El repositorio de prueba queda como el del workflow, o peor: HEAD es un
 * commit que no está en la rama principal, y la carpeta de trabajo trae otro
 * package.json y otra lista de llaves. El guion no puede fiarse de nada de eso:
 * todo lo lee del objeto del tag y de la rama principal.
 *
 * En Windows necesita el bash de Git; si no está, se salta (en CI corre siempre).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bash } from "../helpers/bash.js";
import { tmpDir } from "../helpers/tmp.js";

const SCRIPT = fileURLToPath(new URL("../../scripts/verify-tag.sh", import.meta.url)).replace(/\\/g, "/");
/** El package.json de este repositorio, como lo guarda git (con `* text=auto`, sin CRLF). */
const REAL_PACKAGE = readFileSync(new URL("../../package.json", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const REAL_VERSION = (JSON.parse(REAL_PACKAGE) as { version: string }).version;
const REAL_TAG = `v${REAL_VERSION}-rc.90`;

interface Repo {
  dir: string;
  env: NodeJS.ProcessEnv;
  /** El commit de la rama principal en el que están v0.4.0 y sus ensayos. */
  commit: string;
  /** La punta de la rama principal. */
  tip: string;
  /** Un commit de fuera de la rama principal que trae en su lista la llave de otra persona. */
  selfSigned: string;
  /** El primer commit, sin lista de llaves. */
  withoutKeys: string;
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

/** Un package.json como lo escribe npm, con esa versión. */
const packageJson = (version: string): string => `{\n  "name": "x",\n  "version": "${version}",\n  "private": true\n}\n`;
/** Un bloque con la forma de una firma OpenPGP. No lo comprueba nadie: basta con que esté. */
const PGP_BLOCK = "-----BEGIN PGP SIGNATURE-----\n\niHUEABYKAB0WIQRZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ\n=ZZZZ\n-----END PGP SIGNATURE-----\n";

// Cada caso lanza bash, git y ssh-keygen varias veces: con la máquina cargada, los 10 s por defecto se quedan cortos.
describe.skipIf(bash === null)("el tag de una versión", { timeout: 60_000 }, () => {
  afterAll(() => {
    for (const dir of created) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  beforeAll(() => {
    const dir = suiteDir("repo");
    const keys = suiteDir("llaves");
    const emptyConfig = join(keys, "gitconfig");
    writeFileSync(emptyConfig, "");
    // Ni la configuración de quien corre el test ni la del sistema: solo lo que se dice aquí.
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1", GITHUB_ACTIONS: "", GITHUB_OUTPUT: "" };
    repo = { dir, env, commit: "", tip: "", selfSigned: "", withoutKeys: "" };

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
    /** Cuelga de refs/tags/<name> un objeto tag escrito a mano. */
    const hangTag = (name: string, content: string): void => {
      const file = join(keys, `objeto-${name}.txt`);
      writeFileSync(file, content);
      git(["update-ref", `refs/tags/${name}`, git(["hash-object", "-t", "tag", "-w", file.replace(/\\/g, "/")])]);
    };
    /** El cuerpo de un objeto tag que apunta a un commit: lo que git firma al hacer `git tag -s`. */
    const tagBody = (name: string, target: string, message = `${name}\n`): string => `object ${target}\ntype commit\ntag ${name}\ntagger Test <test@example.invalid> 1780000000 +0000\n\n${message}`;
    /** La firma SSH de la mantenedora sobre ese cuerpo, para los tags de git. */
    const sshSignature = (name: string, body: string): string => {
      const file = join(keys, `cuerpo-${name}.txt`).replace(/\\/g, "/");
      writeFileSync(file, body);
      execFileSync("ssh-keygen", ["-Y", "sign", "-f", maintainer.path, "-n", "git", file], { stdio: "ignore" });
      return readFileSync(`${file}.sig`, "utf8");
    };

    git(["init", "-q", "-b", "main"]);
    git(["config", "core.autocrlf", "false"]);
    write("package.json", packageJson("0.4.0"));
    repo.withoutKeys = commitAll("sin llaves todavía");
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
    // El mismo objeto firmado, colgado de otro nombre: `git tag v0.4.0-rc.7 v0.4.0-rc.1` no firma nada.
    git(["tag", "v0.4.0-rc.7", "refs/tags/v0.4.0-rc.1"]);
    // Firmado por quien debe, pero lo que firma es otro tag, no un commit.
    signedTag("v0.4.0-rc.8", maintainer, "refs/tags/v0.4.0-rc.1");
    // Con forma de firma OpenPGP: no la puede comprobar allowed_signers.
    hangTag("v0.4.0-rc.9", tagBody("v0.4.0-rc.9", released) + PGP_BLOCK);
    // La firma SSH de la mantenedora, válida, sobre un cuerpo que ya trae otra firma.
    const doubled = tagBody("v0.4.0-rc.10", released, `v0.4.0-rc.10\n${PGP_BLOCK}`);
    hangTag("v0.4.0-rc.10", doubled + sshSignature("v0.4.0-rc.10", doubled));
    // La firma SSH de la mantenedora, válida, con las líneas de su bloque en CRLF: ssh-keygen la acepta.
    const crlf = tagBody("v0.4.0-rc.14", released);
    hangTag("v0.4.0-rc.14", crlf + sshSignature("v0.4.0-rc.14", crlf).replace(/\n/g, "\r\n"));

    // Un commit que no está en main: firmado por quien debe, pero fuera de la rama principal.
    git(["checkout", "-q", "-b", "aparte"]);
    write("nota.txt", "trabajo sin fusionar\n");
    const aside = commitAll("trabajo sin fusionar");
    signedTag("v0.4.0-rc.5", maintainer, aside);

    // Un commit que se añade a sí mismo como firmante: el tag trae consigo la llave que lo daría por bueno.
    write("allowed_signers", maintainer.line + stranger.line);
    repo.selfSigned = commitAll("me añado a la lista");
    signedTag("v0.4.0-rc.6", stranger, repo.selfSigned);
    git(["checkout", "-q", "main"]);

    // package.json que se leen de una manera con JSON.parse y de otra con un lector que se fíe de la primera línea
    // que se le parezca, y uno legítimo que no tiene la forma de npm. Están en la rama principal y los firma quien debe:
    // lo único que falla en ellos es cómo dicen su versión.
    const variant = (n: number, content: string): void => {
      write("package.json", content);
      signedTag(`v0.4.0-rc.${n}`, maintainer, commitAll(`package.json raro (${n})`));
    };
    variant(11, '{\n  "name": "x",\n  "version": "0.4.0",\n  "private": true,\n  "\\u0076ersion": "6.6.6"\n}\n');
    variant(12, '{\n  "name": "x",\n  "version": "0.4.0",\n  "private": true,\n  "version": "6.6.6"\n}\n');
    variant(13, '{\n  "name": "x",\n  "engines": {\n    "node": ">=24"\n  },\n  "version": "0.4.0"\n}\n');
    // Un \u que no es un escape (una barra escapada y una u): JSON.parse lo lee bien, pero aquí también cuenta.
    variant(15, '{\n  "name": "x",\n  "description": "C:\\\\users",\n  "version": "0.4.0"\n}\n');
    // El package.json de este repositorio, tal cual.
    write("package.json", REAL_PACKAGE);
    repo.tip = commitAll("el package.json de este repositorio");
    signedTag(REAL_TAG, maintainer, repo.tip);

    // Como en el workflow, o peor: HEAD en un commit de fuera de la rama principal, y en la carpeta de trabajo
    // otra versión (sin confirmar) y una lista de llaves con la de otra persona.
    git(["checkout", "-q", "--detach", repo.selfSigned]);
    write("package.json", packageJson("0.5.0"));
  }, 120_000);

  it("el repositorio de prueba tiene HEAD fuera de la rama principal, y en la carpeta de trabajo otra versión y otra lista de llaves", () => {
    expect(git(["rev-parse", "HEAD"])).toBe(repo.selfSigned);
    expect(spawnSync("git", ["merge-base", "--is-ancestor", "HEAD", "refs/heads/main"], { cwd: repo.dir, env: repo.env }).status).toBe(1);
    expect((JSON.parse(readFileSync(join(repo.dir, "package.json"), "utf8")) as { version: string }).version).toBe("0.5.0");
    expect(readFileSync(join(repo.dir, "allowed_signers"), "utf8")).toContain("otra-persona namespaces=");
  });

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

  it("la versión que lee del package.json de este repositorio es la que lee JSON.parse", () => {
    const outputs = join(tmpDir(), "salidas");
    writeFileSync(outputs, "");
    const { code, out, err } = verify([REAL_TAG, "main"], { GITHUB_OUTPUT: outputs });
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(out).toContain(`versión:  ${REAL_VERSION}\n`);
    expect(readFileSync(outputs, "utf8")).toContain(`\nversion=${REAL_VERSION}\n`);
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
    ["es la firma de otro tag colgada de su nombre", ["v0.4.0-rc.7", "main"], /el tag v0\.4\.0-rc\.7 no es lo que se firmó: el objeto firmado es el tag v0\.4\.0-rc\.1/],
    ["apunta a otro tag y no a un commit", ["v0.4.0-rc.8", "main"], /el tag v0\.4\.0-rc\.8 no apunta a un commit/],
    ["lleva una firma OpenPGP", ["v0.4.0-rc.9", "main"], /no lleva una firma válida de una llave de allowed_signers \(main\): solo vale una firma SSH/],
    ["lleva otra firma además de la SSH", ["v0.4.0-rc.10", "main"], /solo vale una firma SSH, y lleva otra o más de una/],
    ["lleva la firma SSH con fines de línea CRLF (el mismo veredicto en Windows y en Linux)", ["v0.4.0-rc.14", "main"], /su firma lleva fines de línea CRLF, y git los escribe con LF/],
    ["su package.json escribe la clave version con escapes", ["v0.4.0-rc.11", "main"], /no se puede leer sin ambigüedad la versión de package\.json en el commit del tag v0\.4\.0-rc\.11/],
    ["su package.json lleva dos veces la clave version", ["v0.4.0-rc.12", "main"], /no se puede leer sin ambigüedad la versión de package\.json/],
    ["su package.json pone la versión detrás de un objeto", ["v0.4.0-rc.13", "main"], /no se puede leer sin ambigüedad la versión de package\.json/],
    ["su package.json lleva un \\u en un texto, aunque no sea un escape", ["v0.4.0-rc.15", "main"], /y sin ningún \\u en todo el archivo/],
    ["la rama principal no tiene lista de llaves", ["v0.4.0", "sin-llaves"], /no hay archivo allowed_signers en sin-llaves/],
    ["la rama principal no existe", ["v0.4.0", "origin/main"], /no existe la rama principal origin\/main \(refs\/remotes\/origin\/main\)/],
    ["la rama principal que se da es un tag", ["v0.4.0", "refs/tags/v0.4.0"], /la rama principal tiene que ser una rama \(refs\/heads\/… o refs\/remotes\/…\), y refs\/tags\/v0\.4\.0 no lo es/],
    ["la rama principal que se da solo existe como tag", ["v0.4.0", "v0.4.0"], /no existe la rama principal v0\.4\.0 \(refs\/heads\/v0\.4\.0\)/],
  ])("si el tag %s, no vale", (_what, args, message) => {
    const outputs = join(tmpDir(), "salidas");
    writeFileSync(outputs, "");
    const { code, err, out } = verify(args, { GITHUB_OUTPUT: outputs });
    expect(err).toMatch(message);
    expect(code).toBe(1);
    expect(out).not.toContain("firma:");
    expect(readFileSync(outputs, "utf8")).toBe("");
  });

  it("un tag llamado como la rama principal no la sustituye: ni da por bueno lo de fuera ni deja sin valer lo legítimo", () => {
    // Para git, `main` es antes el tag que la rama. Este apunta a un commit de fuera, con la llave de otra persona en su lista.
    git(["tag", "main", repo.selfSigned]);
    try {
      const foreign = verify(["v0.4.0-rc.6", "main"]);
      expect(foreign.err).toMatch(/no lleva una firma válida de una llave de allowed_signers \(main\)/);
      expect(foreign.code).toBe(1);
      expect(verify(["v0.4.0", "main"]).code).toBe(0);
      // Y ahora, a un commit sin lista de llaves.
      git(["tag", "-f", "main", repo.withoutKeys]);
      const legit = verify(["v0.4.0", "main"]);
      expect(legit.err).toBe("");
      expect(legit.code).toBe(0);
      expect(legit.out).toContain(`commit:   ${repo.commit} (está en main)`);
    } finally {
      git(["tag", "-d", "main"]);
    }
  });

  it("la rama principal se puede dar por su nombre completo; con barra, es la de un remoto", () => {
    git(["update-ref", "refs/remotes/espejo/main", repo.tip]);
    try {
      const full = verify(["v0.4.0", "refs/heads/main"]);
      expect(full.code).toBe(0);
      expect(full.out).toContain(`commit:   ${repo.commit} (está en refs/heads/main)`);
      const remote = verify(["v0.4.0", "espejo/main"]);
      expect(remote.code).toBe(0);
      expect(remote.out).toContain(`commit:   ${repo.commit} (está en espejo/main)`);
    } finally {
      git(["update-ref", "-d", "refs/remotes/espejo/main"]);
    }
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
