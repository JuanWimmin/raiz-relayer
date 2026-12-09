/**
 * Restauración de una instantánea.
 *
 * Orden pensado para que la base que hay en el destino no se toque hasta que la
 * nueva esté verificada y lista:
 *
 *  1. Se copia la instantánea a un archivo temporal junto al destino.
 *  2. Sobre ESA copia (lo que se instala es lo que se verificó): el SHA-256 debe
 *     coincidir con el `.sha256`; `integrity_check` y `foreign_key_check` de
 *     SQLite deben pasar; el archivo debe ser de raiz-relayer, y sus migraciones
 *     no pueden estar alteradas (se compara el checksum de su texto, no el
 *     esquema que resulta) ni ser más nuevas que este código.
 *  3. Si la instantánea es de una versión anterior del esquema, se migra la copia.
 *  4. Solo entonces se mira el destino: si otra conexión lo tiene abierto, se
 *     rechaza (`DB_BUSY`); si no es una base de raiz-relayer, se rechaza sin
 *     tocarlo. Si tenía datos, se guarda antes en `<destino>.pre-restore-<fecha>`.
 *     Si está dañado —SQLite no lo puede abrir o no lo puede copiar entero, y su
 *     cabecera dice que es de raiz-relayer—, no hay copia que sacar: se aparta,
 *     con su `-wal` y su `-shm`, a `<destino>.damaged-<fecha>`, y la restauración
 *     sigue. Es justo el caso para el que existe restaurar. No se borra nada: un
 *     destino vacío (0 bytes) con un `-wal` que tiene datos tampoco se toca,
 *     porque SQLite borraría ese `-wal` al abrirlo.
 *  5. La copia pasa a ocupar el destino con un renombrado.
 *
 * "En uso" se detecta con los bloqueos del propio SQLite. Es una protección
 * contra el despiste de restaurar con el relayer encendido, no un cerrojo: entre
 * la comprobación y el renombrado hay una ventana, así que el relayer debe estar
 * detenido mientras dura la restauración.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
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
import { DbError, SQLITE_CORRUPT, SQLITE_NOTADB, isDbError, sqlitePrimaryCode } from "./errors.js";
import { type Migration, assertSchemaUsable, inspectSchema, migrate } from "./migrate.js";
import { MIGRATIONS } from "./migrations/index.js";
import { APPLICATION_ID, type Db, openDatabase } from "./open.js";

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
  /**
   * Si la base que había en el destino estaba dañada: la ruta a la que se
   * apartó, sin tocarla (su `-wal` y su `-shm`, si los tenía, van al lado con
   * ese mismo nombre). `null` si no hizo falta.
   */
  setAside: string | null;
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

/** Los 16 bytes con los que empieza todo archivo de SQLite. */
const SQLITE_MAGIC = "SQLite format 3\0";

/**
 * ¿El error dice que SQLite no puede leer el archivo porque está dañado? Vale
 * para el `DbError` de `openDatabase` o de `createBackup` (el código de SQLite va
 * en `cause`) y para el error crudo de una sentencia.
 */
function isDamage(e: unknown): boolean {
  const code = sqlitePrimaryCode(isDbError(e) ? e.cause : e);
  return code === SQLITE_CORRUPT || code === SQLITE_NOTADB;
}

/**
 * ¿La cabecera del archivo dice que es una base de SQLite de raiz-relayer? Se
 * lee a mano porque SQLite no puede abrirlo: firma de SQLite en los bytes 0-15
 * y `application_id` en los bytes 68-71. Un archivo dañado que no lo dice no
 * se aparta: no se puede saber de quién es.
 */
function headerSaysRelayer(file: string): boolean {
  const header = Buffer.alloc(72);
  const fd = openSync(file, "r");
  try {
    if (readSync(fd, header, 0, header.length, 0) < header.length) return false;
  } finally {
    closeSync(fd);
  }
  return header.toString("latin1", 0, 16) === SQLITE_MAGIC && header.readUInt32BE(68) === APPLICATION_ID;
}

/**
 * Copia del `-wal` tal como está, antes de que SQLite lo abra. Al cerrar la
 * última conexión, SQLite pasa el `-wal` a la base y lo borra, también cuando la
 * base no se pudo leer porque está dañada: sin esta copia, apartar una base
 * dañada se llevaría la base, pero no su `-wal`.
 */
function copyWal(target: string): string | null {
  const copy = `${target}.restore-wal-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    copyFileSync(`${target}-wal`, copy, constants.COPYFILE_EXCL);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  return copy;
}

/**
 * Aparta una base dañada sin borrar nada: la renombra, con su `-wal` y su
 * `-shm`, a `<destino>.damaged-<fecha>` (y `-wal`, `-shm` detrás). Si SQLite ya
 * se llevó el `-wal`, se aparta la copia que se sacó antes de abrirla. Nunca
 * sobrescribe; si un renombrado falla, deshace los anteriores, salvo el de esa
 * copia: es lo único que queda del `-wal`, y devolverla a su ruta temporal la
 * dejaría donde se borra. El error dice dónde quedó.
 */
function setAsideDamaged(target: string, walCopy: string | null, now: () => number): string {
  const aside = `${target}.damaged-${fileStamp(now())}`;
  const moves: Array<[from: string, to: string]> = [];
  const wal = existsSync(`${target}-wal`) ? `${target}-wal` : walCopy;
  if (wal !== null) moves.push([wal, `${aside}-wal`]);
  if (existsSync(`${target}-shm`)) moves.push([`${target}-shm`, `${aside}-shm`]);
  // El archivo principal, el último: un -wal que se quedara sin él se aplicaría
  // encima de la base restaurada.
  moves.push([target, aside]);
  for (const [, to] of moves) {
    if (existsSync(to)) {
      throw new DbError(
        "RESTORE_FAILED",
        `La base de ${target} está dañada y no se puede apartar: ya existe ${to}, y nunca se sobrescribe. La base que había en el destino no se sustituyó.`,
      );
    }
  }
  const done: Array<[from: string, to: string]> = [];
  try {
    for (const [from, to] of moves) {
      renameSync(from, to);
      done.push([from, to]);
    }
  } catch (e) {
    let keptWal: string | null = null;
    for (const [from, to] of done.reverse()) {
      if (from === walCopy) {
        keptWal = to;
        continue;
      }
      try {
        renameSync(to, from);
      } catch {
        // Mejor esfuerzo: el error que cuenta es el del renombrado.
      }
    }
    const wal = keptWal === null ? "" : ` La copia de su -wal, que SQLite ya había borrado, quedó en ${keptWal}.`;
    throw new DbError(
      "RESTORE_FAILED",
      `La base de ${target} está dañada y no se pudo apartar: ${(e as Error).message}. La base que había en el destino no se sustituyó.${wal}`,
      { cause: e },
    );
  }
  fsyncDir(dirname(target));
  return aside;
}

/**
 * Deja libre el destino. Rechaza si está en uso o si no es de raiz-relayer; si
 * tenía datos, los guarda antes en una instantánea; si está dañado, lo aparta.
 */
function retireDestination(target: string, now: () => number): Pick<RestoreResult, "replaced" | "setAside"> {
  let replaced: BackupInfo | null = null;
  let setAside: string | null = null;
  if (existsSync(target)) {
    const walCopy = copyWal(target);
    try {
      // SQLite borra el -wal de una base de 0 bytes al abrirla, sin mirarlo. Un
      // archivo vacío no tiene cabecera que diga que es del relayer: no se toca.
      if (walCopy !== null && statSync(target).size === 0 && statSync(walCopy).size > 0) {
        throw new DbError(
          "RESTORE_FAILED",
          `${target} está vacío (0 bytes) y su -wal tiene datos: SQLite borraría ese -wal al abrir la base, y nada dice que sea del relayer. No se toca: aparta tú ${target} y su -wal, y vuelve a restaurar. La base que había en el destino no se sustituyó.`,
        );
      }
      try {
        const db = openDatabase(target, { exclusive: true });
        try {
          const objects = db.prepare<{ n: number }>("SELECT count(*) AS n FROM sqlite_schema").get()!.n;
          if (objects > 0) replaced = createBackup(db, `${target}.pre-restore-${fileStamp(now())}`);
          db.checkpoint();
        } finally {
          db.close();
        }
      } catch (e) {
        // Dañada: no hay copia que sacar, y restaurar es justo lo que necesita.
        // Lo que no se sabe si es del relayer, ni dañado se toca.
        if (!isDamage(e) || !headerSaysRelayer(target)) throw e;
        setAside = setAsideDamaged(target, walCopy, now);
      }
    } finally {
      if (walCopy !== null) removeQuietly(walCopy);
    }
  }
  // Un -wal viejo junto a un archivo principal nuevo se aplicaría encima de él.
  rmSync(`${target}-wal`, { force: true });
  rmSync(`${target}-shm`, { force: true });
  return { replaced, setAside };
}

/**
 * Restaura `snapshot` (con su `.sha256` al lado) en `dest`. Si algo falla, el
 * destino queda como estaba; si estaba dañado y ya se había apartado, el error
 * dice dónde quedó.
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
  let setAsideTo: string | null = null;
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

    const { replaced, setAside } = retireDestination(target, now);
    setAsideTo = setAside;
    renameSync(tmp, target);
    fsyncDir(dirname(target));
    return { path: target, sha256, fromVersion, toVersion, replaced, setAside };
  } catch (e) {
    removeWithSideFiles(tmp);
    if (isDbError(e)) throw e;
    // Todo lo que puede lanzar aquí ocurre antes del renombrado o es el propio renombrado.
    const previous =
      setAsideTo === null
        ? "La base que había en el destino no se sustituyó."
        : `La base dañada que había en el destino quedó apartada en ${setAsideTo}.`;
    throw new DbError("RESTORE_FAILED", `No se pudo completar la restauración en ${target}: ${(e as Error).message}. ${previous}`, {
      cause: e,
    });
  }
}
