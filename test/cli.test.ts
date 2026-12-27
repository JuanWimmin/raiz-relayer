import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CliIo, USAGE, runCli } from "../src/cli/run.js";
import { fileStamp } from "../src/db/backup.js";
import { type Migration, inspectSchema, migrate } from "../src/db/migrate.js";
import { MIGRATIONS } from "../src/db/migrations/index.js";
import { openDatabase } from "../src/db/open.js";
import { RelayerError } from "../src/errors.js";
import { Journal, type StoredError, encodePayload } from "../src/journal/store.js";
import { VERSION } from "../src/version.js";
import { FIXTURE_ROWS, insertFixtureRows, readFixtureTables } from "./helpers/fixture.js";
import { closing, tmpDir } from "./helpers/tmp.js";

const T0 = 1_796_126_400_000;

/** Una segunda migración inventada, para probar el camino "la base venía de una versión anterior". */
const next: Migration = {
  version: MIGRATIONS.length + 1,
  name: "de_prueba",
  sql: "CREATE TABLE notas (id INTEGER PRIMARY KEY, texto TEXT NOT NULL) STRICT;",
};
const WITH_NEXT: readonly Migration[] = [...MIGRATIONS, next];

function cli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
  migrations?: readonly Migration[],
): { code: number; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { env, out: (line) => out.push(line), err: (line) => err.push(line), now: () => T0, migrations };
  return { code: runCli(args, io), out, err };
}

describe("raiz-relayer (CLI)", () => {
  it("--help y --version salen con 0 sin tocar ninguna base", () => {
    const help = cli(["--help"]);
    expect(help).toEqual({ code: 0, out: [USAGE], err: [] });
    expect(USAGE).toContain("raiz-relayer migrate");
    expect(USAGE).toContain("raiz-relayer backup <archivo>");
    expect(USAGE).toContain("raiz-relayer restore <archivo>");
    expect(cli(["-h"]).code).toBe(0);
    expect(cli(["--version"])).toEqual({ code: 0, out: [VERSION], err: [] });
    expect(cli(["-v"]).out).toEqual([VERSION]);
  });

  it("uso incorrecto: sale con 2, lo explica y muestra la ayuda", () => {
    const cases: [string[], string][] = [
      [[], "falta el comando"],
      [["volar"], 'comando desconocido "volar"'],
      [["migrate", "sobra"], "migrate no recibe argumentos"],
      [["backup"], "backup recibe un argumento"],
      [["backup", "a", "b"], "backup recibe un argumento"],
      [["restore"], "restore recibe un argumento"],
      [["restore", "a", "b"], "restore recibe un argumento"],
      [["migrate", "--inventada"], "Uso incorrecto"],
    ];
    for (const [args, message] of cases) {
      const r = cli(args, { DATABASE_PATH: join(tmpDir(), "relayer.db") });
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.out).toEqual([]);
      expect(r.err[0]).toContain(message);
      expect(r.err[1]).toBe(USAGE);
    }
  });

  it("migrate: crea y migra la base de DATABASE_PATH; repetirlo no hace nada", () => {
    const file = join(tmpDir(), "datos", "relayer.db");
    const first = cli(["migrate"], { DATABASE_PATH: file });
    expect(first.code).toBe(0);
    expect(first.err).toEqual([]);
    expect(first.out).toEqual([`Base ${file}: esquema migrado de la versión 0 a la ${MIGRATIONS.length}.`]);

    const db = openDatabase(file);
    expect(inspectSchema(db).state).toBe("current");
    db.close();

    const second = cli(["migrate"], { DATABASE_PATH: file });
    expect(second).toEqual({ code: 0, out: [`La base ${file} ya está al día (versión ${MIGRATIONS.length} del esquema).`], err: [] });
  });

  it("--db manda sobre DATABASE_PATH", () => {
    const dir = tmpDir();
    const fromEnv = join(dir, "del-entorno.db");
    const fromFlag = join(dir, "de-la-opcion.db");
    expect(cli(["migrate", "--db", fromFlag], { DATABASE_PATH: fromEnv }).code).toBe(0);
    expect(existsSync(fromFlag)).toBe(true);
    expect(existsSync(fromEnv)).toBe(false);
  });

  it("backup y restore: ida y vuelta por la línea de comandos", () => {
    const dir = tmpDir();
    const file = join(dir, "relayer.db");
    expect(cli(["migrate"], { DATABASE_PATH: file }).code).toBe(0);
    const db = openDatabase(file);
    insertFixtureRows(db);
    db.close();

    const snapshot = join(dir, "copias", "lunes.snapshot");
    const backup = cli(["backup", snapshot], { DATABASE_PATH: file });
    expect(backup.code).toBe(0);
    expect(backup.out[0]).toMatch(/^Instantánea escrita: .*lunes\.snapshot \(\d+ bytes\)$/);
    expect(backup.out[1]).toMatch(/^ {2}sha256 [0-9a-f]{64}$/);
    expect(backup.out[2]).toContain("lunes.snapshot.sha256");

    // Un segundo respaldo con el mismo nombre se niega.
    const again = cli(["backup", snapshot], { DATABASE_PATH: file });
    expect(again.code).toBe(1);
    expect(again.err).toHaveLength(1);
    expect(again.err[0]).toMatch(/^Error \[BACKUP_EXISTS\]: /);

    const target = join(dir, "otra-maquina", "relayer.db");
    const restore = cli(["restore", snapshot, "--db", target]);
    expect(restore.code).toBe(0);
    expect(restore.out[0]).toBe(`Base restaurada en ${target}`);
    expect(restore.out[1]).toBe(`  sha256 de la instantánea ${backup.out[1]?.trim().split(" ")[1]}`);
    expect(restore.out[2]).toBe(`  esquema en la versión ${MIGRATIONS.length}`);
    expect(restore.out).toHaveLength(3);
    const restored = closing(openDatabase(target));
    expect(readFixtureTables(restored)).toEqual(FIXTURE_ROWS);
    restored.close();

    // Restaurar encima de una base con datos dice dónde quedó la anterior.
    const over = cli(["restore", snapshot, "--db", target]);
    expect(over.code).toBe(0);
    expect(over.out[3]).toMatch(/la base anterior quedó guardada en .*relayer\.db\.pre-restore-/);
  });

  it("restore encima de una base dañada la aparta y dice dónde quedó", () => {
    const dir = tmpDir();
    const file = join(dir, "relayer.db");
    expect(cli(["migrate"], { DATABASE_PATH: file }).code).toBe(0);
    const snapshot = join(dir, "lunes.snapshot");
    expect(cli(["backup", snapshot], { DATABASE_PATH: file }).code).toBe(0);
    const bytes = readFileSync(file);
    writeFileSync(file, bytes.fill(0xff, 100, bytes.readUInt16BE(16)));

    const restore = cli(["restore", snapshot, "--db", file]);
    expect(restore.code).toBe(0);
    expect(restore.out[3]).toBe(`  la base anterior estaba dañada: quedó apartada en ${file}.damaged-${fileStamp(T0)}`);
    expect(restore.out).toHaveLength(4);
  });

  it("backup no crea una base que no existe", () => {
    const dir = tmpDir();
    const file = join(dir, "no-existe.db");
    const r = cli(["backup", join(dir, "x.snapshot")], { DATABASE_PATH: file });
    expect(r.code).toBe(1);
    expect(r.err[0]).toMatch(/^Error \[DB_OPEN_FAILED\]: /);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("los errores de la base salen con su código y con 1, sin volcado de pila", () => {
    const dir = tmpDir();
    const foreign = join(dir, "ajena.txt");
    writeFileSync(foreign, "no soy una base de datos ".repeat(100));
    const migrate = cli(["migrate", "--db", foreign]);
    expect(migrate.code).toBe(1);
    expect(migrate.out).toEqual([]);
    expect(migrate.err).toHaveLength(1);
    expect(migrate.err[0]).toMatch(/^Error \[DB_NOT_A_DATABASE\]: /);

    const restore = cli(["restore", join(dir, "no-existe.snapshot"), "--db", join(dir, "relayer.db")]);
    expect(restore.code).toBe(1);
    expect(restore.err[0]).toMatch(/^Error \[SNAPSHOT_UNREADABLE\]: /);
  });

  it("migrate sobre una base de una versión anterior dice dónde dejó la instantánea previa", () => {
    const dir = tmpDir();
    const file = join(dir, "relayer.db");
    const first = cli(["migrate"], { DATABASE_PATH: file });
    expect(first.code).toBe(0);
    // Una base nueva no saca instantánea.
    expect(readdirSync(dir).filter((f) => f.includes("pre-migrate"))).toEqual([]);

    const second = cli(["migrate"], { DATABASE_PATH: file }, WITH_NEXT);
    expect(second.code).toBe(0);
    expect(second.out).toHaveLength(3);
    expect(second.out[0]).toMatch(new RegExp(`^Instantánea previa: .*relayer\\.db\\.pre-migrate-v${MIGRATIONS.length}-\\d{8}T\\d{9}Z$`));
    expect(second.out[1]).toMatch(/^ {2}sha256 [0-9a-f]{64}$/);
    expect(second.out[2]).toBe(`Base ${file}: esquema migrado de la versión ${MIGRATIONS.length} a la ${next.version}.`);
    expect(existsSync(second.out[0]?.replace("Instantánea previa: ", "") ?? "")).toBe(true);
  });

  it("restore de una instantánea de una versión anterior dice de qué versión a cuál la migró", () => {
    const dir = tmpDir();
    const file = join(dir, "relayer.db");
    expect(cli(["migrate"], { DATABASE_PATH: file }).code).toBe(0);
    const snapshot = join(dir, "vieja.snapshot");
    expect(cli(["backup", snapshot], { DATABASE_PATH: file }).code).toBe(0);

    const target = join(dir, "nueva", "relayer.db");
    const restore = cli(["restore", snapshot, "--db", target], {}, WITH_NEXT);
    expect(restore.code).toBe(0);
    expect(restore.out[2]).toBe(`  esquema migrado de la versión ${MIGRATIONS.length} a la ${next.version}`);
    const db = closing(openDatabase(target));
    expect(inspectSchema(db, WITH_NEXT).state).toBe("current");
  });

  it("un error que no es de la base no se disfraza: sube tal cual", () => {
    const boom = new Error("se rompió la salida");
    const io: CliIo = {
      env: { DATABASE_PATH: join(tmpDir(), "relayer.db") },
      out: () => {
        throw boom;
      },
      err: () => undefined,
    };
    expect(() => runCli(["migrate"], io)).toThrow(boom);
  });
});

// ── jobs: el diario de tareas visto por quien opera ──────────────────────────

const HASH_OK = "a1".repeat(32);
const HASH_REVIEW = "c3".repeat(32);
const RESIDENT = "GRESIDENTE-QUE-NO-DEBE-SALIR-EN-PANTALLA";
const ISO_T0 = new Date(T0).toISOString();

/**
 * Una base al día con tres tareas, de la más antigua a la más nueva: #1
 * aplicada, #2 fallida sin llegar a firmar, #3 en revisión (nadie pudo decir
 * qué pasó con su sobre).
 */
function journalDb(): { file: string; env: NodeJS.ProcessEnv } {
  const file = join(tmpDir(), "relayer.db");
  const db = openDatabase(file);
  try {
    migrate(db);
    const journal = new Journal(db, { now: () => T0 });
    const task = (kind: string, key: string) =>
      journal.accept({
        kind,
        scope: kind,
        idempotencyKey: key,
        requestHash: "h1",
        payload: encodePayload({ address: RESIDENT }),
        ttlMs: 86_400_000,
      });
    const envelope = (hash: string, sequence: string) => ({
      hash,
      envelopeXdr: `SOBRE-FIRMADO-${sequence}`,
      sequence,
      maxTime: T0 / 1000 + 30,
    });

    const ok = journal.forJob(task("faucet", "llave-uno"));
    ok.signed(envelope(HASH_OK, "5001"));
    ok.settled(HASH_OK, { state: "success", ledger: 77 });
    journal.fail(task("faucet", "llave-dos"), new RelayerError("RPC_UNREACHABLE", "No se pudo contactar con el RPC."));
    journal.forJob(task("mint", "llave-tres")).signed(envelope(HASH_REVIEW, "5002"));
    journal.resolve(HASH_REVIEW, { state: "unknown" });
  } finally {
    db.close();
  }
  return { file, env: { DATABASE_PATH: file } };
}

/** Las tareas tal como quedaron en el archivo. */
function jobsOnDisk(file: string) {
  const db = closing(openDatabase(file, { readOnly: true }));
  const journal = new Journal(db);
  return journal
    .list({ limit: 50 })
    .reverse()
    .map((job) => ({ job, attempts: journal.attempts(job.id) }));
}

describe("raiz-relayer jobs", () => {
  it("la ayuda explica los dos comandos y sus opciones", () => {
    expect(USAGE).toContain("raiz-relayer jobs list");
    expect(USAGE).toContain("raiz-relayer jobs settle <id>");
    for (const option of ["--state <estado>", "--limit <n>", "--json", "--applied --ledger <n>", "--not-applied"]) {
      expect(USAGE).toContain(option);
    }
  });

  it("jobs list: las más recientes primero, con su estado, el código de su error y sus sobres", () => {
    const { env } = journalDb();
    expect(cli(["jobs", "list"], env)).toEqual({
      code: 0,
      out: [
        `#3  needs_review  mint  ${ISO_T0}  TX_OUTCOME_UNKNOWN`,
        `    sobre 1: unknown  ${HASH_REVIEW}  secuencia 5002`,
        `#2  failed  faucet  ${ISO_T0}  RPC_UNREACHABLE`,
        `#1  succeeded  faucet  ${ISO_T0}`,
        `    sobre 1: success  ${HASH_OK}  secuencia 5001  ledger 77`,
      ],
      err: [],
    });
  });

  it("jobs list --state y --limit acotan la lista; si no hay nada que mostrar, lo dice", () => {
    const { env } = journalDb();
    expect(cli(["jobs", "list", "--state", "needs_review"], env).out).toEqual([
      `#3  needs_review  mint  ${ISO_T0}  TX_OUTCOME_UNKNOWN`,
      `    sobre 1: unknown  ${HASH_REVIEW}  secuencia 5002`,
    ]);
    expect(cli(["jobs", "list", "--limit", "1"], env).out).toHaveLength(2);
    expect(cli(["jobs", "list", "--state", "failed", "--limit", "5"], env).out).toEqual([`#2  failed  faucet  ${ISO_T0}  RPC_UNREACHABLE`]);
    expect(cli(["jobs", "list", "--state", "in_flight"], env)).toEqual({ code: 0, out: ["No hay tareas en estado in_flight."], err: [] });

    const empty = join(tmpDir(), "vacia.db");
    expect(cli(["migrate"], { DATABASE_PATH: empty }).code).toBe(0);
    expect(cli(["jobs", "list"], { DATABASE_PATH: empty })).toEqual({ code: 0, out: ["El diario no tiene tareas."], err: [] });
  });

  it("jobs list --json: lo que hace falta para decidir, sin la entrada de la tarea, sin su llave y sin el sobre", () => {
    const { env } = journalDb();
    const r = cli(["jobs", "list", "--json"], env);
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(1);
    const text = r.out[0] ?? "";
    expect(JSON.parse(text)).toEqual([
      {
        id: 3,
        kind: "mint",
        state: "needs_review",
        hasIdempotencyKey: true,
        createdAt: ISO_T0,
        updatedAt: ISO_T0,
        expiresAt: new Date(T0 + 86_400_000).toISOString(),
        error: "TX_OUTCOME_UNKNOWN",
        attempts: [{ n: 1, txHash: HASH_REVIEW, sequence: "5002", state: "unknown", ledger: null, txResult: null, maxTime: T0 / 1000 + 30 }],
      },
      {
        id: 2,
        kind: "faucet",
        state: "failed",
        hasIdempotencyKey: false,
        createdAt: ISO_T0,
        updatedAt: ISO_T0,
        expiresAt: new Date(T0 + 86_400_000).toISOString(),
        error: "RPC_UNREACHABLE",
        attempts: [],
      },
      {
        id: 1,
        kind: "faucet",
        state: "succeeded",
        hasIdempotencyKey: true,
        createdAt: ISO_T0,
        updatedAt: ISO_T0,
        expiresAt: new Date(T0 + 86_400_000).toISOString(),
        error: null,
        attempts: [{ n: 1, txHash: HASH_OK, sequence: "5001", state: "success", ledger: 77, txResult: null, maxTime: T0 / 1000 + 30 }],
      },
    ]);
    for (const secret of [RESIDENT, "llave-uno", "llave-tres", "SOBRE-FIRMADO"]) expect(text).not.toContain(secret);
    // La lista en texto tampoco los lleva.
    const plain = cli(["jobs", "list"], env).out.join("\n");
    for (const secret of [RESIDENT, "llave-uno", "llave-tres", "SOBRE-FIRMADO"]) expect(plain).not.toContain(secret);
  });

  it("jobs settle --applied --ledger: la tarea en revisión queda aplicada, con su resultado, y sigue respondiendo por su llave", () => {
    const { file, env } = journalDb();
    expect(cli(["jobs", "settle", "3", "--applied", "--ledger", "4365500"], env)).toEqual({
      code: 0,
      out: ["Tarea #3 cerrada como aplicada en el ledger 4365500. Quien reintente con su llave recibirá ese resultado."],
      err: [],
    });

    const [, , third] = jobsOnDisk(file);
    expect(third?.job).toMatchObject({ state: "succeeded", idempotencyKey: "llave-tres", error: null });
    expect(JSON.parse(third?.job.result ?? "null")).toEqual({ txHash: HASH_REVIEW, ledger: 4_365_500 });
    expect(third?.attempts).toMatchObject([{ state: "success", ledger: 4_365_500 }]);
  });

  it("jobs settle --not-applied: la tarea queda fallida y su llave libre para pedir la operación de nuevo", () => {
    const { file, env } = journalDb();
    expect(cli(["jobs", "settle", "3", "--not-applied"], env)).toEqual({
      code: 0,
      out: ["Tarea #3 cerrada como no aplicada. Su llave queda libre: la operación se puede pedir de nuevo."],
      err: [],
    });

    const [, , third] = jobsOnDisk(file);
    expect(third?.job).toMatchObject({ state: "failed", idempotencyKey: null, result: null });
    expect((JSON.parse(third?.job.error ?? "null") as StoredError).code).toBe("TX_EXPIRED");
    expect(third?.attempts).toMatchObject([{ state: "expired", ledger: null }]);
  });

  it("jobs settle no cierra un cobro como aplicado: si el sobre está pagado lo dice la cadena", () => {
    const { file, env } = journalDb();
    const db = openDatabase(file);
    db.exec("UPDATE jobs SET kind = 'pocket_redeem' WHERE id = 3");
    db.close();
    const before = jobsOnDisk(file);
    expect(cli(["jobs", "settle", "3", "--applied", "--ledger", "4365500"], env)).toEqual({
      code: 1,
      out: [],
      err: [
        "Error: la tarea #3 es el cobro de un sobre. Ciérrala con --not-applied, también si se aplicó o si no lo pudiste comprobar: si el sobre está pagado lo dirá la cadena, y el contrato no lo paga dos veces.",
      ],
    });
    expect(jobsOnDisk(file)).toEqual(before);
    expect(cli(["jobs", "settle", "3", "--not-applied"], env).code).toBe(0);
  });

  it("jobs settle solo cierra tareas en revisión: con otra, o con una que no existe, sale con 1 y no cambia nada", () => {
    const { file, env } = journalDb();
    const before = jobsOnDisk(file);

    expect(cli(["jobs", "settle", "1", "--not-applied"], env)).toEqual({
      code: 1,
      out: [],
      err: ["Error: la tarea #1 está en estado succeeded. Solo se cierran a mano las que están en revisión (needs_review)."],
    });
    expect(cli(["jobs", "settle", "2", "--applied", "--ledger", "9"], env).err).toEqual([
      "Error: la tarea #2 está en estado failed. Solo se cierran a mano las que están en revisión (needs_review).",
    ]);
    expect(cli(["jobs", "settle", "99", "--applied", "--ledger", "9"], env)).toEqual({
      code: 1,
      out: [],
      err: ["Error: no existe la tarea #99."],
    });
    expect(jobsOnDisk(file)).toEqual(before);
  });

  it("jobs no crea una base que no existe ni migra una que está atrás: sale con 1 y dice por qué", () => {
    const missing = join(tmpDir(), "no-existe.db");
    for (const args of [["jobs", "list"], ["jobs", "settle", "1", "--not-applied"]]) {
      const r = cli(args, { DATABASE_PATH: missing });
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.out).toEqual([]);
      expect(r.err[0]).toMatch(/^Error \[DB_OPEN_FAILED\]: /);
    }
    expect(existsSync(missing)).toBe(false);

    // El código ya conoce una migración más que la base: hay que correr `migrate` antes.
    const { file, env } = journalDb();
    for (const args of [["jobs", "list"], ["jobs", "settle", "3", "--not-applied"]]) {
      const r = cli(args, env, WITH_NEXT);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.out).toEqual([]);
      expect(r.err[0]).toMatch(/^Error \[SCHEMA_NOT_READY\]: /);
      expect(r.err[0]).toContain("raiz-relayer migrate");
    }
    const db = closing(openDatabase(file, { readOnly: true }));
    expect(inspectSchema(db).current).toBe(MIGRATIONS.length);
    expect(jobsOnDisk(file)[2]?.job.state).toBe("needs_review");
  });

  it("uso incorrecto de jobs: sale con 2, lo explica y no toca la base", () => {
    const { file, env } = journalDb();
    const before = jobsOnDisk(file);
    const cases: [string[], string][] = [
      [["jobs"], "jobs recibe una acción: list o settle"],
      [["jobs", "volar"], "jobs recibe una acción: list o settle"],
      [["jobs", "list", "sobra"], "jobs list no recibe argumentos"],
      [["jobs", "list", "--state", "raro"], "--state debe ser uno de: accepted, in_flight, succeeded, failed, aborted, needs_review"],
      [["jobs", "list", "--limit", "0"], "--limit debe ser un entero mayor que cero"],
      [["jobs", "list", "--limit", "diez"], "--limit debe ser un entero mayor que cero"],
      [["jobs", "list", "--limit=-3"], "--limit debe ser un entero mayor que cero"],
      [["jobs", "settle"], "jobs settle recibe un argumento"],
      [["jobs", "settle", "tres", "--not-applied"], "jobs settle recibe un argumento"],
      [["jobs", "settle", "3", "4", "--not-applied"], "jobs settle recibe un argumento"],
      [["jobs", "settle", "3"], "jobs settle necesita --applied o --not-applied"],
      [["jobs", "settle", "3", "--applied", "--not-applied", "--ledger", "9"], "jobs settle necesita --applied o --not-applied"],
      [["jobs", "settle", "3", "--not-applied", "--ledger", "9"], "--ledger solo va con --applied"],
      [["jobs", "settle", "3", "--applied"], "--applied necesita --ledger <n>"],
      [["jobs", "settle", "3", "--applied", "--ledger", "0"], "--applied necesita --ledger <n>"],
      [["jobs", "settle", "3", "--applied", "--ledger", "1e3"], "--applied necesita --ledger <n>"],
    ];
    for (const [args, message] of cases) {
      const r = cli(args, env);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.out).toEqual([]);
      expect(r.err[0], args.join(" ")).toContain(message);
      expect(r.err[1]).toBe(USAGE);
    }
    expect(jobsOnDisk(file)).toEqual(before);
  });
});
