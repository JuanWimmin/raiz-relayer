import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { DbError, isDbError, sqlitePrimaryCode } from "../../src/db/errors.js";
import { APPLICATION_ID, type Db, DEFAULT_BUSY_TIMEOUT_MS, openDatabase, requireWal } from "../../src/db/open.js";
import { DEFAULT_DATABASE_PATH, resolveDatabasePath } from "../../src/db/path.js";
import { expectDbError } from "../helpers/expect.js";
import { startHolder } from "../helpers/process.js";
import { closing, tmpDir } from "../helpers/tmp.js";

const sha = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

/** Valor de un PRAGMA de lectura (la única columna de su única fila). */
function pragma(db: Db, sql: string): unknown {
  return Object.values(db.prepare(sql).get() ?? {})[0];
}

/** Una base de SQLite que NO es del relayer, hecha con `node:sqlite` a pelo. */
function foreignDatabase(file: string, applicationId?: string): void {
  const raw = new DatabaseSync(file);
  raw.exec("CREATE TABLE ajena (x INTEGER)");
  raw.exec("INSERT INTO ajena (x) VALUES (7)");
  if (applicationId !== undefined) raw.exec(`PRAGMA application_id=${applicationId}`);
  raw.close();
}

describe("openDatabase — base nueva", () => {
  it("crea el archivo y su carpeta, lo marca como propio y aplica los ajustes de durabilidad", () => {
    const file = join(tmpDir(), "sub", "carpeta", "relayer.db");
    const db = closing(openDatabase(file));

    expect(existsSync(file)).toBe(true);
    expect(db.path).toBe(file);
    expect(db.readOnly).toBe(false);
    expect(db.isOpen).toBe(true);
    expect(db.inTransaction).toBe(false);

    expect(pragma(db, "PRAGMA journal_mode")).toBe("wal");
    expect(pragma(db, "PRAGMA synchronous")).toBe(2); // 2 = FULL
    expect(pragma(db, "PRAGMA foreign_keys")).toBe(1);
    expect(pragma(db, "PRAGMA trusted_schema")).toBe(0);
    expect(pragma(db, "PRAGMA secure_delete")).toBe(1);
    expect(pragma(db, "PRAGMA busy_timeout")).toBe(DEFAULT_BUSY_TIMEOUT_MS);
    expect(DEFAULT_BUSY_TIMEOUT_MS).toBe(5_000);

    // "RAIZ" en ASCII, tal como queda escrito en la cabecera del archivo.
    expect(APPLICATION_ID).toBe(1380010330);
    expect(Buffer.from("RAIZ", "ascii").readUInt32BE(0)).toBe(APPLICATION_ID);
    expect(pragma(db, "PRAGMA application_id")).toBe(APPLICATION_ID);
  });

  it("al reabrir conserva los datos y vuelve a aplicar los ajustes de la conexión", () => {
    const file = join(tmpDir(), "relayer.db");
    const first = openDatabase(file);
    first.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, s TEXT NOT NULL) STRICT");
    first.prepare("INSERT INTO t (s) VALUES (?)").run(["hola"]);
    first.close();
    expect(first.isOpen).toBe(false);
    first.close(); // cerrar dos veces no es un error

    const second = closing(openDatabase(file));
    expect(second.prepare("SELECT id, s FROM t").all()).toEqual([{ id: 1, s: "hola" }]);
    expect(pragma(second, "PRAGMA application_id")).toBe(APPLICATION_ID);
    expect(pragma(second, "PRAGMA journal_mode")).toBe("wal");
    // synchronous y foreign_keys son por conexión: no se heredan del archivo.
    expect(pragma(second, "PRAGMA synchronous")).toBe(2);
    expect(pragma(second, "PRAGMA foreign_keys")).toBe(1);
  });

  it("acepta un archivo vacío que ya existía (un arranque anterior que murió antes de marcarlo)", () => {
    const file = join(tmpDir(), "relayer.db");
    writeFileSync(file, "");
    const db = closing(openDatabase(file));
    expect(pragma(db, "PRAGMA application_id")).toBe(APPLICATION_ID);
  });

  it.skipIf(process.platform === "win32")("crea la base y su carpeta solo para el usuario del relayer (0600 y 0700)", () => {
    const dir = join(tmpDir(), "privada");
    const file = join(dir, "relayer.db");
    const db = closing(openDatabase(file));
    db.exec("CREATE TABLE t (x INTEGER) STRICT");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // El WAL hereda los permisos del archivo principal.
    expect(statSync(`${file}-wal`).mode & 0o777).toBe(0o600);
  });

  it("DB_OPEN_FAILED si la carpeta no se puede crear (hay un archivo en su lugar)", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "estorbo"), "no soy una carpeta");
    const e = expectDbError(() => openDatabase(join(dir, "estorbo", "relayer.db")), "DB_OPEN_FAILED");
    expect(e.message).toContain("relayer.db");
    expect(e.cause).toBeInstanceOf(Error);
  });
});

describe("openDatabase — archivos que no son del relayer", () => {
  it("rechaza un archivo que no es SQLite y no lo modifica", () => {
    const file = join(tmpDir(), "relayer.db");
    writeFileSync(file, "esto no es una base de datos, solo texto de relleno ".repeat(100));
    const before = sha(file);
    expectDbError(() => openDatabase(file), "DB_NOT_A_DATABASE");
    expectDbError(() => openDatabase(file, { readOnly: true }), "DB_NOT_A_DATABASE");
    expect(sha(file)).toBe(before);
  });

  it("rechaza una base de SQLite ajena (sin application_id) y no la modifica: ni WAL ni marca", () => {
    const file = join(tmpDir(), "ajena.db");
    foreignDatabase(file);
    const before = sha(file);
    const e = expectDbError(() => openDatabase(file), "DB_FOREIGN");
    expect(e.message).toContain("No se toca");
    expectDbError(() => openDatabase(file, { exclusive: true }), "DB_FOREIGN");
    expectDbError(() => openDatabase(file, { readOnly: true }), "DB_FOREIGN");
    expect(sha(file)).toBe(before);
    expect(existsSync(`${file}-wal`)).toBe(false);
  });

  it("rechaza una base con el application_id de otra aplicación", () => {
    const file = join(tmpDir(), "ajena.db");
    foreignDatabase(file, "42");
    const before = sha(file);
    expectDbError(() => openDatabase(file), "DB_FOREIGN");
    expect(sha(file)).toBe(before);
  });

  it("DB_CORRUPT si el archivo tiene cabecera de SQLite pero está cortado", () => {
    const dir = tmpDir();
    const good = join(dir, "buena.db");
    const db = openDatabase(good);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, s TEXT) STRICT");
    db.checkpoint();
    db.close();
    const cut = join(dir, "cortada.db");
    writeFileSync(cut, readFileSync(good).subarray(0, 100));
    const e = expectDbError(() => openDatabase(cut, { readOnly: true }), "DB_CORRUPT");
    expect(e.message).toContain("restaura un respaldo");
  });
});

describe("openDatabase — solo lectura", () => {
  it("no crea el archivo si no existe", () => {
    const file = join(tmpDir(), "no-existe.db");
    expectDbError(() => openDatabase(file, { readOnly: true }), "DB_OPEN_FAILED");
    expect(existsSync(file)).toBe(false);
  });

  it("rechaza un archivo vacío: en solo lectura no hay nada que marcar como propio", () => {
    const file = join(tmpDir(), "vacio.db");
    writeFileSync(file, "");
    expectDbError(() => openDatabase(file, { readOnly: true }), "DB_FOREIGN");
    expect(statSync(file).size).toBe(0);
  });

  it("lee pero no escribe", () => {
    const file = join(tmpDir(), "relayer.db");
    const rw = closing(openDatabase(file));
    rw.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, s TEXT NOT NULL) STRICT");
    rw.prepare("INSERT INTO t (s) VALUES (?)").run(["a"]);

    const ro = closing(openDatabase(file, { readOnly: true }));
    expect(ro.readOnly).toBe(true);
    expect(ro.prepare("SELECT s FROM t").all()).toEqual([{ s: "a" }]);
    expect(pragma(ro, "PRAGMA foreign_keys")).toBe(1);
    expect(pragma(ro, "PRAGMA trusted_schema")).toBe(0);
    let thrown: unknown;
    try {
      ro.prepare("INSERT INTO t (s) VALUES (?)").run(["b"]);
    } catch (e) {
      thrown = e;
    }
    expect(sqlitePrimaryCode(thrown)).toBe(8); // SQLITE_READONLY
    expect(rw.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: 1 });
  });
});

describe("openDatabase — exclusive (lo usa restore para saber si la base está en uso)", () => {
  it("DB_BUSY si otra conexión de este proceso la tiene abierta; pasa cuando la cierra", () => {
    const file = join(tmpDir(), "relayer.db");
    const server = closing(openDatabase(file));
    server.exec("CREATE TABLE t (x INTEGER) STRICT");

    const started = Date.now();
    const e = expectDbError(() => openDatabase(file, { exclusive: true }), "DB_BUSY");
    expect(e.message).toContain("en uso");
    // No espera los 5 s de una conexión normal: falla enseguida.
    expect(Date.now() - started).toBeLessThan(2_000);

    server.close();
    const alone = closing(openDatabase(file, { exclusive: true }));
    expect(alone.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: 0 });
    // Y mientras ella está, nadie más entra.
    expectDbError(() => openDatabase(file, { busyTimeoutMs: 0 }), "DB_BUSY");
  });

  it("DB_BUSY si OTRO PROCESO la tiene abierta y ociosa; pasa cuando ese proceso la cierra", async () => {
    const file = join(tmpDir(), "relayer.db");
    const holder = await startHolder(file);
    expectDbError(() => openDatabase(file, { exclusive: true }), "DB_BUSY");
    await holder.close();
    const db = closing(openDatabase(file, { exclusive: true }));
    expect(db.isOpen).toBe(true);
  });

  it("lo confirmado sobrevive a un SIGKILL del proceso que lo escribió, y la base queda libre", async () => {
    const file = join(tmpDir(), "relayer.db");
    const holder = await startHolder(file, 25);
    await holder.kill();

    const db = closing(openDatabase(file, { exclusive: true }));
    expect(db.prepare("SELECT count(*) AS n, sum(count) AS total FROM quota_windows").get()).toEqual({ n: 25, total: 300 });
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  });
});

describe("sentencias preparadas", () => {
  function table(): Db {
    const db = closing(openDatabase(join(tmpDir(), "relayer.db")));
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER NOT NULL, s TEXT, b BLOB) STRICT");
    return db;
  }

  it("parámetros posicionales y con nombre; run devuelve cambios e id", () => {
    const db = table();
    const insert = db.prepare("INSERT INTO t (n, s, b) VALUES (?, ?, ?)");
    expect(insert.run([1, "uno", null])).toEqual({ changes: 1, lastInsertRowid: 1 });
    expect(db.prepare("INSERT INTO t (n, s) VALUES (:n, :s)").run({ n: 2, s: "dos" })).toEqual({
      changes: 1,
      lastInsertRowid: 2,
    });
    expect(db.prepare("UPDATE t SET s = 'x'").run()).toEqual({ changes: 2, lastInsertRowid: 2 });

    expect(db.prepare("SELECT id, n FROM t WHERE n = ?").get([2])).toEqual({ id: 2, n: 2 });
    expect(db.prepare("SELECT id FROM t WHERE n = :n").get({ n: 1 })).toEqual({ id: 1 });
    expect(db.prepare("SELECT id FROM t WHERE n = ?").get([99])).toBeUndefined();
    expect(db.prepare("SELECT count(*) AS total FROM t").get()).toEqual({ total: 2 });
    expect(db.prepare("SELECT n FROM t ORDER BY n").all()).toEqual([{ n: 1 }, { n: 2 }]);
    expect(db.prepare("SELECT n FROM t WHERE n > ? ORDER BY n").all([1])).toEqual([{ n: 2 }]);
    expect(db.prepare("SELECT n FROM t WHERE n > :min ORDER BY n").all({ min: 0 })).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("las filas son objetos normales; los BLOB van y vuelven como bytes; los enteros grandes, exactos", () => {
    const db = table();
    const bytes = new Uint8Array([0, 1, 2, 254, 255]);
    db.prepare("INSERT INTO t (n, s, b) VALUES (?, ?, ?)").run([1_796_126_400_000, "ñandú 🌱", bytes]);
    db.prepare("INSERT INTO t (n) VALUES (?)").run([2n ** 40n]);

    const row = db.prepare<{ n: number; s: string; b: Uint8Array }>("SELECT n, s, b FROM t WHERE id = 1").get();
    expect(row).toBeDefined();
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(row?.n).toBe(1_796_126_400_000);
    expect(row?.s).toBe("ñandú 🌱");
    expect(Buffer.from(row?.b ?? []).toString("hex")).toBe("000102feff");
    expect(db.prepare("SELECT n FROM t WHERE id = 2").get()).toEqual({ n: 1_099_511_627_776 });
  });

  it("reutiliza la sentencia cuando el texto es el mismo, sin mezclar resultados", () => {
    const db = table();
    const sql = "INSERT INTO t (n) VALUES (?)";
    db.prepare(sql).run([10]);
    db.prepare(sql).run([20]);
    const select = "SELECT n FROM t WHERE n >= ? ORDER BY n";
    expect(db.prepare(select).all([15])).toEqual([{ n: 20 }]);
    expect(db.prepare(select).all([0])).toEqual([{ n: 10 }, { n: 20 }]);
  });

  it("un parámetro con nombre que la sentencia no tiene es un error, no se ignora", () => {
    const db = table();
    expect(() => db.prepare("INSERT INTO t (n) VALUES (:n)").run({ n: 1, sobra: 2 })).toThrow();
    expect(db.prepare("SELECT count(*) AS total FROM t").get()).toEqual({ total: 0 });
  });

  it("STRICT: SQLite rechaza un valor del tipo equivocado en vez de convertirlo", () => {
    const db = table();
    expect(() => db.prepare("INSERT INTO t (n) VALUES (?)").run(["no soy un entero"])).toThrow(/cannot store TEXT value in INTEGER column/);
  });
});

describe("checkpoint", () => {
  it("pasa el WAL al archivo principal y lo deja vacío", () => {
    const file = join(tmpDir(), "relayer.db");
    const db = closing(openDatabase(file));
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, s TEXT) STRICT");
    const insert = db.prepare("INSERT INTO t (s) VALUES (?)");
    for (let i = 0; i < 50; i++) insert.run([`fila ${i}`]);
    expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);

    db.checkpoint();
    expect(statSync(`${file}-wal`).size).toBe(0);
    expect(db.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: 50 });
  });

  it("DB_BUSY si otra conexión está a mitad de una lectura", () => {
    const file = join(tmpDir(), "relayer.db");
    const writer = closing(openDatabase(file, { busyTimeoutMs: 0 }));
    writer.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, s TEXT) STRICT");
    writer.prepare("INSERT INTO t (s) VALUES (?)").run(["a"]);

    const reader = closing(openDatabase(file));
    reader.exec("BEGIN");
    expect(reader.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: 1 });
    writer.prepare("INSERT INTO t (s) VALUES (?)").run(["b"]);

    expectDbError(() => writer.checkpoint(), "DB_BUSY");
    reader.exec("COMMIT");
    writer.checkpoint();
    expect(statSync(`${file}-wal`).size).toBe(0);
  });
});

describe("requireWal", () => {
  it("acepta wal y rechaza cualquier otro modo con un mensaje que dice qué hacer", () => {
    expect(() => requireWal("wal", "/data/relayer.db")).not.toThrow();
    for (const mode of ["delete", "memory", undefined]) {
      const e = expectDbError(() => requireWal(mode, "/data/relayer.db"), "DB_NO_WAL");
      expect(e.message).toContain("/data/relayer.db");
      expect(e.message).toContain("sistema de archivos local");
    }
  });
});

describe("errores y ruta por defecto", () => {
  it("isDbError y sqlitePrimaryCode distinguen los errores propios de los ajenos", () => {
    expect(isDbError(new DbError("DB_BUSY", "x"))).toBe(true);
    expect(isDbError(new Error("x"))).toBe(false);
    expect(sqlitePrimaryCode(new Error("x"))).toBeUndefined();
    expect(sqlitePrimaryCode(null)).toBeUndefined();
    expect(sqlitePrimaryCode("texto")).toBeUndefined();
    // Código extendido 261 = SQLITE_BUSY_RECOVERY: el primario es 5.
    expect(sqlitePrimaryCode({ errcode: 261 })).toBe(5);
  });

  it("DATABASE_PATH vacío o ausente vale la ruta por defecto", () => {
    expect(DEFAULT_DATABASE_PATH).toBe("./data/relayer.db");
    expect(resolveDatabasePath(undefined)).toBe(DEFAULT_DATABASE_PATH);
    expect(resolveDatabasePath("")).toBe(DEFAULT_DATABASE_PATH);
    expect(resolveDatabasePath("   ")).toBe(DEFAULT_DATABASE_PATH);
    expect(resolveDatabasePath(" /data/relayer.db ")).toBe("/data/relayer.db");
  });
});
