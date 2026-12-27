/**
 * Lo que el despliegue de referencia promete en sus archivos: Dockerfile,
 * compose.yaml y los workflows.
 *
 * No sustituye al workflow `compose-boot`, que mira el contenedor que corre.
 * Esto falla antes, en `npm test` y sin Docker, si alguien quita una
 * restricción de un archivo o añade una acción sin fijar.
 *
 * Los pasos de los workflows que deciden si una versión sigue adelante (el
 * commit del tag, el borrador del Release, la imagen que se lanza con el
 * firmante real) además se corren con bash, con `gh` y `docker` cambiados por
 * funciones que apuntan lo que se les pide.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { BOOT_BACKUP_FILE } from "../../scripts/deploy/boot.js";
import { ASSETS, CHECKSUMS } from "../../scripts/release-assets.mjs";
import { loadConfig } from "../../src/config.js";
import { bash } from "../helpers/bash.js";
import { tmpDir } from "../helpers/tmp.js";

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
/** Las líneas que hacen algo: sin comentarios ni líneas vacías. */
const code = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.replace(/\s+#.*$/, "").trimEnd())
    .filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));

const WORKFLOW_DIR = new URL("../../.github/workflows/", import.meta.url);
const workflows = readdirSync(WORKFLOW_DIR)
  .filter((name) => name.endsWith(".yml"))
  .sort()
  .map((name) => ({ name, text: read(`.github/workflows/${name}`) }));

/** Los jobs de un workflow, cada uno con sus líneas (las que hacen algo). */
function jobsOf(text: string): Record<string, string[]> {
  const lines = code(text);
  const jobs: Record<string, string[]> = {};
  let current: string[] | undefined;
  for (const line of lines.slice(lines.indexOf("jobs:") + 1)) {
    const header = /^ {2}([a-z0-9_-]+):$/.exec(line);
    if (header?.[1] !== undefined) {
      current = [];
      jobs[header[1]] = current;
    } else current?.push(line);
  }
  return jobs;
}
/** La clave `permissions`, en cualquier sangría, y lo que lleve detrás en la misma línea. */
const PERMISSIONS = /^(\s*)["']?permissions["']?\s*:(.*)$/;
/**
 * Los permisos que pide un job, uno por línea; vacío si se queda con los del
 * workflow. Si no van en bloque (`write-all`, un mapa en la misma línea…), lo que
 * lleven en la línea.
 */
function permissionsOf(job: string[]): string[] {
  const at = job.findIndex((line) => PERMISSIONS.exec(line)?.[1] === "    ");
  if (at === -1) return [];
  const inline = (PERMISSIONS.exec(job[at] as string)?.[2] ?? "").trim();
  if (inline !== "") return [inline];
  const end = job.findIndex((line, i) => i > at && !/^ {6}\S/.test(line));
  return job.slice(at + 1, end === -1 ? undefined : end).map((line) => line.trim());
}
const perJob = <T>(jobs: Record<string, string[]>, of: (job: string[]) => T): Record<string, T> => Object.fromEntries(Object.entries(jobs).map(([name, job]) => [name, of(job)]));
/** Una clave de YAML en una línea, con o sin guion de lista delante y con o sin comillas. */
const key = (name: string): RegExp => new RegExp(`^\\s*(- )?["']?${name}["']?\\s*:`);

/** Un paso de un job, tal cual está escrito (con sus comentarios). */
interface Step {
  /** Su `name:`; si no tiene, la acción de su `uses:` (sin versión), y si tampoco, su `run:`. */
  name: string;
  /** La acción de su `uses:`, sin versión. */
  uses: string | null;
  lines: string[];
}
/** Los pasos de un job, en su orden. */
function stepsOf(text: string, job: string): Step[] {
  const lines = text.split("\n");
  const start = lines.indexOf(`  ${job}:`, lines.indexOf("jobs:"));
  if (start === -1) throw new Error(`No está el job ${job}`);
  const end = lines.findIndex((line, i) => i > start && /^ {0,2}[^\s#]/.test(line));
  const steps: Step[] = [];
  for (const line of lines.slice(start + 1, end === -1 ? undefined : end)) {
    if (line.startsWith("      - ")) steps.push({ name: "", uses: null, lines: [] });
    steps.at(-1)?.lines.push(line);
  }
  const value = (step: Step, name: string): string | null => {
    const pattern = new RegExp(`^ {6}(?:- | {2})${name}:\\s*(.*)$`);
    const found = step.lines.map((line) => pattern.exec(line)?.[1]).find((match) => match !== undefined);
    return found === undefined ? null : found.replace(/\s+#.*$/, "").trim();
  };
  for (const step of steps) {
    step.uses = value(step, "uses")?.replace(/@.*$/, "") ?? null;
    step.name = value(step, "name") ?? step.uses ?? value(step, "run") ?? "";
  }
  return steps;
}
/** Cómo se lista un paso: su nombre y, si es otra cosa, la acción que usa. */
const label = (step: Step): string => (step.uses !== null && step.uses !== step.name ? `${step.name} (${step.uses})` : step.name);
/** El paso de ese nombre; tiene que haber uno y solo uno. */
function stepNamed(text: string, job: string, name: string): Step {
  const found = stepsOf(text, job).filter((step) => step.name === name);
  if (found.length !== 1) throw new Error(`En el job ${job} hay ${found.length} pasos «${name}»`);
  return found[0] as Step;
}
/** El guion de un paso: lo que lleva en `run:`, sin la sangría del YAML. */
function scriptOf(step: Step): string {
  const at = step.lines.findIndex((line) => /^ {6}(?:- | {2})run:/.test(line));
  if (at === -1) throw new Error(`El paso «${step.name}» no tiene run`);
  const first = (step.lines[at] as string).replace(/^ {6}(?:- | {2})run:\s*/, "");
  if (first !== "|") return `${first}\n`;
  const body: string[] = [];
  for (const line of step.lines.slice(at + 1)) {
    if (line.trim() !== "" && !line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  return `${body.join("\n").trimEnd()}\n`;
}

const slashes = (path: string): string => path.replace(/\\/g, "/");
/** Una carpeta para correr un paso: hace de RUNNER_TEMP, y en ella van los archivos de Actions y las llamadas apuntadas. */
function stepPlace(): string {
  const dir = slashes(tmpDir());
  mkdirSync(`${dir}/runner/release`, { recursive: true });
  for (const file of ["env", "output", "summary", "llamadas"]) writeFileSync(`${dir}/${file}`, "");
  return dir;
}
/**
 * Corre el guion de un paso como GitHub Actions (bash -eo pipefail), con `gh` y
 * `docker` cambiados por funciones que apuntan cada llamada, un argumento entre
 * «» detrás de otro. La lista de Releases que da `gh api --paginate` es la del
 * archivo $RELEASES. Nada de GitHub Actions de esta pasada llega al guion: sus
 * archivos (GITHUB_ENV…) son los de la carpeta, y lo que Actions pone siempre
 * (GITHUB_ACTIONS, CI, GITHUB_RUN_ID…) va con valores fijos, para que una
 * guarda que solo mire si corre en Actions se comporte aquí como allí.
 */
function runStep(dir: string, script: string, env: Record<string, string>): { code: number | null; out: string; calls: string[] } {
  const stubs = [
    `gh() { { printf 'gh'; printf ' «%s»' "$@"; printf '\\n'; } >> "$CALLS"; if [ "$1 $2" = "api --paginate" ]; then cat "$RELEASES"; fi; }`,
    `docker() { { printf 'docker'; printf ' «%s»' "$@"; printf '\\n'; } >> "$CALLS"; }`,
  ].join("\n");
  const outside = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GITHUB_") && !name.startsWith("RUNNER_")));
  const actions = { GITHUB_ACTIONS: "true", CI: "true", GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1" };
  const result = spawnSync(bash as string, ["--noprofile", "--norc", "-eo", "pipefail", "-c", `${stubs}\n${script}`], {
    env: { ...outside, ...actions, GITHUB_ENV: `${dir}/env`, GITHUB_OUTPUT: `${dir}/output`, GITHUB_STEP_SUMMARY: `${dir}/summary`, RUNNER_TEMP: `${dir}/runner`, CALLS: `${dir}/llamadas`, ...env },
    encoding: "utf8",
  });
  return { code: result.status, out: `${result.stdout}${result.stderr}`, calls: readFileSync(`${dir}/llamadas`, "utf8").split("\n").filter((line) => line !== "") };
}

describe("Dockerfile", () => {
  const dockerfile = read("Dockerfile");
  const lines = code(dockerfile);

  it("las dos etapas parten de la misma imagen de Node, fijada por digest, y es la versión de .nvmrc", () => {
    const from = lines.filter((line) => line.startsWith("FROM "));
    expect(from).toHaveLength(2);
    const images = from.map((line) => /^FROM (node:(\d+\.\d+\.\d+)-alpine[\d.]*@sha256:[0-9a-f]{64}) AS (build|runtime)$/.exec(line));
    expect(images.every((match) => match !== null)).toBe(true);
    expect(images[0]?.[1]).toBe(images[1]?.[1]);
    expect(images[0]?.[2]).toBe(read(".nvmrc").trim());
  });

  it("no pide a BuildKit un frontend por tag (`# syntax=`): se construye con el que trae BuildKit", () => {
    expect(dockerfile.split("\n").filter((line) => /^#\s*syntax\s*=/i.test(line))).toEqual([]);
  });

  it("ningún paquete ejecuta código al instalarse, y la etapa final no lleva dependencias de desarrollo", () => {
    const installs = lines.filter((line) => line.includes("npm ci") || line.includes("npm install"));
    expect(installs).toEqual(["RUN npm ci --ignore-scripts", "RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force"]);
  });

  it("corre como `node`, y después de cambiar de usuario ya no se ejecuta nada como root", () => {
    const user = lines.indexOf("USER node");
    expect(user).toBeGreaterThan(-1);
    expect(lines.filter((line) => line.startsWith("USER "))).toEqual(["USER node"]);
    expect(lines.slice(user + 1).some((line) => line.startsWith("RUN "))).toBe(false);
  });

  it("el código queda con dueño root: lo único que se le entrega a `node` es /data", () => {
    const chown = lines.filter((line) => line.includes("chown"));
    expect(chown).toEqual(["RUN mkdir -p /data && chown node:node /data"]);
    expect(lines).toContain('VOLUME ["/data"]');
  });

  it("lleva las etiquetas OCI de fuente, revisión, versión y licencia; la licencia es la de package.json", () => {
    const pkg = JSON.parse(read("package.json")) as { license: string };
    expect(dockerfile).toContain('org.opencontainers.image.source="${SOURCE}"');
    expect(dockerfile).toContain('org.opencontainers.image.revision="${REVISION}"');
    expect(dockerfile).toContain('org.opencontainers.image.version="${VERSION}"');
    expect(dockerfile).toContain(`org.opencontainers.image.licenses="${pkg.license}"`);
    // La licencia viaja con la imagen.
    expect(lines).toContain("COPY LICENSE NOTICE ./");
  });

  it("no mete en la imagen ni secretos ni la base local: .dockerignore los deja fuera del contexto", () => {
    const ignored = read(".dockerignore").split("\n");
    for (const entry of [".env", ".env.*", ".git", "data", "*.db"]) expect(ignored).toContain(entry);
    expect(dockerfile).not.toMatch(/RELAYER_ADMIN_SECRET\s*=/);
    expect(dockerfile).not.toMatch(/RELAYER_SIGNER_SECRET\s*=/);
  });

  it("el HEALTHCHECK sondea /v1/live, no /v1/health", () => {
    const healthcheck = lines.slice(lines.findIndex((line) => line.startsWith("HEALTHCHECK"))).slice(0, 2).join(" ");
    expect(healthcheck).toContain("http://127.0.0.1:8080/v1/live");
    expect(healthcheck).not.toContain("/v1/health");
  });
});

describe("compose.yaml", () => {
  const compose = read("compose.yaml");
  const lines = code(compose);
  /** Las líneas de un bloque de primer o segundo nivel, hasta el siguiente de su misma sangría. */
  const block = (header: string): string[] => {
    const start = lines.indexOf(header);
    expect(start, `no está el bloque ${header}`).toBeGreaterThan(-1);
    const indent = header.length - header.trimStart().length;
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((line) => line.length - line.trimStart().length <= indent);
    return end === -1 ? rest : rest.slice(0, end);
  };
  const shared = block("x-relayer: &relayer");
  const migrate = block("  migrate:");
  const relayer = block("  relayer:");

  it("los dos servicios heredan las mismas restricciones", () => {
    expect(migrate).toContain("    <<: *relayer");
    expect(relayer).toContain("    <<: *relayer");
  });

  it("raíz de solo lectura con /tmp en memoria, sin capacidades y sin poder ganar privilegios", () => {
    expect(shared).toContain("  read_only: true");
    expect(block("  tmpfs:")).toEqual(["    - /tmp"]);
    expect(block("  cap_drop:")).toEqual(["    - ALL"]);
    expect(block("  security_opt:")).toEqual(["    - no-new-privileges:true"]);
    for (const forbidden of ["privileged", "cap_add", "network_mode", "pid:", "user: root", "devices:"]) {
      expect(lines.some((line) => line.trimStart().startsWith(forbidden)), forbidden).toBe(false);
    }
  });

  it("la base va en un volumen con nombre, no en una carpeta montada", () => {
    expect(block("  volumes:")).toEqual(["    - relayer-data:/data"]);
    expect(block("volumes:")).toEqual(["  relayer-data:", "    name: raiz-relayer-data"]);
    // Ningún otro montaje en todo el archivo.
    expect(lines.filter((line) => /^\s+- .*:\/.*/.test(line) && !line.includes("127.0.0.1"))).toEqual(["    - relayer-data:/data"]);
  });

  it("el puerto se publica solo en 127.0.0.1", () => {
    expect(block("    ports:")).toEqual(['      - "127.0.0.1:8080:8080"']);
    expect(migrate.some((line) => line.includes("ports:"))).toBe(false);
  });

  it("`relayer` arranca solo si `migrate` terminó bien, y `migrate` es de una sola pasada", () => {
    expect(block("    depends_on:")).toEqual(["      migrate:", "        condition: service_completed_successfully"]);
    expect(migrate).toContain('    command: ["node", "dist/cli.js", "migrate"]');
    expect(migrate).toContain('    restart: "no"');
  });

  it("`migrate` no recibe el .env: para migrar no hace falta ninguna clave", () => {
    expect(migrate.some((line) => line.includes("env_file"))).toBe(false);
    expect(relayer).toContain("    env_file:");
    expect(relayer).toContain("      - .env");
  });

  it("la ruta de la base, el puerto y la interfaz no dependen del .env", () => {
    for (const service of [migrate, relayer]) expect(service).toContain("      DATABASE_PATH: /data/relayer.db");
    expect(relayer).toContain('      PORT: "8080"');
    expect(relayer).toContain("      HOST: 0.0.0.0");
  });

  it("la imagen hay que decirla: no hay una por defecto ni se construye aquí", () => {
    expect(shared.filter((line) => line.includes("image:"))).toHaveLength(1);
    expect(shared.find((line) => line.includes("image:"))).toMatch(/^ {2}image: "\$\{RELAYER_IMAGE:\?[^}]+\}"$/);
    expect(lines.some((line) => line.trimStart().startsWith("build:"))).toBe(false);
  });

  it("al parar deja tiempo para vaciar la cola: más que el tope de drenado del relayer (100 s)", () => {
    const grace = relayer.find((line) => line.includes("stop_grace_period:"));
    expect(grace).toBe("    stop_grace_period: 120s");
    expect(read("src/index.ts")).toMatch(/DRAIN_MAX_MS = 100_000/);
  });

  it("el archivo de CI solo añade el archivo de despliegue, montado de solo lectura", () => {
    const override = code(read(".github/compose.boot.yaml"));
    expect(override).toEqual([
      "services:",
      "  relayer:",
      "    environment:",
      "      DEPLOYMENTS_FILE: /app/config/deployments.ci.json",
      "    volumes:",
      '      - "${BOOT_DIR:?Falta BOOT_DIR}/deployments.ci.json:/app/config/deployments.ci.json:ro"',
    ]);
  });
});

describe("la red del despliegue de referencia", () => {
  it("el RPC y Horizon por defecto son https, y el cliente no acepta http (no se añade allowHttp)", () => {
    const config = read("src/config.ts");
    expect(config).toContain('"https://soroban-testnet.stellar.org"');
    expect(config).toContain('"https://horizon-testnet.stellar.org"');
    expect(read("src/stellar/client.ts")).not.toContain("allowHttp");
    expect(code(read("compose.yaml")).some((line) => /RPC_URL|HORIZON_URL/.test(line))).toBe(false);
  });

  it("con un RPC o un Horizon por http, la configuración no vale y dice cuál es", () => {
    for (const name of ["RPC_URL", "HORIZON_URL"]) {
      const env = { NETWORK: "testnet", RELAYER_SIGNER_SECRET: Keypair.random().secret(), [name]: "http://localhost:8000" };
      expect(() => loadConfig(env), name).toThrow(`${name}: debe ser una dirección https`);
    }
  });
});

describe("workflows", () => {
  it("están los seis", () => {
    expect(workflows.map((w) => w.name)).toEqual(["ci.yml", "compose-boot.yml", "release.yml", "sonda.yml", "testnet-e2e.yml", "ttl-demo.yml"]);
  });

  it("toda acción de terceros va fijada por el SHA de su commit, con la versión al lado", () => {
    for (const { name, text } of workflows) {
      const uses = text.split("\n").filter((line) => /^\s*(- )?uses:/.test(line));
      expect(uses.length, name).toBeGreaterThan(0);
      for (const line of uses) {
        const target = line.replace(/^\s*(- )?uses:\s*/, "");
        if (target.startsWith("./")) continue; // un workflow de este mismo repositorio
        expect(target, `${name}: ${line.trim()}`).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
      }
    }
  });

  it("todos parten de `contents: read`, y ninguno usa pull_request_target", () => {
    for (const { name, text } of workflows) {
      expect(text, name).toMatch(/\npermissions:\n {2}contents: read\n\n/);
      expect(code(text).some((line) => line.includes("pull_request_target")), name).toBe(false);
    }
  });

  it("los permisos van siempre en bloque, uno por línea: ni `write-all`, ni `read-all`, ni un mapa en la misma línea", () => {
    for (const { name, text } of workflows) {
      expect(
        code(text).filter((line) => (PERMISSIONS.exec(line)?.[2] ?? "").trim() !== ""),
        name,
      ).toEqual([]);
    }
  });

  it("solo `release` pide permisos de escritura: el job de la imagen, los tres de publicarla; el del borrador, el de crearlo", () => {
    const writes = workflows.flatMap(({ name, text }) =>
      code(text)
        .filter((line) => /:\s*write$/.test(line))
        .map((line) => `${name}: ${line.trim()}`),
    );
    expect(writes).toEqual(["release.yml: packages: write", "release.yml: id-token: write", "release.yml: attestations: write", "release.yml: contents: write"]);
    // Y lo que pide cada job de cada workflow: nada que no esté aquí.
    expect(Object.fromEntries(workflows.map(({ name, text }) => [name, perJob(jobsOf(text), permissionsOf)]))).toEqual({
      "ci.yml": { test: [], docker: [] },
      "compose-boot.yml": { boot: [] },
      "release.yml": {
        tag: [],
        test: [],
        image: ["contents: read", "packages: write", "id-token: write", "attestations: write"],
        e2e: ["contents: read", "packages: read"],
        draft: ["contents: write"],
      },
      "sonda.yml": { testnet: [] },
      "testnet-e2e.yml": { redeem: ["contents: read", "packages: read"] },
      "ttl-demo.yml": { ttl: [] },
    });
  });

  it("ningún job ni paso sigue adelante cuando falla: no hay `continue-on-error`", () => {
    for (const { name, text } of workflows) expect(code(text).filter((line) => key("continue-on-error").test(line)), name).toEqual([]);
  });

  it("ningún paso cambia el shell: uno propio (`shell: bash -c '… || true'`) se traga el código de salida igual que `continue-on-error`", () => {
    for (const { name, text } of workflows) expect(code(text).filter((line) => key("shell").test(line)), name).toEqual([]);
  });

  it("los jobs que corren los tests hacen eso y nada más: ni un paso ni una clave de más, tampoco en la cabecera del workflow", () => {
    // Las acciones, sin su commit: que vayan fijadas lo comprueba otro test, y así Dependabot no rompe este.
    const pinned = (job: string[] | undefined): string[] => (job ?? []).map((line) => line.replace(/@[0-9a-f]{40}$/, ""));
    const steps = (upload: string[]): string[] => [
      "    steps:",
      "      - uses: actions/checkout",
      "        with:",
      "          persist-credentials: false",
      "      - uses: actions/setup-node",
      "        with:",
      "          node-version-file: .nvmrc",
      "          cache: npm",
      "      - run: npm ci",
      "      - run: npm audit --omit=dev --audit-level=high",
      "      - run: npm run typecheck",
      "      - run: npm run test:ci",
      "      - name: Informe de afirmaciones",
      "        run: npm run claims",
      ...upload,
    ];
    expect(pinned(jobsOf(read(".github/workflows/release.yml")).test)).toEqual([
      "    name: tests e informe de afirmaciones del commit etiquetado",
      "    needs: tag",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 20",
      ...steps([
        "      - name: Guardar el JUnit y el informe de afirmaciones",
        "        uses: actions/upload-artifact",
        "        with:",
        "          name: informe",
        "          path: |",
        "            reports/junit.xml",
        "            reports/claims-report.json",
        "          if-no-files-found: error",
        "          retention-days: 90",
        "          overwrite: true",
      ]),
    ]);
    expect(pinned(jobsOf(read(".github/workflows/ci.yml")).test)).toEqual([
      "    name: typecheck + test",
      "    runs-on: ubuntu-latest",
      ...steps([
        "      - name: Guardar el reporte de tests, el informe de afirmaciones y la cobertura",
        "        if: always()",
        "        uses: actions/upload-artifact",
        "        with:",
        "          name: reportes-de-tests",
        "          path: |",
        "            reports/junit.xml",
        "            reports/claims-report.json",
        "            coverage/coverage-summary.json",
        "          if-no-files-found: warn",
        "          retention-days: 90",
        "          overwrite: true",
      ]),
    ]);
    // Un `env:` o un `defaults:` del workflow entero cambiaría cómo corren esos pasos sin tocarlos.
    for (const name of ["ci.yml", "release.yml"]) expect(code(read(`.github/workflows/${name}`)).filter((line) => /^["']?(env|defaults)["']?\s*:/.test(line)), name).toEqual([]);
  });

  it("en `release` no hay nada condicional: ningún job ni paso lleva `if:`; en `ci`, los pasos de los tests tampoco", () => {
    expect(code(read(".github/workflows/release.yml")).filter((line) => key("if").test(line))).toEqual([]);
    const ci = read(".github/workflows/ci.yml");
    // El único `if:` de `ci` es el del paso que guarda los reportes aunque algo falle.
    expect(code(ci).filter((line) => key("if").test(line))).toEqual(["        if: always()"]);
    expect(stepsOf(ci, "test").filter((step) => step.lines.some((line) => key("if").test(line))).map((step) => step.name)).toEqual([
      "Guardar el reporte de tests, el informe de afirmaciones y la cobertura",
    ]);
  });

  it("ningún checkout deja el token en la configuración de git", () => {
    for (const { name, text } of workflows) {
      const lines = code(text);
      const checkouts = lines.flatMap((line, i) => (line.includes("uses: actions/checkout@") ? [i] : []));
      expect(checkouts.length, name).toBeGreaterThan(0);
      for (const at of checkouts) {
        const next = lines.findIndex((line, i) => i > at && /^ {6}- /.test(line));
        expect(lines.slice(at, next === -1 ? undefined : next), `${name}, línea ${at}`).toContain("          persist-credentials: false");
      }
    }
  });

  it("el único secreto del repositorio es RELAYER_ADMIN_SECRET, y solo lo ve el canje real, en su entorno protegido", () => {
    const secretsOf = (text: string): string[] => [...new Set([...text.matchAll(/secrets\.([A-Z_]+)/g)].map((match) => match[1] as string))].sort();
    const byWorkflow = Object.fromEntries(workflows.map(({ name, text }) => [name, secretsOf(code(text).join("\n"))]));
    expect(byWorkflow).toEqual({
      "ci.yml": [],
      "compose-boot.yml": [],
      "release.yml": ["GITHUB_TOKEN", "RELAYER_ADMIN_SECRET"],
      "sonda.yml": [],
      "testnet-e2e.yml": ["GITHUB_TOKEN", "RELAYER_ADMIN_SECRET"],
      "ttl-demo.yml": [],
    });
    const e2e = read(".github/workflows/testnet-e2e.yml");
    expect(e2e).toContain("    environment: testnet\n");
    // De una en una, también cuando lo llama `release`: la concurrencia va en el job.
    expect(e2e).toContain("    concurrency:\n      group: testnet-e2e\n      cancel-in-progress: false\n");
    expect(e2e).not.toMatch(/^concurrency:/m);
    // `release` no lo usa: se lo pasa, por su nombre, al workflow del canje.
    const release = code(read(".github/workflows/release.yml"));
    const passed = release.findIndex((line) => line.includes("secrets.RELAYER_ADMIN_SECRET"));
    expect(release[passed - 1]).toBe("    secrets:");
    expect(release).toContain("    uses: ./.github/workflows/testnet-e2e.yml");
    // El token de la pasada, fuera de entrar en GHCR, solo lo recibe el paso que crea el borrador.
    const tokens = workflows.flatMap(({ name, text }) => code(text).flatMap((line) => (line.includes("github.token") ? [`${name}: ${line.trim()}`] : [])));
    expect(tokens).toEqual(["release.yml: GH_TOKEN: ${{ github.token }}"]);
    const draft = jobsOf(read(".github/workflows/release.yml")).draft as string[];
    const create = draft.indexOf("      - name: Crear el Release en borrador");
    expect(create).toBeGreaterThan(-1);
    expect(draft.indexOf("          GH_TOKEN: ${{ github.token }}")).toBeGreaterThan(create);
  });

  it("la imagen se publica solo al etiquetar, con procedencia, SBOM y atestación, y el tag tiene que ser el de package.json", () => {
    const release = read(".github/workflows/release.yml");
    expect(release).toMatch(/\non:\n {2}push:\n {4}tags: \["v\*"\]\n\npermissions:/);
    expect(release).toContain("          provenance: mode=max\n");
    expect(release).toContain("          sbom: true\n");
    expect(release).toContain("          push-to-registry: true\n");
    // El tag lo comprueba scripts/verify-tag.sh (test/release/verifyTag.test.ts), contra la rama principal.
    const jobs = jobsOf(release);
    expect(jobs.tag).toContain('        run: bash scripts/verify-tag.sh "$GITHUB_REF_NAME" "origin/${MAIN}"');
    expect(read("scripts/verify-tag.sh")).toContain('if [ -z "$version" ] || [ "${number%%-rc.*}" != "$version" ]; then');
    // Nada se publica sin el tag comprobado y los tests en verde; el canje usa la imagen publicada.
    const needs = perJob(jobs, (job) => job.find((line) => line.startsWith("    needs: "))?.slice("    needs: ".length) ?? "");
    expect(needs).toEqual({ tag: "", test: "tag", image: "[tag, test]", e2e: "image", draft: "[tag, test, image, e2e]" });
    expect(jobs.image).toContain("          tags: ${{ steps.name.outputs.name }}:${{ needs.tag.outputs.tag }}");
    // El paso que construye y publica, entero: ni un build-arg de más (BUILDKIT_SYNTAX elige el frontend de
    // BuildKit, como `# syntax=`) ni una caché de fuera.
    expect(code(stepNamed(release, "image", "Construir y publicar").lines.join("\n")).map((line) => line.replace(/@[0-9a-f]{40}$/, ""))).toEqual([
      "      - name: Construir y publicar",
      "        id: build",
      "        uses: docker/build-push-action",
      "        with:",
      "          context: .",
      "          push: true",
      "          tags: ${{ steps.name.outputs.name }}:${{ needs.tag.outputs.tag }}",
      "          build-args: |",
      "            SOURCE=${{ github.server_url }}/${{ github.repository }}",
      "            REVISION=${{ needs.tag.outputs.commit }}",
      "            VERSION=${{ needs.tag.outputs.tag }}",
      "          provenance: mode=max",
      "          sbom: true",
    ]);
    expect(jobs.e2e).toContain("      image: ${{ needs.image.outputs.image }}");
    // Ningún otro workflow publica: todos construyen con `push: false`.
    for (const { name, text } of workflows) {
      if (name !== "release.yml") expect(code(text).some((line) => line.trim() === "push: true"), name).toBe(false);
    }
  });

  it("el job del tag termina comprobando que el tag sigue en el commit de esta pasada", () => {
    const release = read(".github/workflows/release.yml");
    expect(stepsOf(release, "tag").map(label)).toEqual(["actions/checkout", "Traer el tag con su firma y la rama principal", "Comprobar el tag", "El commit comprobado es el de esta pasada"]);
    // Lo que se compara es lo que dijo verify-tag.sh, y es lo que el job entrega a los demás.
    expect(stepNamed(release, "tag", "El commit comprobado es el de esta pasada").lines).toContain("          COMMIT: ${{ steps.verify.outputs.commit }}");
    expect(jobsOf(release).tag).toContain("      commit: ${{ steps.verify.outputs.commit }}");
  });

  it("el Release queda en borrador, con los adjuntos que comprueba scripts/release-assets.mjs, y el workflow no lo publica", () => {
    const release = read(".github/workflows/release.yml");
    const draft = jobsOf(release).draft as string[];
    expect(draft).toContain('          flags=(--draft --verify-tag --title "raiz-relayer $TAG" --notes-file "$RUNNER_TEMP/notas.md")');
    const create = draft.findIndex((line) => line.trim().startsWith('gh release create "$GITHUB_REF_NAME" "${flags[@]}"'));
    expect(create).toBeGreaterThan(-1);
    expect((draft[create + 1] as string).trim().split(" ")).toEqual([...ASSETS, CHECKSUMS]);
    // Los adjuntos se comprueban antes de crear el borrador, y con el commit y la imagen de esta pasada.
    const check = draft.findIndex((line) => line.includes("node scripts/release-assets.mjs"));
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(create);
    expect(draft.slice(check, check + 2).join(" ")).toContain('--dir "$RUNNER_TEMP/release" --tag "$GITHUB_REF_NAME"');
    expect(draft.slice(check, check + 2).join(" ")).toContain('--commit "$COMMIT" --image "$IMAGE" --notes "$RUNNER_TEMP/notas.md"');
    expect(draft).toContain("          COMMIT: ${{ needs.tag.outputs.commit }}");
    expect(draft).toContain("          IMAGE: ${{ needs.image.outputs.image }}");
    // El job del borrador no hace más que esto: un paso o una acción de más (que use el token) se nota.
    expect(stepsOf(release, "draft").map(label)).toEqual([
      "actions/checkout",
      "Traer el JUnit y el informe de afirmaciones (actions/download-artifact)",
      "Traer el digest y el SBOM (actions/download-artifact)",
      "Traer la evidencia del canje (actions/download-artifact)",
      "actions/setup-node",
      "Reunir y comprobar los adjuntos",
      "Crear el Release en borrador",
    ]);
    // Publicar es cosa de una persona: ningún workflow edita ni publica un Release, por ninguna vía.
    // `false`, `0` y `f` son las tres formas de decir falso que entiende `gh` (y sus mayúsculas).
    const publishing = [/\bgh\s+release\s+(edit|upload|delete)\b/, /\bdraft\b["']?\s*[=:]\s*["']?(false|0|f)\b/i, /--draft[\s=]+["']?(false|0|f)\b/i, /\b(PATCH|PUT)\b/i, /releases\/latest/];
    for (const { name, text } of workflows) {
      for (const pattern of publishing) expect(code(text).filter((line) => pattern.test(line)), `${name}: ${String(pattern)}`).toEqual([]);
    }
    // Lo que el borrador trae de otros jobs existe: cada artefacto que se baja, alguien lo sube.
    const names = (text: string, action: string): string[] => {
      const lines = code(text);
      return lines.flatMap((line, i) => (line.includes(`uses: actions/${action}@`) ? [(lines.slice(i, i + 4).find((l) => l.startsWith("          name: ")) ?? "").slice("          name: ".length)] : []));
    };
    const uploaded = [...names(release, "upload-artifact"), ...names(read(".github/workflows/testnet-e2e.yml"), "upload-artifact")];
    expect(names(release, "download-artifact")).toEqual(["informe", "imagen", "e1-redeem"]);
    expect(uploaded).toEqual(["informe", "imagen", "e1-redeem"]);
  });

  it("el informe de afirmaciones corre después de los tests, en `ci` y en `release`, y se guarda con el JUnit", () => {
    for (const name of ["ci.yml", "release.yml"]) {
      const lines = code(read(`.github/workflows/${name}`));
      const tests = lines.indexOf("      - run: npm run test:ci");
      const claims = lines.indexOf("        run: npm run claims");
      expect(tests, name).toBeGreaterThan(-1);
      expect(claims, name).toBeGreaterThan(tests);
      const saved = lines.slice(claims).join("\n");
      expect(saved, name).toContain("reports/junit.xml");
      expect(saved, name).toContain("reports/claims-report.json");
    }
  });

  it("el test de arranque corre en cada push y levanta compose.yaml con el archivo de CI", () => {
    const boot = read(".github/workflows/compose-boot.yml");
    expect(boot).toMatch(/\non:\n {2}push:\n {4}branches: \["\*\*"\]\n {2}pull_request:\n {2}workflow_dispatch:\n/);
    expect(boot).toContain("      COMPOSE_FILE: compose.yaml:.github/compose.boot.yaml\n");
    const steps = ["npm run boot -- prepare", "docker compose up -d", "npm run boot -- check", "docker compose restart relayer", "npm run boot -- recheck", "npm run boot -- restore"];
    // Cada uno es un paso entero (`run: …`) o una línea de un paso de varias.
    const order = steps.map((step) => Math.max(boot.indexOf(`        run: ${step}\n`), boot.indexOf(`          ${step}\n`)));
    expect(order.every((at) => at >= 0), JSON.stringify(order)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Lo que deja la restauración junto a compose.yaml se borra, pase lo que pase.
    expect(boot).toContain(`rm -f .env "$BOOT_DIR/operator.key" ${BOOT_BACKUP_FILE} ${BOOT_BACKUP_FILE}.sha256\n`);
  });

  it("Dependabot vigila npm, las acciones y la imagen base", () => {
    const dependabot = read(".github/dependabot.yml");
    for (const ecosystem of ["npm", "github-actions", "docker"]) expect(dependabot).toContain(`package-ecosystem: ${ecosystem}\n`);
  });
});

// Cada caso lanza bash una o varias veces: con la máquina cargada, los 10 s por defecto se quedan cortos.
describe.skipIf(bash === null)("los pasos que deciden, corridos con bash", { timeout: 60_000 }, () => {
  const release = read(".github/workflows/release.yml");
  const SHA = "a".repeat(40);

  it("el tag que se movió después de empujarlo no sigue: el commit comprobado tiene que ser el de esta pasada", () => {
    const script = scriptOf(stepNamed(release, "tag", "El commit comprobado es el de esta pasada"));
    // El texto entero: lo que se prueba aquí es lo que corre Actions, sin condiciones que solo se den allí.
    expect(script).toBe(
      [
        'if [ "$COMMIT" != "$GITHUB_SHA" ]; then',
        '  echo "::error::El tag $GITHUB_REF_NAME apunta a $COMMIT y esta pasada es de $GITHUB_SHA: el tag se movió después de empujarlo"',
        "  exit 1",
        "fi",
        "",
      ].join("\n"),
    );
    expect(runStep(stepPlace(), script, { COMMIT: SHA, GITHUB_SHA: SHA, GITHUB_REF_NAME: "v0.4.0" }).code).toBe(0);
    const moved = runStep(stepPlace(), script, { COMMIT: SHA, GITHUB_SHA: "b".repeat(40), GITHUB_REF_NAME: "v0.4.0" });
    expect(moved.code).toBe(1);
    expect(moved.out).toContain(`::error::El tag v0.4.0 apunta a ${SHA} y esta pasada es de ${"b".repeat(40)}: el tag se movió después de empujarlo`);
  });

  describe("el paso que crea el borrador", () => {
    const script = scriptOf(stepNamed(release, "draft", "Crear el Release en borrador"));

    it("es este texto, entero: la guarda del Release publicado y las banderas del borrador no dependen de nada", () => {
      expect(script).toBe(
        [
          "set -euo pipefail",
          'cd "$RUNNER_TEMP/release"',
          'gh api --paginate "repos/$GH_REPO/releases" --jq ".[] | select(.tag_name == \\"$GITHUB_REF_NAME\\") | \\"\\(.id) \\(.draft)\\"" > "$RUNNER_TEMP/existentes.txt"',
          "while read -r id draft; do",
          '  if [ "$draft" != "true" ]; then',
          '    echo "::error::Ya hay un Release publicado para $GITHUB_REF_NAME: no se toca"',
          "    exit 1",
          "  fi",
          '  gh api -X DELETE "repos/$GH_REPO/releases/$id"',
          'done < "$RUNNER_TEMP/existentes.txt"',
          "",
          'flags=(--draft --verify-tag --title "raiz-relayer $TAG" --notes-file "$RUNNER_TEMP/notas.md")',
          'if [ "$PRERELEASE" = "true" ]; then flags+=(--prerelease); fi',
          'gh release create "$GITHUB_REF_NAME" "${flags[@]}" \\',
          "  claims-report.json junit.xml sbom.spdx.json image-digest.txt compose.yaml e1-redeem.json SHA256SUMS",
          'echo "Release en borrador creado. Lo publica una persona: $GITHUB_SERVER_URL/$GH_REPO/releases" >> "$GITHUB_STEP_SUMMARY"',
          "",
        ].join("\n"),
      );
    });
    /** Corre el paso con estos Releases ya creados para el tag («id draft», uno por línea). */
    const create = (existing: string, prerelease: string): ReturnType<typeof runStep> & { dir: string } => {
      const dir = stepPlace();
      writeFileSync(`${dir}/releases`, existing);
      const env = { GH_TOKEN: "token-de-prueba", GH_REPO: "alguien/raiz-relayer", TAG: "0.4.0", PRERELEASE: prerelease, GITHUB_REF_NAME: "v0.4.0", GITHUB_SERVER_URL: "https://github.com", RELEASES: `${dir}/releases` };
      return { ...runStep(dir, script, env), dir };
    };
    const LISTING = 'gh «api» «--paginate» «repos/alguien/raiz-relayer/releases» «--jq» «.[] | select(.tag_name == "v0.4.0") | "\\(.id) \\(.draft)"»';
    const created = (dir: string, extra: string[]): string =>
      `gh «release» «create» «v0.4.0» ${["--draft", "--verify-tag", "--title", "raiz-relayer 0.4.0", "--notes-file", `${dir}/runner/notas.md`, ...extra, ...ASSETS, CHECKSUMS].map((arg) => `«${arg}»`).join(" ")}`;

    it("si ya hay un Release publicado de ese tag, no lo toca ni crea otro: falla", () => {
      const run = create("123 false\n", "false");
      expect(run.code).toBe(1);
      expect(run.out).toContain("::error::Ya hay un Release publicado para v0.4.0: no se toca");
      expect(run.calls).toEqual([LISTING]);
    });

    it("un borrador anterior del mismo tag se borra, y el nuevo se crea en borrador (y de prelanzamiento si es un ensayo)", () => {
      const run = create("77 true\n", "true");
      expect(run.code).toBe(0);
      expect(run.calls).toEqual([LISTING, "gh «api» «-X» «DELETE» «repos/alguien/raiz-relayer/releases/77»", created(run.dir, ["--prerelease"])]);
    });

    it("sin Releases de ese tag, solo crea el borrador", () => {
      const run = create("", "false");
      expect(run.code).toBe(0);
      expect(run.calls).toEqual([LISTING, created(run.dir, [])]);
    });
  });

  it("testnet-e2e, a mano, solo trae una imagen de este repositorio, por su digest: es la que corre con el firmante real", () => {
    const e2e = read(".github/workflows/testnet-e2e.yml");
    const step = stepNamed(e2e, "redeem", "Traer la imagen por su digest");
    expect(step.lines).toContain("          IMAGE: ${{ inputs.image }}");
    const script = scriptOf(step);
    // El texto entero, como el de los pasos de `release` que deciden.
    expect(script).toBe(
      [
        "set -euo pipefail",
        "# La imagen corre con la clave del firmante real: solo vale la de este",
        "# repositorio, con el nombre que le pone `release` (en minúsculas), y por",
        "# su digest. Se compara la cadena entera, no línea a línea.",
        'name="ghcr.io/${GITHUB_REPOSITORY,,}"',
        'digest="${IMAGE#"$name@"}"',
        'if [ "$IMAGE" != "$name@$digest" ] || ! [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then',
        '  echo "::error::La imagen tiene que ser la de este repositorio, por su digest: $name@sha256:<64 hex>"',
        "  exit 1",
        "fi",
        'docker pull "$IMAGE"',
        'echo "RELAYER_IMAGE=$IMAGE" >> "$GITHUB_ENV"',
        "",
      ].join("\n"),
    );
    // El nombre se calcula igual que en `release`, que es quien publica la imagen.
    expect(script).toContain('\nname="ghcr.io/${GITHUB_REPOSITORY,,}"\n');
    expect(scriptOf(stepNamed(release, "image", "Nombre de la imagen"))).toBe('echo "name=ghcr.io/${GITHUB_REPOSITORY,,}" >> "$GITHUB_OUTPUT"\n');

    const pull = (image: string): ReturnType<typeof runStep> & { env: string } => {
      const dir = stepPlace();
      return { ...runStep(dir, script, { IMAGE: image, GITHUB_REPOSITORY: "JuanWimmin/raiz-relayer" }), env: readFileSync(`${dir}/env`, "utf8") };
    };
    const digest = `sha256:${"ab".repeat(32)}`;
    const ours = `ghcr.io/juanwimmin/raiz-relayer@${digest}`;
    const accepted = pull(ours);
    expect(accepted.out).toBe("");
    expect(accepted.code).toBe(0);
    expect(accepted.calls).toEqual([`docker «pull» «${ours}»`]);
    expect(accepted.env).toBe(`RELAYER_IMAGE=${ours}\n`);

    for (const image of [
      `ghcr.io/otra-persona/raiz-relayer@${digest}`, // de otro dueño
      `ghcr.io/juanwimmin/otro@${digest}`, // otro repositorio
      `ghcr.io/juanwimmin/raiz-relayer-x@${digest}`, // uno que empieza igual
      `ghcr.io/juanwimmin/raiz-relayer/otra@${digest}`, // debajo del nuestro
      `ghcr.io/JuanWimmin/raiz-relayer@${digest}`, // el nombre, sin pasar a minúsculas
      `docker.io/juanwimmin/raiz-relayer@${digest}`, // otro registro
      "ghcr.io/juanwimmin/raiz-relayer:0.4.0", // por su tag
      `ghcr.io/juanwimmin/raiz-relayer:0.4.0@${digest}`, // por su tag y su digest
      `ghcr.io/juanwimmin/raiz-relayer@sha256:${"AB".repeat(32)}`, // el digest en mayúsculas
      `ghcr.io/juanwimmin/raiz-relayer@sha256:${"ab".repeat(31)}`, // un digest corto
      `${ours}\nNODE_OPTIONS=--require=/tmp/otra.js`, // una segunda línea para GITHUB_ENV
    ]) {
      const refused = pull(image);
      expect(refused.code, image).toBe(1);
      expect(refused.out, image).toContain("::error::La imagen tiene que ser la de este repositorio, por su digest: ghcr.io/juanwimmin/raiz-relayer@sha256:<64 hex>");
      expect(refused.calls, image).toEqual([]);
      expect(refused.env, image).toBe("");
    }
  });
});
