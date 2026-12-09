/**
 * Ataques a la puerta por la que pasa una versión antes de publicarse:
 * scripts/verify-tag.sh, scripts/claims-report.mjs y scripts/release-assets.mjs.
 *
 * Salió de una revisión adversarial. Cada test afirma lo que tiene que pasar, y
 * todos quedan de regresión: los del bloque «Ataques que la revisión encontró
 * abiertos» y el de release-assets son ataques que en su día salían bien y ya no
 * (de ahí salieron los arreglos); los demás, intentos que nunca lo lograron. El
 * que lleva «límite» en el nombre afirma lo que hace git, no lo que querríamos:
 * es un límite que docs/build.md explica.
 *
 * Nada de aquí escribe en el repositorio: los repositorios git, las llaves y
 * los reportes viven en carpetas temporales. Usa git y ssh-keygen de verdad,
 * como test/release/verifyTag.test.ts, y en un caso GnuPG: si no está, ese caso
 * se salta, y en la pasada de una versión un test saltado para el Release
 * (scripts/release-assets.mjs). Lo más lento es el bloque de verify-tag.sh (cada
 * caso lanza git, ssh-keygen y bash varias veces) y la pasada de vitest aparte
 * que escribe un JUnit de verdad.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildReport, main as claimsMain, parseJunit } from "../../scripts/claims-report.mjs";
import { Checklist, packageVersion } from "../../scripts/deploy/common.js";
import { type E2eSettings, writeEvidence } from "../../scripts/deploy/redeem.js";
import { ASSETS, checkAssets } from "../../scripts/release-assets.mjs";
import { bash } from "../helpers/bash.js";
import { tmpDir } from "../helpers/tmp.js";

const slashes = (path: string): string => path.replace(/\\/g, "/");
const ROOT = slashes(fileURLToPath(new URL("../../", import.meta.url))).replace(/\/$/, "");
const SCRIPT = `${ROOT}/scripts/verify-tag.sh`;

const hasGpg = bash !== null && spawnSync(bash, ["-c", "command -v gpg > /dev/null && command -v gpgconf > /dev/null"], { stdio: "ignore" }).status === 0;

/** Carpetas temporales que duran lo que el archivo. */
const created: string[] = [];
const suiteDir = (name: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `raiz-puerta-${name}-`));
  created.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of created) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // En Windows un proceso que tarda en soltar un archivo no es motivo para que falle un test.
    }
  }
});

/* ── scripts/verify-tag.sh ─────────────────────────────────────────────────── */

interface Key {
  path: string;
  type: string;
  body: string;
}
interface Fixture {
  /** El repositorio de prueba: como el clon de quien recibe la versión. */
  dir: string;
  /** Llaves, cuerpos de tag escritos a mano y llaveros: fuera del repositorio de prueba. */
  work: string;
  env: NodeJS.ProcessEnv;
  maintainer: Key;
  attacker: Key;
  retired: Key;
  /** El commit de la rama principal que se publica. */
  released: string;
  /** Un commit de otra persona, fuera de la rama principal, con su propia lista de llaves. */
  foreign: string;
}
let f: Fixture;

const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];
const git = (args: string[], extraEnv: NodeJS.ProcessEnv = {}): string =>
  execFileSync("git", [...IDENTITY, ...args], { cwd: f.dir, env: { ...f.env, ...extraEnv }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

interface Verdict {
  code: number | null;
  out: string;
  err: string;
}
function verify(args: string[], extraEnv: NodeJS.ProcessEnv = {}, cwd: string = f.dir): Verdict {
  const result = spawnSync(bash as string, [SCRIPT, ...args], { cwd, env: { ...f.env, ...extraEnv }, encoding: "utf8" });
  return { code: result.status, out: result.stdout, err: result.stderr };
}
/**
 * Lo que hace quien recibe la versión, paso a paso como en docs/build.md: clona
 * el repositorio (aquí, el de prueba), trae la rama principal y el tag, y corre
 * la comprobación con la rama por defecto.
 */
function verifyAsReceiver(tag: string): Verdict {
  const clone = join(tmpDir(), "clon");
  const run = (args: string[]): void => void execFileSync("git", args, { cwd: clone, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  execFileSync("git", ["clone", "-q", slashes(f.dir), slashes(clone)], { env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  run(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main", `+refs/tags/${tag}:refs/tags/${tag}`]);
  return verify([tag], {}, clone);
}
/** Lo que dijo el guion, para el mensaje de un test que falla. */
const said = (verdict: Verdict): string => `\n--- lo que dijo verify-tag.sh (salió con ${String(verdict.code)}) ---\n${verdict.out}${verdict.err}`;

const write = (file: string, content: string): void => {
  mkdirSync(join(f.dir, file, ".."), { recursive: true });
  writeFileSync(join(f.dir, file), content);
};
const commitAll = (message: string): string => {
  git(["add", "-A"]);
  git(["commit", "-q", "-m", message]);
  return git(["rev-parse", "HEAD"]);
};
const signedTag = (name: string, signer: Key, at: string, extraEnv: NodeJS.ProcessEnv = {}): void => {
  git(["-c", "gpg.format=ssh", "-c", `user.signingkey=${signer.path}`, "tag", "-s", name, "-m", name, at], extraEnv);
};
const packageJson = (version: string): string => `{\n  "name": "x",\n  "version": "${version}",\n  "private": true\n}\n`;
const signerLine = (who: string, key: Key, options = 'namespaces="git"'): string => `${who} ${options} ${key.type} ${key.body}\n`;

/** El cuerpo de un objeto tag, sin firma: lo que git firma al hacer `git tag -s`. */
const tagBody = (name: string, target: string): string => `object ${target}\ntype commit\ntag ${name}\ntagger Test <test@example.invalid> 1780000000 +0000\n\n${name}\n`;
/** Deja en la carpeta de trabajo un archivo con ese contenido y devuelve su ruta. */
const workFile = (name: string, content: string): string => {
  const path = slashes(join(f.work, name));
  writeFileSync(path, content);
  return path;
};
/** Cuelga de refs/tags/<name> un objeto tag escrito a mano: el cuerpo, seguido de la firma que se le dé. */
const hangTag = (name: string, body: string, signature: string): void => {
  const object = git(["hash-object", "-t", "tag", "-w", workFile(`objeto-${name}.txt`, body + signature)]);
  git(["update-ref", `refs/tags/${name}`, object]);
};
/** La firma SSH de un archivo, con ssh-keygen y para el uso (namespace) que se diga. */
const sshSignature = (file: string, key: Key, namespace: string): string => {
  execFileSync("ssh-keygen", ["-Y", "sign", "-f", key.path, "-n", namespace, file], { stdio: "ignore" });
  return readFileSync(`${file}.sig`, "utf8");
};
/** Un archivo vacío donde el guion deja las salidas del paso (GITHUB_OUTPUT). */
const outputsFile = (): string => {
  const path = join(tmpDir(), "salidas");
  writeFileSync(path, "");
  return path;
};

/** Las carpetas personales con llavero de GnuPG que se usaron: sus agentes se paran al terminar. */
const gpgHomes: string[] = [];
const gpgHome = (name: string): string => {
  const home = join(f.work, name);
  mkdirSync(home, { recursive: true });
  gpgHomes.push(home);
  return home;
};
/** Corre una línea de bash como una «persona» con su propia carpeta personal, y en ella su llavero. */
const asPerson = (home: string, line: string, args: string[] = []): void => {
  execFileSync(bash as string, ["-c", `set -euo pipefail\nmkdir -p "$HOME/.gnupg" && chmod 700 "$HOME/.gnupg"\n${line}`, "puerta", ...args], {
    cwd: f.work,
    env: { ...f.env, HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 100_000,
  });
};

// Cada caso lanza git, ssh-keygen y bash varias veces: con la máquina cargada, los 10 s por defecto se quedan cortos.
describe.skipIf(bash === null)("scripts/verify-tag.sh: el tag de una versión", { timeout: 60_000 }, () => {
  afterAll(() => {
    for (const home of gpgHomes) spawnSync(bash as string, ["-c", "gpgconf --kill all"], { env: { ...process.env, HOME: home }, stdio: "ignore", timeout: 30_000 });
  });

  beforeAll(() => {
    const dir = suiteDir("repo");
    const work = suiteDir("trabajo");
    const emptyConfig = join(work, "gitconfig");
    writeFileSync(emptyConfig, "");
    // Ni la configuración de quien corre el test ni la del sistema: solo lo que se dice aquí.
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1", GITHUB_ACTIONS: "", GITHUB_OUTPUT: "" };
    const key = (name: string): Key => {
      const path = slashes(join(work, name));
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", path], { stdio: "ignore" });
      const [type = "", body = ""] = readFileSync(`${path}.pub`, "utf8").trim().split(" ");
      return { path, type, body };
    };
    f = { dir, work, env, maintainer: key("mantenedora"), attacker: key("otra-persona"), retired: key("llave-retirada"), released: "", foreign: "" };

    git(["init", "-q", "-b", "main"]);
    git(["config", "core.autocrlf", "false"]);
    write("package.json", packageJson("0.4.0"));
    // La lista de main: la mantenedora, y una llave que se dio de baja poniéndole fecha de caducidad.
    write("allowed_signers", signerLine("mantenedora", f.maintainer) + signerLine("llave-retirada", f.retired, 'namespaces="git",valid-before="20250101"'));
    f.released = commitAll("la versión que se va a publicar");
    // Como en un clon: la rama principal del remoto.
    git(["update-ref", "refs/remotes/origin/main", f.released]);
    signedTag("v0.4.0-rc.1", f.maintainer, f.released);

    // Otra persona, que puede empujar tags pero no escribir en main: un commit suyo, fuera de main,
    // con otra versión y con SU llave en la lista (bajo el nombre de la mantenedora), y su tag firmado.
    // No deja rama: al commit solo se llega por sus tags.
    git(["checkout", "-q", "-b", "ajena"]);
    write("package.json", packageJson("0.4.1"));
    write("allowed_signers", signerLine("mantenedora", f.attacker));
    f.foreign = commitAll("otra versión, con otra lista de llaves");
    signedTag("v0.4.1", f.attacker, f.foreign);
    git(["checkout", "-q", "main"]);
    git(["branch", "-q", "-D", "ajena"]);
  }, 120_000);

  it("control: el ensayo que firmó la mantenedora sobre la rama principal vale, aquí y en el clon de quien lo recibe", () => {
    for (const verdict of [verify(["v0.4.0-rc.1"]), verify(["v0.4.0-rc.1", "main"]), verifyAsReceiver("v0.4.0-rc.1")]) {
      expect(verdict.code, said(verdict)).toBe(0);
      expect(verdict.out).toMatch(/firma: {4}Good "git" signature for mantenedora with ED25519 key SHA256:/);
    }
  });

  /* ── Ataques que la revisión encontró abiertos: estos tests los mantienen cerrados ── */

  it("un tag llamado como la rama principal no hace valer, para quien recibe la versión, el tag de otra llave sobre un commit de fuera", () => {
    // Sin trampa, el tag de la otra persona no vale: ni su llave está en la lista de main ni su commit está en main.
    expect(spawnSync("git", ["merge-base", "--is-ancestor", f.foreign, "refs/heads/main"], { cwd: f.dir, env: f.env }).status).toBe(1);
    const before = verifyAsReceiver("v0.4.1");
    expect(before.code, said(before)).toBe(1);
    expect(before.err).toMatch(/no lleva una firma válida de una llave de allowed_signers \(origin\/main\)/);

    // La trampa: un tag más, ligero, que se llama `origin/main` y apunta a su commit. Un clon trae
    // todos los tags, y para git `origin/main` pasa a ser ese tag antes que la rama del remoto: de
    // ahí salen entonces la lista de llaves y el «está en main». La rama principal no se ha tocado.
    git(["tag", "origin/main", f.foreign]);
    try {
      expect(git(["rev-parse", "refs/heads/main"])).toBe(f.released);
      const after = verifyAsReceiver("v0.4.1");
      expect(after.code, `Con un tag llamado origin/main en el repositorio, la comprobación de docs/build.md da por bueno un tag que firmó otra llave, sobre un commit que no está en main.${said(after)}`).toBe(1);
    } finally {
      git(["tag", "-d", "origin/main"]);
    }
  });

  it("un tag llamado como la rama principal no deja sin valer el tag legítimo", () => {
    git(["tag", "origin/main", f.foreign]);
    try {
      const verdict = verifyAsReceiver("v0.4.0-rc.1");
      expect(verdict.code, `Con un tag llamado origin/main en el repositorio, el tag que firmó la mantenedora deja de valer.${said(verdict)}`).toBe(0);
    } finally {
      git(["tag", "-d", "origin/main"]);
    }
  });

  it("la firma de un ensayo no vale colgada del nombre de la versión final: el nombre del tag es parte de lo firmado", () => {
    // `git tag v0.4.0 v0.4.0-rc.1` no firma nada: cuelga de otro nombre el MISMO objeto, el que dice «tag v0.4.0-rc.1».
    git(["tag", "v0.4.0", "v0.4.0-rc.1"]);
    try {
      expect(git(["rev-parse", "refs/tags/v0.4.0"])).toBe(git(["rev-parse", "refs/tags/v0.4.0-rc.1"]));
      expect(git(["cat-file", "tag", "refs/tags/v0.4.0"])).toContain("\ntag v0.4.0-rc.1\n");
      const outputs = outputsFile();
      const verdict = verify(["v0.4.0", "main"], { GITHUB_OUTPUT: outputs });
      const left = readFileSync(outputs, "utf8");
      expect(verdict.code, `Nadie firmó un tag v0.4.0, y la comprobación lo da por firmado (y por versión final, no por ensayo).${said(verdict)}--- salidas del paso ---\n${left}`).toBe(1);
      expect(left).toBe("");
    } finally {
      git(["tag", "-d", "v0.4.0"]);
    }
  });

  it.skipIf(!hasGpg)(
    "una firma OpenPGP no vale, aunque quien comprueba tenga esa llave pública en su llavero: lo que cuenta es allowed_signers",
    (ctx) => {
      // Otra persona firma el tag con una llave OpenPGP, que no está (ni puede estar) en allowed_signers.
      // Quien recibe la versión tiene esa llave pública en su llavero, sin haberle dado ninguna confianza.
      const body = tagBody("v0.4.0-rc.2", f.released);
      const payload = workFile("cuerpo-openpgp.txt", body);
      const publicKey = slashes(join(f.work, "otra-persona.asc"));
      const receiver = gpgHome("casa-de-quien-recibe");
      try {
        asPerson(
          gpgHome("casa-de-quien-firma"),
          [
            'gpg --batch --quiet --pinentry-mode loopback --passphrase "" --quick-generate-key "Otra Persona <otra@example.invalid>" ed25519 sign never',
            'gpg --batch --quiet --pinentry-mode loopback --passphrase "" --armor --detach-sign --output "$1.asc" "$1"',
            'gpg --batch --quiet --armor --export --output "$2"',
          ].join("\n"),
          [payload, publicKey],
        );
        asPerson(receiver, 'gpg --batch --quiet --import "$1"', [publicKey]);
      } catch (error) {
        // Sin un GnuPG que funcione aquí no hay con qué montar el caso: se salta, no se da por roto.
        ctx.skip(`GnuPG no pudo preparar las llaves: ${error instanceof Error ? error.message : String(error)}`);
      }
      hangTag("v0.4.0-rc.2", body, readFileSync(`${payload}.asc`, "utf8"));
      try {
        // Con un llavero vacío (el del runner de GitHub) no vale: no hay con qué comprobar la firma.
        const empty = verify(["v0.4.0-rc.2", "main"], { HOME: gpgHome("casa-vacia") });
        expect(empty.code, said(empty)).toBe(1);

        const verdict = verify(["v0.4.0-rc.2", "main"], { HOME: receiver });
        expect(verdict.code, `El tag no lo firma ninguna llave de allowed_signers, y la comprobación lo da por bueno.${said(verdict)}`).toBe(1);
      } finally {
        git(["tag", "-d", "v0.4.0-rc.2"]);
      }
    },
    240_000,
  );

  it("la versión que se compara con el tag es la que lee JSON.parse, no la primera línea que se le parece", () => {
    // Hace falta escribir en main, así que no es un ataque: es un package.json que engaña al extractor.
    write("package.json", '{\n  "name": "x",\n  "config": {\n    "version": "0.4.0"\n  },\n  "version": "6.6.6",\n  "private": true\n}\n');
    const odd = commitAll("package.json con dos «version»");
    signedTag("v0.4.0-rc.3", f.maintainer, odd);
    try {
      expect((JSON.parse(git(["show", `${odd}:package.json`])) as { version: string }).version).toBe("6.6.6");
      const verdict = verify(["v0.4.0-rc.3", "main"]);
      expect(verdict.code, `El paquete es la versión 6.6.6 (la que leen npm, Node y el informe de afirmaciones), y el tag de la 0.4.0 pasa.${said(verdict)}`).toBe(1);
    } finally {
      git(["tag", "-d", "v0.4.0-rc.3"]);
      git(["reset", "-q", "--hard", f.released]);
    }
  });

  /* ── Intentos que nunca abrieron la puerta ── */

  it.each<[string, string]>([
    ["con un espacio al final", "v0.4.0-rc.1 "],
    ["con ^{} detrás", "v0.4.0-rc.1^{}"],
    ["con ~0 detrás", "v0.4.0-rc.1~0"],
    ["con un rango", "v0.4.0-rc.1..main"],
    ["con un número más", "v0.4.0-rc.1.2"],
    ["con su ruta entera", "refs/tags/v0.4.0-rc.1"],
    ["en mayúsculas", "V0.4.0-RC.1"],
    ["con un guion delante", "-v0.4.0-rc.1"],
    ["con dos líneas, y la segunda quiere colarse en las salidas del paso", "v0.4.0-rc.1\nprerelease=false"],
    ["con dos líneas, y solo la segunda tiene la forma", "otra-cosa\nv0.4.0-rc.1"],
  ])("un nombre de tag raro (%s) no pasa ni deja salidas", (_what, name) => {
    const outputs = outputsFile();
    const verdict = verify([name, "main"], { GITHUB_OUTPUT: outputs });
    expect(verdict.code, said(verdict)).toBe(1);
    expect(verdict.out).not.toContain("firma:");
    expect(readFileSync(outputs, "utf8")).toBe("");
  });

  it("una firma de la mantenedora hecha para otro uso (otro namespace) no vale como firma de un tag", () => {
    // La misma fabricación a mano, con el uso «git», sí vale: lo que se rechaza es el uso, no la fabricación.
    const good = tagBody("v0.4.0-rc.4", f.released);
    hangTag("v0.4.0-rc.4", good, sshSignature(workFile("cuerpo-uso-git.txt", good), f.maintainer, "git"));
    const other = tagBody("v0.4.0-rc.5", f.released);
    hangTag("v0.4.0-rc.5", other, sshSignature(workFile("cuerpo-otro-uso.txt", other), f.maintainer, "file"));
    try {
      const control = verify(["v0.4.0-rc.4", "main"]);
      expect(control.code, said(control)).toBe(0);
      const verdict = verify(["v0.4.0-rc.5", "main"]);
      expect(verdict.code, said(verdict)).toBe(1);
      expect(verdict.err).toMatch(/no lleva una firma válida de una llave de allowed_signers/);
    } finally {
      git(["tag", "-d", "v0.4.0-rc.4"]);
      git(["tag", "-d", "v0.4.0-rc.5"]);
    }
  });

  it("la firma de un tag de la mantenedora, pegada a otro tag, no vale", () => {
    const signed = git(["cat-file", "tag", "refs/tags/v0.4.0-rc.1"]);
    const signature = `${signed.slice(signed.indexOf("-----BEGIN SSH SIGNATURE-----"))}\n`;
    expect(signature).toMatch(/^-----BEGIN SSH SIGNATURE-----\n[\s\S]+-----END SSH SIGNATURE-----\n$/);
    // Otro nombre sobre el mismo commit, y el mismo nombre sobre otro commit (el de fuera de main).
    hangTag("v0.4.0-rc.6", tagBody("v0.4.0-rc.6", f.released), signature);
    hangTag("v0.4.1-rc.1", tagBody("v0.4.0-rc.1", f.foreign), signature);
    try {
      for (const name of ["v0.4.0-rc.6", "v0.4.1-rc.1"]) {
        const verdict = verify([name, "main"]);
        expect(verdict.code, said(verdict)).toBe(1);
        expect(verdict.err).toMatch(/no lleva una firma válida de una llave de allowed_signers/);
      }
    } finally {
      git(["tag", "-d", "v0.4.0-rc.6"]);
      git(["tag", "-d", "v0.4.1-rc.1"]);
    }
  });

  it("un tag anotado sin firma que envuelve al firmado no vale", () => {
    git(["tag", "-a", "v0.4.0-rc.7", "-m", "envoltorio sin firma", "refs/tags/v0.4.0-rc.1"]);
    try {
      expect(git(["rev-parse", "refs/tags/v0.4.0-rc.7^{commit}"])).toBe(f.released);
      const verdict = verify(["v0.4.0-rc.7", "main"]);
      expect(verdict.code, said(verdict)).toBe(1);
      expect(verdict.err).toMatch(/no lleva una firma válida de una llave de allowed_signers/);
    } finally {
      git(["tag", "-d", "v0.4.0-rc.7"]);
    }
  });

  it("límite heredado de git: `valid-before` no retira una llave, porque la fecha que se compara es la que el propio tag declara", () => {
    // Quien tenga la clave de la llave retirada firma hoy: no vale. Firma diciendo que es 2024: vale.
    // Por eso docs/build.md dice que una llave se retira borrando su línea de allowed_signers.
    signedTag("v0.4.0-rc.8", f.retired, f.released);
    signedTag("v0.4.0-rc.9", f.retired, f.released, { GIT_COMMITTER_DATE: "2024-06-01T12:00:00Z" });
    try {
      const today = verify(["v0.4.0-rc.8", "main"]);
      expect(today.code, said(today)).toBe(1);
      const backdated = verify(["v0.4.0-rc.9", "main"]);
      expect(backdated.code, said(backdated)).toBe(0);
      expect(backdated.out).toMatch(/Good "git" signature for llave-retirada/);
    } finally {
      git(["tag", "-d", "v0.4.0-rc.8"]);
      git(["tag", "-d", "v0.4.0-rc.9"]);
    }
  });
});

/* ── scripts/claims-report.mjs ─────────────────────────────────────────────── */

/**
 * Una pasada de vitest aparte, sobre este mismo repositorio y con la
 * configuración que se le dé (en una carpeta temporal). No hereda nada de esta
 * pasada. Devuelve lo que imprimió.
 */
function nestedVitest(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")));
  return new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [`${ROOT}/node_modules/vitest/vitest.mjs`, "run", "--root", ROOT, ...args], {
      cwd: ROOT,
      env: { ...env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", () => resolve(output));
  });
}

/**
 * Tests de usar y tirar con nombres y salidas hechos para confundir a quien lea
 * el JUnit: texto con forma de XML en los nombres y en lo que imprimen, saltos
 * de todas las maneras, fallos esperados, reintentos y ganchos que revientan.
 * La etiqueta de ejemplo se arma dentro, para que este archivo no la lleve escrita.
 */
const HOSTILE_TESTS = [
  'const T = "[" + ["TM", "ZZZ", "01"].join("-") + "]";',
  "const xmlish = '</testcase><testcase classname=\"x\" name=\"' + T + ' fantasma\"/><skipped/><failure message=\"no\"/>';",
  "describe(\"suite & <b>\\\"comillas\\\"</b> 'simples' > mayor\", () => {",
  '  it("c01 pasa e imprime XML " + T, () => { console.log(xmlish); console.error("<![CDATA[ " + xmlish + " ]]>"); expect(1).toBe(1); });',
  '  it("c02 falla e imprime XML " + T, () => { console.log("<!-- " + xmlish + " -->"); expect("<skipped/>").toBe("</testcase>"); });',
  '  it("c03 nombre con ]]> y <![CDATA[ y <!-- comentario --> " + xmlish, () => {});',
  '  it.skip("c04 saltado " + T, () => {});',
  '  it.todo("c05 por hacer " + T);',
  '  it("c06 se salta desde dentro " + T, (ctx) => { ctx.skip(); });',
  '  it.fails("c07 se espera que falle y falla " + T, () => { expect(1).toBe(2); });',
  '  it("c08 lanza algo que no es un Error " + T, () => { throw "<skipped/> texto suelto"; });',
  '  it("c09 nombre con salto\\nde línea y tabulador\\t" + T, () => {});',
  '  it("c10 agota el tiempo " + T, async () => { await new Promise((done) => setTimeout(done, 400)); }, 50);',
  '  it.each([["a>b"], ["c&d"], ["e\\"f"]])("c11 por casos %s " + T, () => {});',
  '  it("c12 falla la primera vez y pasa al reintentar " + T, { retry: 1 }, () => { globalThis.c12 = (globalThis.c12 ?? 0) + 1; expect(globalThis.c12).toBe(2); });',
  "});",
  'describe("c20 el beforeAll revienta " + T, () => {',
  '  beforeAll(() => { throw new Error("</testcase> en el gancho"); });',
  '  it("c21 no llega a correr", () => {});',
  '  it("c22 tampoco", () => {});',
  "});",
  'describe("c30 el afterAll revienta " + T, () => {',
  '  afterAll(() => { throw new Error("<failure/> al cerrar"); });',
  '  it("c31 pasa, pero su suite falla al cerrar", () => {});',
  "});",
  'describe.skip("c40 suite saltada " + T, () => { it("c41 dentro de la saltada", () => {}); });',
  "",
].join("\n");

describe("scripts/claims-report.mjs: el JUnit que escribe vitest de verdad", () => {
  it("de un reporte con nombres y salidas hechos para confundir lee lo mismo que vitest dice de cada test", async () => {
    const dir = slashes(suiteDir("hostil"));
    writeFileSync(`${dir}/hostil.test.js`, HOSTILE_TESTS);
    writeFileSync(`${dir}/vitest.config.mjs`, `export default { cacheDir: ${JSON.stringify(`${dir}/cache`)}, test: { globals: true, dir: ${JSON.stringify(dir)}, include: ["hostil.test.js"], environment: "node", testTimeout: 5000 } };\n`);
    const printed = await nestedVitest(["--config", `${dir}/vitest.config.mjs`, "--reporter=json", "--reporter=junit", `--outputFile.json=${dir}/vitest.json`, `--outputFile.junit=${dir}/junit.xml`]);
    expect(existsSync(`${dir}/junit.xml`), printed.slice(-2000)).toBe(true);

    // Lo que dice vitest de cada test, por su propio reporte en JSON.
    const told = JSON.parse(readFileSync(`${dir}/vitest.json`, "utf8")) as { testResults: { assertionResults: { ancestorTitles: string[]; title: string; status: string }[] }[] };
    const flat = (name: string): string => name.replace(/\s+/g, " ");
    const truth = told.testResults.flatMap((file) => file.assertionResults.map((test) => ({ name: flat([...test.ancestorTitles, test.title].join(" > ")), status: test.status === "passed" || test.status === "failed" ? test.status : "skipped" })));
    expect(truth.length).toBe(18);
    expect(new Set(truth.map((test) => test.status))).toEqual(new Set(["passed", "failed", "skipped"]));

    // Lo que lee de ese mismo reporte, en JUnit, el informe de afirmaciones.
    const junit = parseJunit(readFileSync(`${dir}/junit.xml`, "utf8"));
    expect(junit.declared?.tests).toBe(junit.cases.length);
    const read = junit.cases.map((one) => ({ name: flat(one.name), status: one.status }));
    for (const test of truth) expect(read.filter((one) => one.name === test.name), test.name).toEqual([test]);
    // Lo que el JUnit trae de más son los fallos de los ganchos, a nombre de su suite: ninguno pasa por un test que pasó.
    const extra = read.filter((one) => !truth.some((test) => test.name === one.name));
    expect(extra.map((one) => one.status)).toEqual(["failed", "failed"]);

    // Y el informe: la afirmación de ejemplo no sale en verde, y cuenta como vitest.
    const id = ["TM", "ZZZ", "01"].join("-");
    const report = buildReport([{ id, group: "g", claim: "c" }], junit);
    const tagged = (status: string): number => [...truth, ...extra].filter((test) => test.status === status && test.name.includes(`[${id}]`)).length;
    expect(report.ok).toBe(false);
    expect(new Set(report.problems.map((problem) => problem.kind))).toEqual(new Set(["tagged-test-failed", "tagged-test-skipped"]));
    expect(report.claims.map((row) => ({ passed: row.passed, failed: row.failed, skipped: row.skipped }))).toEqual([{ passed: tagged("passed"), failed: tagged("failed"), skipped: tagged("skipped") }]);
    expect(tagged("passed")).toBeGreaterThan(0);
  }, 240_000);
});

/* ── scripts/release-assets.mjs ────────────────────────────────────────────── */

describe("scripts/release-assets.mjs: los adjuntos del Release", () => {
  it("un JUnit con tests que fallan no se adjunta, aunque el informe de afirmaciones salga en verde", () => {
    // Las etiquetas de ejemplo se arman aquí para que este archivo no las lleve escritas:
    // test/claims/model.test.ts busca en los tests las etiquetas de afirmaciones de verdad.
    const claimTag = (n: number): string => `[${["TM", "AAA", `0${n}`].join("-")}]`;
    const version = packageVersion();
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const digest = `sha256:${"ab".repeat(32)}`;
    const image = `ghcr.io/alguien/raiz-relayer@${digest}`;
    const tx = "cd".repeat(32);
    const dir = tmpDir();

    // Los dos tests etiquetados pasan; uno sin etiqueta falla. El informe de afirmaciones sale en verde, y así está escrito.
    const junit = [
      '<?xml version="1.0" encoding="UTF-8" ?>',
      '<testsuites name="vitest tests" tests="3" failures="1" errors="0" time="1.5">',
      '    <testsuite name="test/x.test.ts" tests="3" failures="1" errors="0" skipped="0" time="1">',
      `        <testcase classname="test/x.test.ts" name="a &gt; ${claimTag(1)} uno" time="0.1"></testcase>`,
      `        <testcase classname="test/x.test.ts" name="a &gt; ${claimTag(2)} dos" time="0.1"></testcase>`,
      '        <testcase classname="test/x.test.ts" name="a &gt; sin etiqueta" time="0.1"><failure message="esperaba 1 y llegó 2" type="AssertionError"></failure></testcase>',
      "    </testsuite>",
      "</testsuites>",
      "",
    ].join("\n");
    writeFileSync(join(dir, "junit.xml"), junit);
    const claims = { schema: 1, document: "docs/threat-model.md", claims: [1, 2].map((n) => ({ id: `TM-AAA-0${n}`, group: "uno", claim: `La número ${n}` })) };
    writeFileSync(join(dir, "claims.json"), JSON.stringify(claims));
    const env = { GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "alguien/raiz-relayer", GITHUB_RUN_ID: "77", GITHUB_SHA: commit, GITHUB_REF_NAME: `v${version}` };
    expect(claimsMain(["--claims", join(dir, "claims.json"), "--junit", join(dir, "junit.xml"), "--out", join(dir, "claims-report.json")], env, () => {})).toBe(0);
    const report = JSON.parse(readFileSync(join(dir, "claims-report.json"), "utf8")) as { ok: boolean; totals: { failed: number } };
    expect(report.ok).toBe(true);
    expect(report.totals.failed).toBe(1);

    const checks = new Checklist(() => {});
    checks.expect("canje: 200 con su transacción", true, `txHash ${tx}`);
    const settings = { out: join(dir, "e1-redeem.json"), commit, ref: `v${version}`, runUrl: "https://github.com/alguien/raiz-relayer/actions/runs/77" } as E2eSettings;
    writeEvidence(settings, checks, { version, image, txHash: tx, expert: `https://stellar.expert/explorer/testnet/tx/${tx}`, digest, digestFromRegistry: true });
    writeFileSync(join(dir, "image-digest.txt"), `${image}\n`);
    writeFileSync(join(dir, "sbom.spdx.json"), JSON.stringify({ spdxVersion: "SPDX-2.3", packages: [{ name: "node", versionInfo: "24" }] }));
    writeFileSync(join(dir, "compose.yaml"), "services:\n  relayer:\n    image: x\n");

    const files: Record<string, Buffer | undefined> = {};
    for (const name of ASSETS) files[name] = readFileSync(join(dir, name));
    // No depende solo de que `npm run test:ci` detenga su job, en otro job del workflow: los adjuntos tampoco valen.
    const expected = { tag: `v${version}`, commit, image, githubRepository: "alguien/raiz-relayer", claimsFile: readFileSync(join(dir, "claims.json")) };
    expect(checkAssets(files, expected), "Un test falla, y los adjuntos se dan por buenos: el Release en borrador se crearía").toEqual(["En el JUnit hay un test que falla: a > sin etiqueta"]);
  });
});
