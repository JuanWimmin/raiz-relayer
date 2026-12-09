/**
 * El servidor y la base de datos al arrancar.
 *
 * Aquí se lanza el relayer de verdad (`src/index.ts`) como proceso aparte: es la
 * única forma de comprobar que el arranque está cableado como dice la
 * documentación. La comprobación de la base corre ANTES de tocar la red, así que
 * estos tests no necesitan red; por si acaso, RPC y Horizon apuntan a un puerto
 * local donde no escucha nadie.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it, onTestFinished } from "vitest";
import { loadConfig, redactConfig } from "../src/config.js";
import { inspectSchema } from "../src/db/migrate.js";
import { MIGRATIONS } from "../src/db/migrations/index.js";
import { openDatabase } from "../src/db/open.js";
import { DEFAULT_DATABASE_PATH } from "../src/db/path.js";
import { closing, tmpDir } from "./helpers/tmp.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const NOWHERE = "https://127.0.0.1:9";

/** Entorno mínimo: nada del entorno de quien corre los tests se cuela en el relayer. */
function serverEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return {
    ...env,
    NETWORK: "testnet",
    // Clave recién generada, sin fondos ni autoridad sobre nada.
    RELAYER_ADMIN_SECRET: Keypair.random().secret(),
    RPC_URL: NOWHERE,
    HORIZON_URL: NOWHERE,
    PORT: "18080",
    HOST: "127.0.0.1",
    ...extra,
  };
}

const SERVER_ARGS = ["--import", "tsx", "src/index.ts"];

interface LogLine {
  level: number;
  msg: string;
  code?: string;
  databasePath?: string;
  schemaVersion?: number;
  from?: number;
  to?: number;
  kind?: string;
  failures?: number;
}

function parseLogs(stdout: string): LogLine[] {
  return stdout
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line) as LogLine);
}

/** Lanza el servidor y devuelve sus logs cuando aparece `until` (o el proceso termina). Después lo mata. */
function runUntil(env: NodeJS.ProcessEnv, until: (line: LogLine) => boolean): Promise<LogLine[]> {
  const child: ChildProcess = spawn(process.execPath, SERVER_ARGS, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  return new Promise<LogLine[]>((resolve) => {
    let stdout = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      const complete = stdout.slice(0, stdout.lastIndexOf("\n") + 1);
      const lines = parseLogs(complete);
      if (lines.some(until)) resolve(lines);
    });
    void exited.then(() => resolve(parseLogs(stdout)));
  });
}

describe("arranque del servidor", () => {
  it("con la base sin migrar no arranca: sale con 1 y dice qué comando correr", { timeout: 60_000 }, () => {
    const file = join(tmpDir(), "relayer.db");
    const run = spawnSync(process.execPath, SERVER_ARGS, {
      cwd: ROOT,
      env: serverEnv({ DATABASE_PATH: file }),
      encoding: "utf8",
      timeout: 50_000,
    });

    expect(run.status).toBe(1);
    const fatal = parseLogs(run.stdout).filter((line) => line.level === 60);
    expect(fatal).toHaveLength(1);
    expect(fatal[0]?.code).toBe("SCHEMA_NOT_READY");
    expect(fatal[0]?.databasePath).toBe(file);
    expect(fatal[0]?.msg).toContain(`está en la versión 0 del esquema y este relayer necesita la ${MIGRATIONS.length}`);
    expect(fatal[0]?.msg).toContain('"raiz-relayer migrate"');
    expect(fatal[0]?.msg).toContain("MIGRATE_ON_START=true");
    // No llegó a escuchar ni a hablar con la red.
    expect(run.stdout).not.toContain("escuchando");

    // Negarse no migra a escondidas: la base quedó creada, pero vacía.
    const db = closing(openDatabase(file));
    expect(inspectSchema(db).state).toBe("empty");
  });

  it("con un archivo que no es una base del relayer no arranca ni lo toca", { timeout: 60_000 }, () => {
    const file = join(tmpDir(), "relayer.db");
    const content = "esto no es una base de datos ".repeat(100);
    writeFileSync(file, content);
    const run = spawnSync(process.execPath, SERVER_ARGS, {
      cwd: ROOT,
      env: serverEnv({ DATABASE_PATH: file, MIGRATE_ON_START: "true" }),
      encoding: "utf8",
      timeout: 50_000,
    });
    expect(run.status).toBe(1);
    const fatal = parseLogs(run.stdout).filter((line) => line.level === 60);
    expect(fatal.map((line) => line.code)).toEqual(["DB_NOT_A_DATABASE"]);
    expect(existsSync(`${file}-wal`)).toBe(false);
  });

  it("con MIGRATE_ON_START=true migra al arrancar y lo deja dicho en el log", { timeout: 60_000 }, async () => {
    const file = join(tmpDir(), "relayer.db");
    const logs = await runUntil(serverEnv({ DATABASE_PATH: file, MIGRATE_ON_START: "true" }), (line) => line.msg === "base de datos lista");

    const migrated = logs.find((line) => line.msg.startsWith("MIGRATE_ON_START"));
    expect(migrated).toMatchObject({ level: 40, from: 0, to: MIGRATIONS.length });
    const ready = logs.find((line) => line.msg === "base de datos lista");
    expect(ready).toMatchObject({ level: 30, databasePath: file, schemaVersion: MIGRATIONS.length });
    expect(logs.filter((line) => line.level >= 50)).toEqual([]);
  });
});

describe("arranque del índice de eventos", () => {
  const INDEX = "índice de eventos";

  it("arranca cuando el relayer ya escucha; con el RPC caído avisa, lo vuelve a intentar y el relayer sigue en pie", { timeout: 90_000 }, async () => {
    const file = join(tmpDir(), "relayer.db");
    // Hasta el segundo fallo seguido de una fuente: prueba que la primera pasada no tumbó nada y que hubo otra.
    const logs = await runUntil(
      serverEnv({ DATABASE_PATH: file, MIGRATE_ON_START: "true", PORT: "18082", EVENT_INDEX_POLL_MS: "1000" }),
      (line) => line.msg.startsWith(INDEX) && line.failures === 2,
    );

    const listening = logs.findIndex((line) => line.msg.includes("escuchando en 127.0.0.1:18082"));
    const firstTry = logs.findIndex((line) => line.msg.startsWith(INDEX));
    expect(listening).toBeGreaterThanOrEqual(0);
    expect(firstTry).toBeGreaterThan(listening);
    const warnings = logs.filter((line) => line.msg.startsWith(INDEX) && line.level === 40);
    expect(warnings.filter((line) => line.failures === 1).map((line) => line.kind)).toEqual(["payment", "execution"]);
    expect(warnings.some((line) => line.failures === 2)).toBe(true);
    // Un RPC que no contesta no es un error del relayer, y mucho menos uno fatal.
    expect(logs.filter((line) => line.level >= 50)).toEqual([]);

    // Y no inventó nada: sin saber qué conserva el RPC, no hay fuentes ni cursor.
    const db = closing(openDatabase(file, { readOnly: true }));
    expect(db.prepare("SELECT count(*) AS n FROM event_sources").get()).toEqual({ n: 0 });
  });

  it("con EVENT_INDEX_ENABLED=false no se programa, y lo dice al arrancar", { timeout: 90_000 }, async () => {
    const file = join(tmpDir(), "relayer.db");
    const logs = await runUntil(
      serverEnv({ DATABASE_PATH: file, MIGRATE_ON_START: "true", PORT: "18083", EVENT_INDEX_ENABLED: "false" }),
      (line) => line.msg.startsWith(`${INDEX} apagado`),
    );
    expect(logs.some((line) => line.msg.includes("escuchando en 127.0.0.1:18083"))).toBe(true);
    expect(logs.filter((line) => line.msg.startsWith(INDEX)).map((line) => line.level)).toEqual([40]);
    expect(logs.filter((line) => line.level >= 50)).toEqual([]);
  });
});

describe("configuración de la base de datos", () => {
  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    NETWORK: "testnet",
    RELAYER_ADMIN_SECRET: Keypair.random().secret(),
    ...extra,
  });

  it("por defecto: ./data/relayer.db y el servidor no migra por su cuenta", () => {
    const { config } = loadConfig(env());
    expect(config.databasePath).toBe(DEFAULT_DATABASE_PATH);
    expect(config.migrateOnStart).toBe(false);
    expect(loadConfig(env({ DATABASE_PATH: "" })).config.databasePath).toBe(DEFAULT_DATABASE_PATH);
  });

  it("DATABASE_PATH y MIGRATE_ON_START se leen del entorno y salen en la configuración que se loguea", () => {
    const { config } = loadConfig(env({ DATABASE_PATH: "/data/relayer.db", MIGRATE_ON_START: "true" }));
    expect(config.databasePath).toBe("/data/relayer.db");
    expect(config.migrateOnStart).toBe(true);
    expect(redactConfig(config)).toMatchObject({ databasePath: "/data/relayer.db", migrateOnStart: true });
    expect(loadConfig(env({ MIGRATE_ON_START: "0" })).config.migrateOnStart).toBe(false);
    expect(loadConfig(env({ MIGRATE_ON_START: "yes" })).config.migrateOnStart).toBe(true);
  });
});
