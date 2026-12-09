import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  checksumPathOf,
  createBackup,
  fileStamp,
  fsyncDir,
  readChecksumFile,
  removeQuietly,
  sha256File,
} from "../../src/db/backup.js";
import { type Migration, inspectSchema, migrate } from "../../src/db/migrate.js";
import { MIGRATIONS } from "../../src/db/migrations/index.js";
import { type Db, openDatabase } from "../../src/db/open.js";
import { restoreBackup } from "../../src/db/restore.js";
import { transaction } from "../../src/db/tx.js";
import { expectDbError } from "../helpers/expect.js";
import {
  FIXTURE_FILE,
  FIXTURE_ROWS,
  FIXTURE_SHA256,
  FIXTURE_T0,
  buildFixtureDatabase,
  insertFixtureRows,
  readFixtureTables,
} from "../helpers/fixture.js";
import { startHolder } from "../helpers/process.js";
import { closing, tmpDir } from "../helpers/tmp.js";

const T0 = 1_796_126_400_000;

const next: Migration = {
  version: MIGRATIONS.length + 1,
  name: "de_prueba",
  sql: "CREATE TABLE notas (id INTEGER PRIMARY KEY, texto TEXT NOT NULL) STRICT;",
};
const WITH_NEXT: readonly Migration[] = [...MIGRATIONS, next];

/** Copia la instantánea versionada (y su checksum) a una carpeta temporal: el test nunca toca el original. */
function fixtureCopy(dir: string): string {
  const file = join(dir, basename(FIXTURE_FILE));
  copyFileSync(FIXTURE_FILE, file);
  copyFileSync(checksumPathOf(FIXTURE_FILE), checksumPathOf(file));
  return file;
}

/**
 * Una base AL DÍA con las filas de la instantánea, y un respaldo suyo recién
 * hecho. La receta de la instantánea se queda en la versión 1 del esquema; aquí
 * se sube a la versión de este código, que es el caso corriente de un respaldo.
 */
function sourceWithBackup(dir: string): { db: Db; snapshot: string } {
  const db = closing(buildFixtureDatabase(dir));
  migrate(db, { now: () => T0, snapshot: false });
  const snapshot = join(dir, "respaldo.snapshot");
  createBackup(db, snapshot);
  return { db, snapshot };
}

/** Escribe un `.sha256` que SÍ coincide con el contenido actual del archivo. */
function resealChecksum(file: string): void {
  writeFileSync(checksumPathOf(file), `${sha256File(file)}  ${basename(file)}\n`);
}

/** Lo que queda en la carpeta, sin contar los archivos auxiliares de SQLite. */
const listing = (dir: string): string[] =>
  readdirSync(dir)
    .filter((f) => !f.endsWith("-wal") && !f.endsWith("-shm"))
    .sort();

describe("respaldo", () => {
  it("escribe una instantánea de un solo archivo y su .sha256 en formato sha256sum", () => {
    const dir = tmpDir();
    const db = closing(buildFixtureDatabase(dir));
    const dest = join(dir, "copias", "relayer-2026-12-01.snapshot");

    const info = createBackup(db, dest);
    expect(info.path).toBe(dest);
    expect(info.checksumPath).toBe(`${dest}.sha256`);
    expect(info.bytes).toBe(statSync(dest).size);
    expect(info.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256File(dest)).toBe(info.sha256);
    expect(readFileSync(`${dest}.sha256`, "utf8")).toBe(`${info.sha256}  relayer-2026-12-01.snapshot\n`);
    expect(readChecksumFile(dest)).toBe(info.sha256);
    // Un solo archivo: sin -wal ni -shm al lado.
    expect(readdirSync(dirname(dest)).sort()).toEqual(["relayer-2026-12-01.snapshot", "relayer-2026-12-01.snapshot.sha256"]);

    const copy = closing(openDatabase(dest, { readOnly: true }));
    expect(readFixtureTables(copy)).toEqual(FIXTURE_ROWS);
    expect(copy.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  });

  it("con el relayer escribiendo, la instantánea trae lo confirmado y nada de lo que está a medias", () => {
    const dir = tmpDir();
    const server = closing(buildFixtureDatabase(dir));
    const cli = closing(openDatabase(server.path, { readOnly: true }));
    const dest = join(dir, "en-caliente.snapshot");

    transaction(server, () => {
      server
        .prepare("INSERT INTO quota_windows (bucket, key, window_start, window_end, count) VALUES ('a-medias', 'k', 0, 1, 1)")
        .run();
      // El respaldo corre desde otra conexión mientras esta transacción sigue abierta.
      createBackup(cli, dest);
    });

    const copy = closing(openDatabase(dest, { readOnly: true }));
    expect(readFixtureTables(copy)).toEqual(FIXTURE_ROWS);
    // La base viva sí tiene ya la fila nueva.
    expect(server.prepare("SELECT count(*) AS n FROM quota_windows WHERE bucket = 'a-medias'").get()).toEqual({ n: 1 });
  });

  it("nunca sobrescribe: ni una instantánea ni un checksum que ya existan", () => {
    const dir = tmpDir();
    const db = closing(buildFixtureDatabase(dir));
    const dest = join(dir, "respaldo.snapshot");
    writeFileSync(dest, "algo que ya estaba");
    expect(expectDbError(() => createBackup(db, dest), "BACKUP_EXISTS").message).toContain("nunca sobrescribe");
    expect(readFileSync(dest, "utf8")).toBe("algo que ya estaba");
    // Tampoco deja un checksum suelto para un archivo que no es suyo.
    expect(existsSync(checksumPathOf(dest))).toBe(false);

    const other = join(dir, "otro.snapshot");
    writeFileSync(checksumPathOf(other), "un checksum huérfano");
    expectDbError(() => createBackup(db, other), "BACKUP_EXISTS");
    expect(existsSync(other)).toBe(false);
    expect(readFileSync(checksumPathOf(other), "utf8")).toBe("un checksum huérfano");
  });

  it("no corre dentro de una transacción", () => {
    const dir = tmpDir();
    const db = closing(buildFixtureDatabase(dir));
    const dest = join(dir, "respaldo.snapshot");
    expectDbError(() => transaction(db, () => createBackup(db, dest)), "TX_MISUSE");
    expect(existsSync(dest)).toBe(false);
  });

  it("si no puede escribir, falla con BACKUP_FAILED y no deja nada a medias", () => {
    const dir = tmpDir();
    const db = closing(buildFixtureDatabase(dir));
    writeFileSync(join(dir, "estorbo"), "no soy una carpeta");
    const dest = join(dir, "estorbo", "respaldo.snapshot");
    const e = expectDbError(() => createBackup(db, dest), "BACKUP_FAILED");
    expect(e.message).toContain("respaldo.snapshot");
    expect(listing(dir)).toEqual(["estorbo", "fixture-source.db"]);
    expect(readFileSync(join(dir, "estorbo"), "utf8")).toBe("no soy una carpeta");
  });

  it("la limpieza tras un fallo nunca lanza: no puede tapar el error que la provocó", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "estorbo"), "no soy una carpeta");
    // En Linux borrar algo que cuelga de un archivo da ENOTDIR, que `force` no perdona.
    expect(() => removeQuietly(join(dir, "estorbo", "a-medias.snapshot"))).not.toThrow();
    expect(() => removeQuietly(join(dir, "no-existe"))).not.toThrow();
    expect(() => fsyncDir(join(dir, "no-existe"))).not.toThrow();
    expect(() => fsyncDir(dir)).not.toThrow();
    expect(listing(dir)).toEqual(["estorbo"]);
  });

  it.skipIf(process.platform === "win32")("la instantánea y su checksum quedan solo para el usuario del relayer (0600)", () => {
    const dir = tmpDir();
    const { snapshot } = sourceWithBackup(dir);
    expect(statSync(snapshot).mode & 0o777).toBe(0o600);
    expect(statSync(checksumPathOf(snapshot)).mode & 0o777).toBe(0o600);
  });

  it("fileStamp da un nombre de archivo ordenable y sin caracteres raros", () => {
    expect(fileStamp(Date.UTC(2026, 11, 8, 21, 30, 45, 123))).toBe("20261208T213045123Z");
  });
});

describe("restauración", () => {
  it("[TM-DUR-04] la instantánea conocida verifica su checksum y deja las filas exactas esperadas", () => {
    // El archivo versionado es el que se fijó: mismo SHA-256 aquí, en su .sha256 y en sus bytes.
    expect(sha256File(FIXTURE_FILE)).toBe(FIXTURE_SHA256);
    expect(readChecksumFile(FIXTURE_FILE)).toBe(FIXTURE_SHA256);

    const dir = tmpDir();
    const snapshot = fixtureCopy(join(dir));
    const dest = join(dir, "restaurada", "relayer.db");

    const result = restoreBackup(snapshot, dest, { now: () => T0 });
    expect(result).toEqual({
      path: dest,
      sha256: FIXTURE_SHA256,
      fromVersion: 1,
      toVersion: MIGRATIONS.length,
      replaced: null,
      setAside: null,
    });

    const db = closing(openDatabase(dest));
    expect(readFixtureTables(db)).toEqual(FIXTURE_ROWS);
    expect(inspectSchema(db).state).toBe("current");
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    // La fila de la migración 1 conserva la fecha en que se aplicó en la base original.
    expect(db.prepare("SELECT applied_at FROM schema_migrations WHERE version = 1").get()).toEqual({ applied_at: FIXTURE_T0 });
    // El contador de ids también viaja: la siguiente tarea no reutiliza un id.
    const id = db
      .prepare(
        "INSERT INTO jobs (kind, scope, request_hash, payload, state, created_at, updated_at, expires_at) VALUES ('faucet', 'faucet', 'h', '{}', 'accepted', 1, 1, 2)",
      )
      .run().lastInsertRowid;
    expect(id).toBe(FIXTURE_ROWS.jobs.length + 1);

    // La instantánea original no se modifica y no queda ningún temporal.
    expect(sha256File(snapshot)).toBe(FIXTURE_SHA256);
    expect(listing(dirname(dest))).toEqual(["relayer.db"]);
  });

  it("[TM-DUR-04] la instantánea versionada es exactamente lo que produce su receta", () => {
    // Se compara el contenido (esquema y filas), no los bytes: los bytes llevan la
    // versión de SQLite que escribió el archivo y cambiarían al actualizar Node.
    const dir = tmpDir();
    const recipe = closing(buildFixtureDatabase(dir));
    const versioned = closing(openDatabase(fixtureCopy(dir), { readOnly: true }));
    const schema = "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name";
    expect(versioned.prepare(schema).all()).toEqual(recipe.prepare(schema).all());
    expect(readFixtureTables(versioned)).toEqual(readFixtureTables(recipe));
    const migrations = "SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version";
    expect(versioned.prepare(migrations).all()).toEqual(recipe.prepare(migrations).all());
    expect(versioned.prepare("PRAGMA application_id").get()).toEqual(recipe.prepare("PRAGMA application_id").get());
  });

  it("[TM-DUR-04] respaldo y restauración de ida y vuelta sobre una base con datos que se sustituye", () => {
    const dir = tmpDir();
    const { snapshot } = sourceWithBackup(dir);

    // El destino ya existe, con otras filas: quedan guardadas antes de sustituirlo.
    const dest = join(dir, "destino", "relayer.db");
    const old = openDatabase(dest);
    migrate(old, { now: () => T0 });
    old.prepare("INSERT INTO quota_windows (bucket, key, window_start, window_end, count) VALUES ('viejo', 'k', 0, 1, 99)").run();
    old.close();

    const when = T0 + 60_000;
    const result = restoreBackup(snapshot, dest, { now: () => when });
    expect(result.fromVersion).toBe(MIGRATIONS.length);
    expect(result.toVersion).toBe(MIGRATIONS.length);
    expect(result.replaced?.path).toBe(`${dest}.pre-restore-${fileStamp(when)}`);

    const restored = closing(openDatabase(dest));
    expect(readFixtureTables(restored)).toEqual(FIXTURE_ROWS);

    const replaced = closing(openDatabase(result.replaced!.path, { readOnly: true }));
    expect(replaced.prepare("SELECT bucket, count FROM quota_windows").all()).toEqual([{ bucket: "viejo", count: 99 }]);
    expect(sha256File(result.replaced!.path)).toBe(readChecksumFile(result.replaced!.path));
    expect(listing(dirname(dest))).toEqual([
      "relayer.db",
      `relayer.db.pre-restore-${fileStamp(when)}`,
      `relayer.db.pre-restore-${fileStamp(when)}.sha256`,
    ]);
  });

  it("una instantánea de una versión anterior se migra al restaurarla, con sus filas", () => {
    const dir = tmpDir();
    const { snapshot } = sourceWithBackup(dir);
    const dest = join(dir, "relayer.db");

    const result = restoreBackup(snapshot, dest, { migrations: WITH_NEXT, now: () => T0 });
    expect(result.fromVersion).toBe(MIGRATIONS.length);
    expect(result.toVersion).toBe(next.version);

    const db = closing(openDatabase(dest));
    expect(inspectSchema(db, WITH_NEXT).state).toBe("current");
    expect(readFixtureTables(db)).toEqual(FIXTURE_ROWS);
    db.prepare("INSERT INTO notas (texto) VALUES (?)").run(["la tabla nueva existe"]);
    // Migrar la copia no saca instantánea previa: el respaldo es el archivo original, intacto.
    expect(listing(dir).filter((f) => f.includes("pre-migrate"))).toEqual([]);
    expect(sha256File(snapshot)).toBe(readChecksumFile(snapshot));
  });

  it("una base del relayer que SQLite ya no reconoce como base (el tamaño de página pisado) se aparta como cualquier base dañada", () => {
    const dir = tmpDir();
    const { snapshot } = sourceWithBackup(dir);
    const dest = join(dir, "destino", "relayer.db");
    const old = openDatabase(dest);
    migrate(old, { now: () => T0 });
    old.close();
    // 3 no es un tamaño de página posible; la firma de SQLite y la marca del relayer siguen en su sitio.
    const bytes = readFileSync(dest);
    bytes.writeUInt16BE(3, 16);
    writeFileSync(dest, bytes);
    const before = sha256File(dest);

    const result = restoreBackup(snapshot, dest, { now: () => T0 });
    expect(result).toMatchObject({ replaced: null, setAside: `${dest}.damaged-${fileStamp(T0)}` });
    expect(sha256File(result.setAside ?? "")).toBe(before);
    expect(readFixtureTables(closing(openDatabase(dest)))).toEqual(FIXTURE_ROWS);
  });

  it("acepta un .sha256 con el hexadecimal solo y en mayúsculas", () => {
    const dir = tmpDir();
    const { snapshot } = sourceWithBackup(dir);
    writeFileSync(checksumPathOf(snapshot), sha256File(snapshot).toUpperCase());
    const result = restoreBackup(snapshot, join(dir, "relayer.db"));
    expect(result.sha256).toBe(sha256File(snapshot));
  });
});

describe("restauración — lo que se rechaza, sin tocar el destino", () => {
  /** Destino con datos propios, para comprobar después que nadie lo tocó. */
  function existingDestination(dir: string): { dest: string; assertUntouched: () => void } {
    const dest = join(dir, "destino", "relayer.db");
    const db = openDatabase(dest);
    migrate(db, { now: () => T0 });
    db.prepare("INSERT INTO quota_windows (bucket, key, window_start, window_end, count) VALUES ('intacto', 'k', 0, 1, 5)").run();
    db.checkpoint();
    db.close();
    const before = sha256File(dest);
    return {
      dest,
      assertUntouched: () => {
        expect(sha256File(dest)).toBe(before);
        // Ni temporales ni instantáneas "pre-restore": no se llegó a sustituir nada.
        expect(listing(dirname(dest))).toEqual(["relayer.db"]);
        const check = openDatabase(dest);
        try {
          expect(check.prepare("SELECT bucket, count FROM quota_windows").all()).toEqual([{ bucket: "intacto", count: 5 }]);
        } finally {
          check.close();
        }
      },
    };
  }

  it("no existe la instantánea", () => {
    const dir = tmpDir();
    const { dest, assertUntouched } = existingDestination(dir);
    expect(expectDbError(() => restoreBackup(join(dir, "no-existe.snapshot"), dest), "SNAPSHOT_UNREADABLE").message).toContain("No existe");
    assertUntouched();
  });

  it("la instantánea no se puede copiar (es una carpeta)", () => {
    const dir = tmpDir();
    const { dest, assertUntouched } = existingDestination(dir);
    const folder = join(dir, "carpeta.snapshot");
    mkdirSync(folder);
    writeFileSync(checksumPathOf(folder), "a".repeat(64));
    expect(expectDbError(() => restoreBackup(folder, dest), "SNAPSHOT_UNREADABLE").message).toContain("No se pudo copiar");
    assertUntouched();
  });

  it("falta el .sha256: una instantánea no se restaura sin su checksum", () => {
    const dir = tmpDir();
    const { dest, assertUntouched } = existingDestination(dir);
    const snapshot = join(dir, "sin-checksum.snapshot");
    copyFileSync(FIXTURE_FILE, snapshot);
    expect(expectDbError(() => restoreBackup(snapshot, dest), "CHECKSUM_MISSING").message).toContain("sin-checksum.snapshot.sha256");
    assertUntouched();
  });

  it("el .sha256 no trae un SHA-256, o no se puede leer", () => {
    const dir = tmpDir();
    const { dest, assertUntouched } = existingDestination(dir);
    const snapshot = join(dir, "a.snapshot");
    copyFileSync(FIXTURE_FILE, snapshot);
    for (const bad of ["", "no-es-hexadecimal", "abc123", `${"g".repeat(64)}  a.snapshot`]) {
      writeFileSync(checksumPathOf(snapshot), bad);
      expectDbError(() => restoreBackup(snapshot, dest), "CHECKSUM_MALFORMED");
    }
    const other = join(dir, "b.snapshot");
    copyFileSync(FIXTURE_FILE, other);
    mkdirSync(checksumPathOf(other));
    expectDbError(() => restoreBackup(other, dest), "SNAPSHOT_UNREADABLE");
    assertUntouched();
  });

  it("el contenido no coincide con el checksum: un solo byte cambiado que SQLite no notaría", () => {
    const dir = tmpDir();
    const { dest, assertUntouched } = existingDestination(dir);
    const snapshot = fixtureCopy(dir);
    // Se cambia una letra dentro de un texto guardado que no está en ningún índice.
    // Para SQLite la base sigue siendo válida (no hay checksum por página), pero ya
    // no es la que se respaldó: solo el SHA-256 lo nota.
    const bytes = readFileSync(snapshot);
    const at = bytes.indexOf(Buffer.from("resultado inventado 1", "utf8"));
    expect(at).toBeGreaterThan(0);
    bytes[at] = "R".charCodeAt(0);
    writeFileSync(snapshot, bytes);
    const raw = new DatabaseSync(snapshot, { readOnly: true });
    try {
      expect(raw.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      expect(raw.prepare("SELECT tx_result FROM job_attempts WHERE job_id = 1").get()).toEqual({ tx_result: "Resultado inventado 1" });
    } finally {
      raw.close();
    }

    const e = expectDbError(() => restoreBackup(snapshot, dest), "CHECKSUM_MISMATCH");
    expect(e.message).toContain("No se restaura");
    assertUntouched();
  });

  it("el archivo no es una base de datos, aunque su checksum coincida", () => {
    const dir = tmpDir();
    const { dest, assertUntouched } = existingDestination(dir);
    const snapshot = join(dir, "texto.snapshot");
    writeFileSync(snapshot, "esto no es una base de datos ".repeat(200));
    resealChecksum(snapshot);
    expectDbError(() => restoreBackup(snapshot, dest), "DB_NOT_A_DATABASE");
    assertUntouched();
  });

  it("es una base de SQLite de otra aplicación, aunque su checksum coincida", () => {
    const dir = tmpDir();
    const { dest, assertUntouched } = existingDestination(dir);
    const snapshot = join(dir, "ajena.snapshot");
    const raw = new DatabaseSync(snapshot);
    raw.exec("CREATE TABLE ajena (x INTEGER)");
    raw.close();
    resealChecksum(snapshot);
    expectDbError(() => restoreBackup(snapshot, dest), "DB_FOREIGN");
    assertUntouched();
  });

  it("la instantánea está dañada (cortada, con una página destrozada o con un índice que no cuadra)", () => {
    const dir = tmpDir();
    const { dest, assertUntouched } = existingDestination(dir);
    const good = readFileSync(FIXTURE_FILE);
    const pageSize = good.readUInt16BE(16);

    const cut = join(dir, "cortada.snapshot");
    writeFileSync(cut, good.subarray(0, 100));
    resealChecksum(cut);
    expect(expectDbError(() => restoreBackup(cut, dest), "SNAPSHOT_CORRUPT").message).toContain("dañada");

    const smashed = join(dir, "destrozada.snapshot");
    const bytes = Buffer.from(good);
    bytes.fill(0xff, pageSize, pageSize * 2);
    writeFileSync(smashed, bytes);
    resealChecksum(smashed);
    expectDbError(() => restoreBackup(smashed, dest), "SNAPSHOT_CORRUPT");

    // Tabla e índice dejan de coincidir: integrity_check lo reporta fila por fila.
    const skewed = join(dir, "descuadrada.snapshot");
    const twisted = Buffer.from(good);
    const at = twisted.indexOf(Buffer.from("llave-de-prueba-0001", "utf8"));
    expect(at).toBeGreaterThan(0);
    twisted.write("zzzzz", at, "utf8");
    writeFileSync(skewed, twisted);
    resealChecksum(skewed);
    expect(expectDbError(() => restoreBackup(skewed, dest), "SNAPSHOT_CORRUPT").message).toContain("integridad");
    assertUntouched();
  });

  it("la instantánea tiene filas que apuntan a filas que no existen", () => {
    const dir = tmpDir();
    const { dest, assertUntouched } = existingDestination(dir);
    const db = buildFixtureDatabase(dir);
    db.exec("PRAGMA foreign_keys=OFF");
    db.prepare(
      "INSERT INTO job_attempts (job_id, n, tx_hash, envelope_xdr, source_sequence, max_time, state, created_at, updated_at) VALUES (999, 1, 'huerfano', 'x', '1', 1, 'success', 1, 1)",
    ).run();
    const snapshot = join(dir, "huerfana.snapshot");
    createBackup(db, snapshot);
    db.close();
    expect(expectDbError(() => restoreBackup(snapshot, dest), "SNAPSHOT_CORRUPT").message).toContain("apuntan a filas que no existen");
    assertUntouched();
  });

  it("la instantánea es de un esquema más nuevo que este código, o tiene una migración alterada", () => {
    const dir = tmpDir();
    const { dest, assertUntouched } = existingDestination(dir);

    const newer = closing(openDatabase(join(dir, "nueva.db")));
    migrate(newer, { migrations: WITH_NEXT, now: () => T0 });
    const ahead = join(dir, "adelantada.snapshot");
    createBackup(newer, ahead);
    expectDbError(() => restoreBackup(ahead, dest), "SCHEMA_AHEAD");

    const tampered = closing(buildFixtureDatabase(dir));
    tampered.prepare("UPDATE schema_migrations SET checksum = ? WHERE version = 1").run(["f".repeat(64)]);
    const altered = join(dir, "alterada.snapshot");
    createBackup(tampered, altered);
    expectDbError(() => restoreBackup(altered, dest), "SCHEMA_MISMATCH");
    assertUntouched();
  });

  it("el destino cuelga de algo que no es una carpeta", () => {
    const dir = tmpDir();
    const { snapshot } = sourceWithBackup(dir);
    writeFileSync(join(dir, "estorbo"), "no soy una carpeta");
    const e = expectDbError(() => restoreBackup(snapshot, join(dir, "estorbo", "relayer.db")), "RESTORE_FAILED");
    expect(e.message).toContain("No se pudo preparar la carpeta");
    expect(readFileSync(join(dir, "estorbo"), "utf8")).toBe("no soy una carpeta");
    expect(listing(dir).filter((f) => f.includes(".restore-"))).toEqual([]);
  });

  it("la instantánea y el destino son el mismo archivo, también a través de un enlace", () => {
    const dir = tmpDir();
    const snapshot = fixtureCopy(dir);
    const link = join(dir, "enlace.db");
    linkSync(snapshot, link);
    for (const dest of [snapshot, link]) {
      const e = expectDbError(() => restoreBackup(snapshot, dest), "RESTORE_FAILED");
      expect(e.message).toContain("son el mismo archivo");
    }
    // La instantánea sigue siendo la que era: su checksum todavía coincide.
    expect(sha256File(snapshot)).toBe(FIXTURE_SHA256);
    expect(listing(dir)).toEqual(["enlace.db", basename(snapshot), basename(checksumPathOf(snapshot))].sort());
  });

  it("si algo falla después de verificar la instantánea, el destino no se sustituye y no quedan temporales", () => {
    const dir = tmpDir();
    const { dest, assertUntouched } = existingDestination(dir);
    const { snapshot } = sourceWithBackup(dir);
    // El reloj nombra la instantánea de lo que había en el destino: es el último
    // paso antes del renombrado. Un fallo ahí no es de la base de datos.
    const brokenClock = (): number => {
      throw new Error("reloj roto");
    };
    const e = expectDbError(() => restoreBackup(snapshot, dest, { now: brokenClock }), "RESTORE_FAILED");
    expect(e.message).toContain("reloj roto");
    expect(e.message).toContain("no se sustituyó");
    assertUntouched();

    // Con una instantánea de una versión anterior el fallo llega antes, al
    // migrar la copia: tampoco se toca el destino.
    const older = fixtureCopy(dir);
    const migrating = expectDbError(() => restoreBackup(older, dest, { now: brokenClock }), "MIGRATION_FAILED");
    expect(migrating.message).toContain("reloj roto");
    assertUntouched();
  });

  it("el destino está en uso por otra conexión de este proceso", () => {
    const dir = tmpDir();
    const { snapshot } = sourceWithBackup(dir);
    const dest = join(dir, "destino", "relayer.db");
    const server = closing(openDatabase(dest));
    migrate(server, { now: () => T0 });
    server.prepare("INSERT INTO quota_windows (bucket, key, window_start, window_end, count) VALUES ('vivo', 'k', 0, 1, 1)").run();
    // Con lo confirmado ya en el archivo principal, su cabecera dice que es del
    // relayer: lo que lo salva de que lo aparten como dañado es que el bloqueo
    // no se tome por daño, no que la cabecera aún no lo diga.
    server.checkpoint();

    const e = expectDbError(() => restoreBackup(snapshot, dest), "DB_BUSY");
    expect(e.message).toContain("detenlo antes de continuar");
    // El relayer sigue con su base, y no queda ningún temporal.
    expect(server.prepare("SELECT bucket FROM quota_windows").all()).toEqual([{ bucket: "vivo" }]);
    expect(listing(dirname(dest))).toEqual(["relayer.db"]);

    // Con el relayer detenido, la misma orden funciona.
    server.close();
    expect(restoreBackup(snapshot, dest, { now: () => T0 }).replaced).not.toBeNull();
  });

  it("el destino está en uso por OTRO PROCESO", async () => {
    const dir = tmpDir();
    const { snapshot } = sourceWithBackup(dir);
    const dest = join(dir, "destino", "relayer.db");
    // Con las filas ya en el archivo principal, como en el test anterior.
    const holder = await startHolder(dest, 3, { checkpoint: true });

    expectDbError(() => restoreBackup(snapshot, dest), "DB_BUSY");
    expect(listing(dirname(dest))).toEqual(["relayer.db"]);

    await holder.close();
    const result = restoreBackup(snapshot, dest, { now: () => T0 });
    expect(result.replaced).not.toBeNull();
    const db = closing(openDatabase(dest));
    expect(readFixtureTables(db)).toEqual(FIXTURE_ROWS);
  });

  it("el destino existe y no es una base del relayer: no se sobrescribe", () => {
    const dir = tmpDir();
    const { snapshot } = sourceWithBackup(dir);

    const text = join(dir, "notas.txt");
    writeFileSync(text, "apuntes que no son una base de datos ".repeat(50));
    const textBefore = sha256File(text);
    expectDbError(() => restoreBackup(snapshot, text), "DB_NOT_A_DATABASE");
    expect(sha256File(text)).toBe(textBefore);

    const foreign = join(dir, "ajena.db");
    const raw = new DatabaseSync(foreign);
    raw.exec("CREATE TABLE ajena (x INTEGER)");
    raw.close();
    const foreignBefore = sha256File(foreign);
    expectDbError(() => restoreBackup(snapshot, foreign), "DB_FOREIGN");
    expect(sha256File(foreign)).toBe(foreignBefore);
    expect(listing(dir).filter((f) => f.includes(".restore-"))).toEqual([]);
  });

  it("una base dañada que no se sabe si es del relayer no se aparta ni se toca", () => {
    const dir = tmpDir();
    const { snapshot } = sourceWithBackup(dir);
    const relayerDatabase = (file: string): string => {
      const db = openDatabase(file);
      migrate(db, { now: () => T0 });
      db.close();
      return file;
    };

    // De otra aplicación, con la primera página pisada: SQLite no la lee y su cabecera no es la del relayer.
    const foreign = join(dir, "ajena", "otra.db");
    mkdirSync(dirname(foreign));
    const raw = new DatabaseSync(foreign);
    raw.exec("CREATE TABLE ajena (x INTEGER)");
    raw.close();
    const foreignBytes = readFileSync(foreign);
    writeFileSync(foreign, foreignBytes.fill(0xff, 100, foreignBytes.readUInt16BE(16)));

    // Del relayer, con la cabecera pisada: ya no dice ni que sea de SQLite.
    const headless = relayerDatabase(join(dir, "sin-cabecera", "relayer.db"));
    const headlessBytes = readFileSync(headless);
    headlessBytes.write("XQLite", 0, "latin1");
    writeFileSync(headless, headlessBytes);

    // Del relayer, cortada antes del byte que dice de quién es.
    const stub = relayerDatabase(join(dir, "corta", "relayer.db"));
    writeFileSync(stub, readFileSync(stub).subarray(0, 50));

    for (const [file, code] of [
      [foreign, "DB_CORRUPT"],
      [headless, "DB_NOT_A_DATABASE"],
      [stub, "DB_CORRUPT"],
    ] as const) {
      const before = sha256File(file);
      expectDbError(() => restoreBackup(snapshot, file, { now: () => T0 }), code);
      expect(sha256File(file), file).toBe(before);
      expect(readdirSync(dirname(file)), file).toEqual([basename(file)]);
    }
  });

  it("si el nombre con el que se apartaría la base dañada ya existe, no se sobrescribe: la restauración se niega sin tocar nada", () => {
    const dir = tmpDir();
    const { snapshot } = sourceWithBackup(dir);
    const dest = join(dir, "destino", "relayer.db");
    const db = openDatabase(dest);
    migrate(db, { now: () => T0 });
    db.close();
    const bytes = readFileSync(dest);
    writeFileSync(dest, bytes.fill(0xff, 100, bytes.readUInt16BE(16)));
    const before = sha256File(dest);
    const taken = `${dest}.damaged-${fileStamp(T0)}`;
    writeFileSync(taken, "otra cosa que ya estaba aquí");

    const e = expectDbError(() => restoreBackup(snapshot, dest, { now: () => T0 }), "RESTORE_FAILED");
    expect(e.message).toContain(`ya existe ${taken}`);
    expect(e.message).toContain("no se sustituyó");
    expect(readFileSync(taken, "utf8")).toBe("otra cosa que ya estaba aquí");
    expect(sha256File(dest)).toBe(before);
    expect(readdirSync(dirname(dest)).sort()).toEqual(["relayer.db", basename(taken)]);
  });

  it("un destino vacío (creado y nunca migrado) se sustituye sin guardar nada", () => {
    const dir = tmpDir();
    const { snapshot } = sourceWithBackup(dir);
    const dest = join(dir, "destino", "relayer.db");
    openDatabase(dest).close();
    const result = restoreBackup(snapshot, dest);
    expect(result.replaced).toBeNull();
    const db = closing(openDatabase(dest));
    expect(readFixtureTables(db)).toEqual(FIXTURE_ROWS);
    insertFixtureRows(db, { quota_windows: [{ bucket: "nuevo", key: "k", window_start: 0, window_end: 1, count: 1 }], daily_salts: [], jobs: [], job_attempts: [] });
  });
});
