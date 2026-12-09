/**
 * Lo que el despliegue de referencia promete en sus archivos: Dockerfile,
 * compose.yaml y los workflows.
 *
 * No sustituye al workflow `compose-boot`, que mira el contenedor que corre.
 * Esto falla antes, en `npm test` y sin Docker, si alguien quita una
 * restricción de un archivo o añade una acción sin fijar.
 */
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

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

  it("solo el job que publica la imagen pide permisos de escritura, y son los tres que necesita", () => {
    const writes = workflows.flatMap(({ name, text }) =>
      code(text)
        .filter((line) => /:\s*write$/.test(line))
        .map((line) => `${name}: ${line.trim()}`),
    );
    expect(writes).toEqual(["release.yml: packages: write", "release.yml: id-token: write", "release.yml: attestations: write"]);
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
  });

  it("la imagen se publica solo al etiquetar, con procedencia, SBOM y atestación, y el tag tiene que ser el de package.json", () => {
    const release = read(".github/workflows/release.yml");
    expect(release).toMatch(/\non:\n {2}push:\n {4}tags: \["v\*"\]\n\npermissions:/);
    expect(release).toContain("          provenance: mode=max\n");
    expect(release).toContain("          sbom: true\n");
    expect(release).toContain("          push-to-registry: true\n");
    expect(release).toContain('if [ "${tag%%-rc.*}" != "$version" ]; then');
    // Ningún otro workflow publica: todos construyen con `push: false`.
    for (const { name, text } of workflows) {
      if (name !== "release.yml") expect(code(text).some((line) => line.trim() === "push: true"), name).toBe(false);
    }
  });

  it("el test de arranque corre en cada push y levanta compose.yaml con el archivo de CI", () => {
    const boot = read(".github/workflows/compose-boot.yml");
    expect(boot).toMatch(/\non:\n {2}push:\n {4}branches: \["\*\*"\]\n {2}pull_request:\n {2}workflow_dispatch:\n/);
    expect(boot).toContain("      COMPOSE_FILE: compose.yaml:.github/compose.boot.yaml\n");
    for (const step of ["npm run boot -- prepare", "docker compose up -d", "npm run boot -- check", "docker compose restart relayer", "npm run boot -- recheck"]) {
      expect(boot, step).toContain(step);
    }
    const order = ["prepare", "up -d", "-- check", "restart relayer", "recheck"].map((step) => boot.indexOf(step));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("Dependabot vigila npm, las acciones y la imagen base", () => {
    const dependabot = read(".github/dependabot.yml");
    for (const ecosystem of ["npm", "github-actions", "docker"]) expect(dependabot).toContain(`package-ecosystem: ${ecosystem}\n`);
  });
});
