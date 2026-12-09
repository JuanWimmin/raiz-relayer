import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type CliIo, USAGE, runCli } from "../src/cli/run.js";
import { type Migration, inspectSchema } from "../src/db/migrate.js";
import { MIGRATIONS } from "../src/db/migrations/index.js";
import { openDatabase } from "../src/db/open.js";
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
