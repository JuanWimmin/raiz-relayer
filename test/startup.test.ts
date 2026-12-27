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
import { SIGNER_SECRET_ALIAS_WARNING, loadConfig, redactConfig } from "../src/config.js";
import { inspectSchema } from "../src/db/migrate.js";
import { MIGRATIONS } from "../src/db/migrations/index.js";
import { openDatabase } from "../src/db/open.js";
import { DEFAULT_DATABASE_PATH } from "../src/db/path.js";
import { EVENT_INDEX_NO_SOURCES_WARNING } from "../src/events/sources.js";
import { deploymentV2, newContract, writeDeployments } from "./helpers/deployments.js";
import { pocketDeployment, writePocketDeployment } from "./helpers/pocket.js";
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

/** El entorno de un relayer con un despliegue de esquema 2: la clave va en RELAYER_SIGNER_SECRET y no está el alias. */
function v2ServerEnv(secret: string, deploymentsFile: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = serverEnv({ DEPLOYMENTS_FILE: deploymentsFile, RELAYER_SIGNER_SECRET: secret, ...extra });
  delete env.RELAYER_ADMIN_SECRET;
  return env;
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

/**
 * Lanza el servidor y devuelve sus logs cuando aparece `until` (o el proceso
 * termina); con `thenMs`, los de ese rato más. Después lo mata.
 */
function runUntil(env: NodeJS.ProcessEnv, until: (line: LogLine) => boolean, thenMs = 0): Promise<LogLine[]> {
  const child: ChildProcess = spawn(process.execPath, SERVER_ARGS, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  return new Promise<LogLine[]>((resolve) => {
    let stdout = "";
    let waiting = false;
    const complete = (): LogLine[] => parseLogs(stdout.slice(0, stdout.lastIndexOf("\n") + 1));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (waiting) return;
      const lines = complete();
      if (!lines.some(until)) return;
      if (thenMs === 0) {
        resolve(lines);
        return;
      }
      waiting = true;
      setTimeout(() => resolve(complete()), thenMs);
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

  it("con el esquema 1 y el índice encendido no dice que no tiene fuentes: ese aviso es solo para un despliegue sin ninguna", { timeout: 90_000 }, async () => {
    const file = join(tmpDir(), "relayer.db");
    // Hasta la primera pasada del índice. Si el aviso saliera, saldría antes: justo después de escuchar.
    const logs = await runUntil(
      serverEnv({ DATABASE_PATH: file, MIGRATE_ON_START: "true", PORT: "18086", EVENT_INDEX_POLL_MS: "1000" }),
      (line) => line.msg.startsWith(INDEX) && line.failures !== undefined,
    );

    expect(logs.some((line) => line.msg.includes("escuchando en 127.0.0.1:18086"))).toBe(true);
    expect(logs.some((line) => line.msg.startsWith(INDEX) && line.failures !== undefined)).toBe(true);
    expect(logs.filter((line) => line.msg === EVENT_INDEX_NO_SOURCES_WARNING)).toEqual([]);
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

describe("arranque con un despliegue de esquema 2", () => {
  const INDEX = "índice de eventos";

  it("[TM-V2-06] con la clave del admin no arranca: sale con 1 antes de abrir la base y lo dice sin repetir la clave", { timeout: 60_000 }, () => {
    const v2 = deploymentV2();
    const file = join(tmpDir(), "relayer.db");
    const run = spawnSync(process.execPath, SERVER_ARGS, {
      cwd: ROOT,
      env: v2ServerEnv(v2.admin.secret(), writeDeployments(v2.json), { DATABASE_PATH: file, MIGRATE_ON_START: "true" }),
      encoding: "utf8",
      timeout: 50_000,
    });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain("RELAYER_SIGNER_SECRET: deriva a la cuenta admin del despliegue");
    expect(run.stderr).toContain(v2.json.admin);
    expect(run.stderr).toContain("la clave del admin nunca va en el relayer");
    expect(`${run.stdout}${run.stderr}`).not.toContain(v2.admin.secret());
    expect(run.stdout).not.toContain("escuchando");
    // Se negó al leer la configuración: ni siquiera abrió la base.
    expect(existsSync(file)).toBe(false);
  });

  it("con la clave del operador arranca, y el índice lee las cuatro fuentes de v2: con el RPC caído avisa por cada una, lo reintenta y no inventa nada", { timeout: 90_000 }, async () => {
    const v2 = deploymentV2();
    const file = join(tmpDir(), "relayer.db");
    // Hasta el segundo fallo seguido de una fuente: la primera pasada no tumbó nada y hubo otra.
    const logs = await runUntil(
      v2ServerEnv(v2.operator.secret(), writeDeployments(v2.json), {
        DATABASE_PATH: file,
        MIGRATE_ON_START: "true",
        PORT: "18084",
        EVENT_INDEX_POLL_MS: "1000",
      }),
      (line) => line.msg.startsWith(INDEX) && line.failures === 2,
    );

    const listening = logs.findIndex((line) => line.msg.includes("escuchando en 127.0.0.1:18084"));
    const firstTry = logs.findIndex((line) => line.msg.startsWith(INDEX));
    expect(listening).toBeGreaterThanOrEqual(0);
    expect(firstTry).toBeGreaterThan(listening);
    const warnings = logs.filter((line) => line.msg.startsWith(INDEX) && line.level === 40);
    expect(warnings.filter((line) => line.failures === 1).map((line) => line.kind)).toEqual(["payment", "execution", "credential_issued", "credential_revoked"]);
    expect(warnings.some((line) => line.failures === 2)).toBe(true);
    // Tiene fuentes: el aviso de un índice sin fuentes no sale.
    expect(logs.filter((line) => line.msg === EVENT_INDEX_NO_SOURCES_WARNING)).toEqual([]);
    // Un RPC que no contesta no es un error del relayer, y mucho menos uno fatal.
    expect(logs.filter((line) => line.level >= 50)).toEqual([]);
    // La clave llegó con su nombre nuevo: no hay aviso del alias.
    expect(logs.some((line) => line.msg === SIGNER_SECRET_ALIAS_WARNING)).toBe(false);

    // Y no inventó nada: sin saber qué conserva el RPC, no hay fuentes ni cursor.
    const db = closing(openDatabase(file, { readOnly: true }));
    expect(db.prepare("SELECT count(*) AS n FROM event_sources").get()).toEqual({ n: 0 });
  });

  it("con `pocket` y la llave de los recibos, el servidor los atiende; sin la llave no, y lo avisa", { timeout: 90_000 }, async () => {
    const NO_KEY = "pago diferido sin RECEIPT_SIGNING_SECRET";
    const v2 = deploymentV2();
    const secret = Keypair.random().secret();
    const start = (port: number, extra: Record<string, string>): Promise<LogLine[]> =>
      runUntil(
        v2ServerEnv(v2.operator.secret(), writeDeployments(v2.json), {
          DATABASE_PATH: join(tmpDir(), "relayer.db"),
          MIGRATE_ON_START: "true",
          EVENT_INDEX_ENABLED: "false",
          PORT: String(port),
          POCKET_DEPLOYMENT_FILE: writePocketDeployment(pocketDeployment(v2.json, newContract())),
          ...extra,
        }),
        (line) => line.msg.includes(`escuchando en 127.0.0.1:${port}`),
      );
    // Sin cuerpo: 400 si la ruta existe, 404 si no.
    const ask = async (port: number): Promise<number> =>
      (await fetch(`http://127.0.0.1:${port}/v1/pockets/${"ab".repeat(32)}/receipts`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status;

    const [signing, silent] = await Promise.all([start(18088, { RECEIPT_SIGNING_SECRET: secret }), start(18089, {})]);
    expect(await Promise.all([ask(18088), ask(18089)])).toEqual([400, 404]);
    expect(signing.filter((line) => line.msg.startsWith(NO_KEY))).toEqual([]);
    expect(silent.filter((line) => line.msg.startsWith(NO_KEY)).map((line) => line.level)).toEqual([40]);
    expect(JSON.stringify(signing)).not.toContain(secret);
  });
});

describe("la clave con su nombre de la 0.4.0", () => {
  it("con solo RELAYER_ADMIN_SECRET arranca y lo avisa una vez, sin el valor", { timeout: 90_000 }, async () => {
    const secret = Keypair.random().secret();
    const file = join(tmpDir(), "relayer.db");
    const logs = await runUntil(
      serverEnv({ RELAYER_ADMIN_SECRET: secret, DATABASE_PATH: file, MIGRATE_ON_START: "true", PORT: "18085", EVENT_INDEX_ENABLED: "false" }),
      (line) => line.msg.includes("escuchando en 127.0.0.1:18085"),
    );

    expect(logs.filter((line) => line.msg === SIGNER_SECRET_ALIAS_WARNING).map((line) => line.level)).toEqual([40]);
    expect(JSON.stringify(logs)).not.toContain(secret);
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
