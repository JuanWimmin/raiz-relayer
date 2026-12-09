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
import { BOOT_TERRITORY, bootSettings, ciDeployments, expectedSchemaVersion, recordPhase, summaryMarkdown } from "../../scripts/deploy/boot.js";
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
  });
});
