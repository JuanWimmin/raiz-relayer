/**
 * Restauración de una instantánea.
 *
 * Orden pensado para que la base que hay en el destino no se toque hasta que la
 * nueva esté verificada y lista:
 *
 *  1. Se copia la instantánea a un archivo temporal junto al destino.
 *  2. Sobre ESA copia (lo que se instala es lo que se verificó): el SHA-256 debe
 *     coincidir con el `.sha256`; `integrity_check` y `foreign_key_check` de
 *     SQLite deben pasar; el archivo debe ser de raiz-relayer, y su esquema no
 *     puede estar alterado ni ser más nuevo que este código.
 *  3. Si la instantánea es de una versión anterior del esquema, se migra la copia.
 *  4. Solo entonces se mira el destino: si otra conexión lo tiene abierto, se
 *     rechaza (`DB_BUSY`); si no es una base de raiz-relayer, se rechaza sin
 *     tocarlo. Si tenía datos, se guarda antes en `<destino>.pre-restore-<fecha>`.
 *  5. La copia pasa a ocupar el destino con un renombrado.
 *
 * "En uso" se detecta con los bloqueos del propio SQLite. Es una protección
 * contra el despiste de restaurar con el relayer encendido, no un cerrojo: entre
 * la comprobación y el renombrado hay una ventana, así que el relayer debe estar
 * detenido mientras dura la restauración.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  type BackupInfo,
  createBackup,
  fileStamp,
  fsyncDir,
  fsyncPath,
  readChecksumFile,
  removeQuietly,
  sha256File,
} from "./backup.js";
import { DbError, isDbError } from "./errors.js";
import { type Migration, assertSchemaUsable, inspectSchema, migrate } from "./migrate.js";
import { MIGRATIONS } from "./migrations/index.js";
import { type Db, openDatabase } from "./open.js";

export interface RestoreOptions {
  migrations?: readonly Migration[] | undefined;
  /** Reloj inyectable (milisegundos Unix). */
  now?: (() => number) | undefined;
}

export interface RestoreResult {
  /** Ruta absoluta de la base restaurada. */
  path: string;
  /** SHA-256 verificado de la instantánea. */
  sha256: string;
  /** Versión del esquema que traía la instantánea. */
  fromVersion: number;
  /** Versión del esquema tras migrar. */
  toVersion: number;
  /** Instantánea de la base que había en el destino, si tenía datos. */
  replaced: BackupInfo | null;
}

/** Limpieza de la copia temporal tras un fallo. Nunca lanza: no debe tapar el error que la provocó. */
function removeWithSideFiles(file: string): void {
  for (const suffix of ["", "-wal", "-shm"]) removeQuietly(`${file}${suffix}`);
}

/** ¿Las dos rutas son el mismo archivo? Cuenta también enlaces y diferencias de mayúsculas. */
function sameFile(a: string, b: string): boolean {
  const one = statSync(a, { bigint: true });
  const other = statSync(b, { bigint: true });
  return one.dev === other.dev && one.ino === other.ino;
}

/** Comprobaciones de solo lectura. Devuelve la versión del esquema de la instantánea. */
function verifySnapshotFile(file: string, migrations: readonly Migration[]): number {
  let db: Db;
  try {
    db = openDatabase(file, { readOnly: true });
  } catch (e) {
    if (isDbError(e) && e.code === "DB_CORRUPT") {
      throw new DbError("SNAPSHOT_CORRUPT", `La instantánea está dañada: ${e.message}`, { cause: e });
    }
    throw e;
  }
  try {
    const integrity = db.prepare<{ integrity_check: string }>("PRAGMA integrity_check").all();
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
      throw new DbError("SNAPSHOT_CORRUPT", "La instantánea no pasa la comprobación de integridad de SQLite.");
    }
    if (db.prepare("PRAGMA foreign_key_check").all().length > 0) {
      throw new DbError("SNAPSHOT_CORRUPT", "La instantánea tiene filas que apuntan a filas que no existen.");
    }
    const status = inspectSchema(db, migrations);
    assertSchemaUsable(db, status);
    return status.current;
  } catch (e) {
    if (e instanceof DbError) throw e;
    throw new DbError("SNAPSHOT_CORRUPT", `La instantánea no se puede leer como base de datos: ${(e as Error).message}`, {
      cause: e,
    });
  } finally {
    db.close();
  }
}

/**
 * Deja libre el destino. Rechaza si está en uso o si no es de raiz-relayer;
 * si tenía datos, los guarda antes en una instantánea.
 */
function retireDestination(target: string, now: () => number): BackupInfo | null {
  let replaced: BackupInfo | null = null;
  if (existsSync(target)) {
    const db = openDatabase(target, { exclusive: true });
    try {
      const objects = db.prepare<{ n: number }>("SELECT count(*) AS n FROM sqlite_schema").get()!.n;
      if (objects > 0) replaced = createBackup(db, `${target}.pre-restore-${fileStamp(now())}`);
      db.checkpoint();
    } finally {
      db.close();
    }
  }
  // Un -wal viejo junto a un archivo principal nuevo se aplicaría encima de él.
  rmSync(`${target}-wal`, { force: true });
  rmSync(`${target}-shm`, { force: true });
  return replaced;
}

/**
 * Restaura `snapshot` (con su `.sha256` al lado) en `dest`. Si algo falla, el
 * destino queda como estaba.
 */
export function restoreBackup(snapshot: string, dest: string, options: RestoreOptions = {}): RestoreResult {
  const source = resolve(snapshot);
  const target = resolve(dest);
  const migrations = options.migrations ?? MIGRATIONS;
  const now = options.now ?? Date.now;

  if (!existsSync(source)) {
    throw new DbError("SNAPSHOT_UNREADABLE", `No existe la instantánea ${source}.`);
  }
  const expected = readChecksumFile(source);
  if (existsSync(target) && sameFile(source, target)) {
    throw new DbError(
      "RESTORE_FAILED",
      `La instantánea y el destino son el mismo archivo (${target}). Indica con --db o DATABASE_PATH la base que quieres restaurar.`,
    );
  }

  const tmp = `${target}.restore-${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  try {
    try {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    } catch (e) {
      throw new DbError("RESTORE_FAILED", `No se pudo preparar la carpeta de ${target}: ${(e as Error).message}`, {
        cause: e,
      });
    }
    try {
      copyFileSync(source, tmp, constants.COPYFILE_EXCL);
      chmodSync(tmp, 0o600);
    } catch (e) {
      throw new DbError("SNAPSHOT_UNREADABLE", `No se pudo copiar la instantánea ${source}: ${(e as Error).message}`, {
        cause: e,
      });
    }

    const sha256 = sha256File(tmp);
    if (sha256 !== expected) {
      throw new DbError(
        "CHECKSUM_MISMATCH",
        `El contenido de ${source} no coincide con su .sha256 (esperado ${expected.slice(0, 12)}…, leído ${sha256.slice(0, 12)}…). No se restaura.`,
      );
    }
    const fromVersion = verifySnapshotFile(tmp, migrations);

    // La copia pasa a modo WAL y, si hace falta, se migra. Sin instantánea previa:
    // el respaldo de esta copia es el archivo original, que no se modifica.
    let toVersion: number;
    const copy = openDatabase(tmp);
    try {
      toVersion = migrate(copy, { migrations, now, snapshot: false }).to;
      copy.checkpoint();
    } finally {
      copy.close();
    }
    rmSync(`${tmp}-wal`, { force: true });
    rmSync(`${tmp}-shm`, { force: true });
    fsyncPath(tmp);

    const replaced = retireDestination(target, now);
    renameSync(tmp, target);
    fsyncDir(dirname(target));
    return { path: target, sha256, fromVersion, toVersion, replaced };
  } catch (e) {
    removeWithSideFiles(tmp);
    if (isDbError(e)) throw e;
    // Todo lo que puede lanzar aquí ocurre antes del renombrado o es el propio renombrado.
    throw new DbError(
      "RESTORE_FAILED",
      `No se pudo completar la restauración en ${target}: ${(e as Error).message}. La base que había en el destino no se sustituyó.`,
      { cause: e },
    );
  }
}
