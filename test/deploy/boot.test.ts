/**
 * Las partes del test de arranque que no necesitan ni Docker ni red
 * (scripts/deploy/boot.ts). Lo demás lo ejerce el workflow `compose-boot` en
 * cada push, contra un contenedor de verdad.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { Checklist } from "../../scripts/deploy/common.js";
import {
  BOOT_BACKUP_FILE,
  BOOT_TERRITORY,
  PHASES,
  backupCommands,
  bootSettings,
  ciDeployments,
  expectedSchemaVersion,
  recordPhase,
  restoreCommands,
  summaryMarkdown,
} from "../../scripts/deploy/boot.js";
import { loadConfig } from "../../src/config.js";
import { MIGRATIONS } from "../../src/db/migrations/index.js";
import { tmpDir } from "../helpers/tmp.js";

const base = JSON.parse(readFileSync(new URL("../../config/deployments.testnet.json", import.meta.url), "utf8")) as Record<string, unknown>;

describe("test de arranque: lo que prepara", () => {
  it("el archivo de despliegue de CI es el de testnet con otra cuenta admin, y el relayer lo acepta", () => {
    const account = Keypair.random();
    const deployments = ciDeployments(base, account.publicKey());
    expect(deployments).toEqual({ ...base, admin: account.publicKey(), admin_identity: undefined });
    expect("admin_identity" in deployments).toBe(false);

    const file = join(tmpDir(), "deployments.ci.json");
    writeFileSync(file, JSON.stringify(deployments));
    const { config } = loadConfig({ NETWORK: "testnet", RELAYER_ADMIN_SECRET: account.secret(), DEPLOYMENTS_FILE: file });
    expect(config.adminPublicKey).toBe(account.publicKey());
    expect(config.signerPublicKey).toBe(account.publicKey());
    expect(config.contracts.pool).toBe(base.pool);
  });

  it("la versión de esquema que se exige es la de la última migración de este commit", () => {
    expect(expectedSchemaVersion()).toBe(MIGRATIONS.length);
    expect(expectedSchemaVersion()).toBe(MIGRATIONS[MIGRATIONS.length - 1]?.version);
  });

  it("el territorio del código de prueba tiene la forma de un id de territorio", () => {
    expect(BOOT_TERRITORY).toMatch(/^[0-9a-f]{64}$/);
  });

  it("sin carpeta de trabajo o sin imagen no empieza", () => {
    expect(() => bootSettings({ RELAYER_IMAGE: "raiz-relayer:ci" })).toThrow(/Falta BOOT_DIR/);
    expect(() => bootSettings({ BOOT_DIR: "/tmp/x" })).toThrow(/Falta RELAYER_IMAGE/);
  });

  it("lee del entorno de GitHub el commit, el repositorio y el run", () => {
    const settings = bootSettings(
      {
        BOOT_DIR: "/tmp/boot",
        RELAYER_IMAGE: "raiz-relayer:ci",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "alguien/raiz-relayer",
        GITHUB_SHA: "c".repeat(40),
        GITHUB_RUN_ID: "42",
      },
      "/repo",
    );
    expect(settings).toMatchObject({
      url: "http://127.0.0.1:8080",
      image: "raiz-relayer:ci",
      useDocker: true,
      commit: "c".repeat(40),
      repositoryUrl: "https://github.com/alguien/raiz-relayer",
      runUrl: "https://github.com/alguien/raiz-relayer/actions/runs/42",
    });
    expect(settings.envFile.replace(/\\/g, "/")).toMatch(/\/repo\/\.env$/);
  });
});

describe("test de arranque: la evidencia", () => {
  it("cada fase se añade a la misma evidencia, y el resumen dice cuál falló y en qué", () => {
    const dir = tmpDir();
    const settings = bootSettings({ BOOT_DIR: dir, RELAYER_IMAGE: "raiz-relayer:ci", GITHUB_SHA: "c".repeat(40) });
    const quiet = (): Checklist => new Checklist(() => undefined);

    expect(summaryMarkdown(settings)).toContain("No hay evidencia");

    const prepare = quiet();
    prepare.expect("cuenta de un solo uso", true, "G…");
    recordPhase(settings, "prepare", prepare, {});

    const check = quiet();
    check.expect("/v1/live", true, "200, ok: true");
    check.warn("el índice anotó 1 huecos en una base nueva");
    expect(() => check.expect("/v1/health: firmante autorizado", false, "signerAuthorized: null")).toThrow();
    recordPhase(settings, "check", check, { container: "abc" });

    const evidence = JSON.parse(readFileSync(join(dir, "compose-boot.json"), "utf8")) as {
      commit: string;
      image: string;
      schemaVersion: number;
      phases: Record<string, { ok: boolean; checks: unknown[]; container?: string }>;
    };
    expect(evidence).toMatchObject({ commit: "c".repeat(40), image: "raiz-relayer:ci", schemaVersion: MIGRATIONS.length });
    expect(Object.keys(evidence.phases)).toEqual(["prepare", "check"]);
    expect(evidence.phases.prepare?.ok).toBe(true);
    expect(evidence.phases.check).toMatchObject({ ok: false, container: "abc" });
    expect(evidence.phases.check?.checks).toHaveLength(2);

    const summary = summaryMarkdown(settings);
    expect(summary).toContain("**prepare**: bien");
    expect(summary).toContain("**check**: FALLO");
    expect(summary).toContain("- **FALLO** · /v1/health: firmante autorizado: signerAuthorized: null");
    expect(summary).toContain("- aviso · el índice anotó 1 huecos en una base nueva");
    expect(summary).toContain("**recheck**: no corrió");
    expect(summary).toContain("**restore**: no corrió");
    expect(PHASES).toEqual(["prepare", "check", "recheck", "restore"]);
  });
});

describe("test de arranque: respaldar y restaurar", () => {
  /** Los comandos de un bloque de código del documento, sin comentarios ni líneas vacías. */
  function commandsAfter(doc: string, marker: string): string[] {
    const from = doc.indexOf(marker);
    expect(from, marker).toBeGreaterThanOrEqual(0);
    const block = /```bash\n([\s\S]*?)\n```/.exec(doc.slice(from));
    return (block?.[1] ?? "")
      .split("\n")
      .map((line) => line.replace(/\s+# .*$/, "").trimEnd())
      .filter((line) => line !== "" && !line.startsWith("#"));
  }

  it("los comandos que corre son los de docs/deployment.md, línea por línea", () => {
    const doc = readFileSync(new URL("../../docs/deployment.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const section = doc.slice(doc.indexOf("\n## Respaldo y restauración\n"));
    const file = "respaldo-2026-12-11.snapshot";

    expect(commandsAfter(section, "**Respaldar**")).toEqual(backupCommands(file));

    const documented = commandsAfter(section, "**Restaurar**");
    // La última línea del documento es mirar /v1/health: el test lo hace con más detalle.
    expect(documented.at(-1)).toMatch(/^curl -s http:\/\/127\.0\.0\.1:8080\/v1\/health /);
    expect(documented.slice(0, -1)).toEqual(restoreCommands(file));
  });

  it("el respaldo de la pasada lleva otro nombre, y los comandos lo usan en todas partes", () => {
    expect(BOOT_BACKUP_FILE).toMatch(/^[a-z0-9.-]+\.snapshot$/);
    const commands = [...backupCommands(BOOT_BACKUP_FILE), ...restoreCommands(BOOT_BACKUP_FILE)];
    expect(commands.join("\n")).not.toContain("2026");
    // Se para antes de restaurar y se arranca después; el archivo entra al volumen por el servicio `migrate`, que no recibe el .env.
    expect(restoreCommands("x.snapshot")).toEqual([
      "docker compose stop relayer",
      "docker compose run --rm -T migrate sh -c 'cat > /data/x.snapshot' < x.snapshot",
      "docker compose run --rm -T migrate sh -c 'cat > /data/x.snapshot.sha256' < x.snapshot.sha256",
      "docker compose run --rm migrate node dist/cli.js restore /data/x.snapshot",
      "docker compose up -d",
    ]);
  });
});
