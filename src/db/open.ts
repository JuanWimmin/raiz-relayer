/**
 * Adaptador de SQLite: el ÚNICO archivo del relayer que importa `node:sqlite`.
 *
 * `node:sqlite` viene con Node 24 (sin addon nativo ni binario descargado al
 * instalar), pero su API está en "release candidate". Por eso el resto del
 * código habla con la interfaz `Db` de aquí: si el módulo cambia en una versión
 * futura de Node, cambia este archivo y nada más.
 *
 * Qué garantiza `openDatabase` en cada conexión de lectura y escritura:
 *  - `journal_mode=WAL` (y lo comprueba: en un sistema de archivos de red SQLite
 *    no lo activa y devuelve el modo anterior sin dar error).
 *  - `synchronous=FULL`: fsync en cada commit. Lo que se confirmó sobrevive a un
 *    corte de luz, no solo a la muerte del proceso.
 *  - `foreign_keys=ON`, `trusted_schema=OFF`, `secure_delete=ON` y un tiempo de
 *    espera ante bloqueos (5 s por defecto).
 *  - `application_id` = "RAIZ": el archivo se reconoce como propio, y uno ajeno
 *    se rechaza ANTES de tocarlo.
 *
 * Todo el acceso es síncrono y con sentencias preparadas. `exec` solo recibe SQL
 * fijo escrito en el código (migraciones, BEGIN/COMMIT); los valores van siempre
 * como parámetros de `prepare`.
 */
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { DbError, SQLITE_BUSY, SQLITE_CORRUPT, SQLITE_LOCKED, SQLITE_NOTADB, sqlitePrimaryCode } from "./errors.js";

/** "RAIZ" en ASCII (0x52 0x41 0x49 0x5A). Va en la cabecera del archivo. */
export const APPLICATION_ID = 0x5241495a;
/** El mismo número, escrito: `PRAGMA` no admite parámetros y aquí no se arma SQL con cadenas. */
const SET_APPLICATION_ID = "PRAGMA application_id=1380010330";

export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

export type SqlValue = null | number | bigint | string | Uint8Array;
export type SqlRow = Record<string, SqlValue>;
/** Parámetros posicionales (`?`) o con nombre (`:nombre`, sin el prefijo en la clave). */
export type SqlParams = readonly SqlValue[] | Readonly<Record<string, SqlValue>>;

export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface Statement<Row extends object = SqlRow> {
  run(params?: SqlParams): RunResult;
  get(params?: SqlParams): Row | undefined;
  all(params?: SqlParams): Row[];
}

export interface Db {
  /** Ruta absoluta del archivo. */
  readonly path: string;
  readonly readOnly: boolean;
  readonly isOpen: boolean;
  /** `true` entre un BEGIN y su COMMIT o ROLLBACK. */
  readonly inTransaction: boolean;
  /** Ejecuta SQL fijo, sin parámetros. Para valores, `prepare`. */
  exec(sql: string): void;
  /** Sentencia preparada; se reutiliza si el texto es el mismo. */
  prepare<Row extends object = SqlRow>(sql: string): Statement<Row>;
  /** Pasa todo el WAL al archivo principal y lo deja vacío. Lanza `DB_BUSY` si otra conexión lo impide. */
  checkpoint(): void;
  /** Cierra la conexión. Llamarla dos veces no es un error. */
  close(): void;
}

export type OpenOptions =
  | {
      readOnly?: false;
      /**
       * Exige ser la única conexión: si otro proceso (o este mismo) tiene la
       * base abierta, falla con `DB_BUSY` en vez de esperar. Lo usa `restore`.
       */
      exclusive?: boolean;
      busyTimeoutMs?: number;
    }
  | {
      /** No crea el archivo ni cambia su modo de diario ni su `application_id`. */
      readOnly: true;
      exclusive?: false;
      busyTimeoutMs?: number;
    };

function isPositional(params: SqlParams): params is readonly SqlValue[] {
  return Array.isArray(params);
}

/** Las filas de `node:sqlite` no tienen prototipo; aquí salen como objetos normales. */
function plain<Row extends object>(row: Record<string, unknown>): Row {
  return { ...row } as Row;
}

class SqliteDb implements Db {
  readonly path: string;
  readonly readOnly: boolean;
  private readonly raw: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(raw: DatabaseSync, path: string, readOnly: boolean) {
    this.raw = raw;
    this.path = path;
    this.readOnly = readOnly;
  }

  get isOpen(): boolean {
    return this.raw.isOpen;
  }

  get inTransaction(): boolean {
    return this.raw.isTransaction;
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  prepare<Row extends object = SqlRow>(sql: string): Statement<Row> {
    let cached = this.statements.get(sql);
    if (cached === undefined) {
      cached = this.raw.prepare(sql);
      this.statements.set(sql, cached);
    }
    const stmt = cached;
    return {
      run: (params) => {
        const r =
          params === undefined ? stmt.run() : isPositional(params) ? stmt.run(...params) : stmt.run(params);
        return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
      },
      get: (params) => {
        const row =
          params === undefined ? stmt.get() : isPositional(params) ? stmt.get(...params) : stmt.get(params);
        return row === undefined ? undefined : plain<Row>(row);
      },
      all: (params) => {
        const rows =
          params === undefined ? stmt.all() : isPositional(params) ? stmt.all(...params) : stmt.all(params);
        return rows.map((row) => plain<Row>(row));
      },
    };
  }

  checkpoint(): void {
    const r = this.prepare<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (r === undefined || r.busy !== 0) {
      throw new DbError("DB_BUSY", `No se pudo vaciar el WAL de ${this.path}: otra conexión lo está usando.`);
    }
  }

  close(): void {
    if (!this.raw.isOpen) return;
    this.statements.clear();
    this.raw.close();
  }
}

/**
 * Lanza `DB_NO_WAL` si SQLite no activó el modo WAL. Está aparte (y exportada)
 * porque el caso real, un volumen de red, no se puede reproducir en un test.
 */
export function requireWal(mode: unknown, file: string): void {
  if (mode === "wal") return;
  throw new DbError(
    "DB_NO_WAL",
    `SQLite no pudo activar el modo WAL en ${file} (quedó en "${String(mode)}"). ` +
      "La base tiene que estar en un sistema de archivos local: WAL no funciona sobre NFS ni sobre carpetas compartidas.",
  );
}

/**
 * Abre la base de `path`. En lectura y escritura la crea si no existe (con su
 * carpeta), la marca como propia y aplica los ajustes del encabezado de este
 * archivo. No migra: eso es `migrate()`.
 */
export function openDatabase(path: string, options: OpenOptions = {}): Db {
  const file = resolve(path);
  const readOnly = options.readOnly === true;
  const exclusive = options.exclusive === true;
  const timeout = options.busyTimeoutMs ?? (exclusive ? 0 : DEFAULT_BUSY_TIMEOUT_MS);

  if (!readOnly) {
    try {
      // Carpeta y archivo solo para el usuario que corre el relayer. El modo
      // "a" crea el archivo si falta y nunca trunca uno que ya exista; los
      // archivos -wal y -shm heredan sus permisos.
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      closeSync(openSync(file, "a", 0o600));
    } catch (e) {
      throw new DbError(
        "DB_OPEN_FAILED",
        `No se pudo crear o abrir para escritura la base de datos ${file}: ${(e as Error).message}`,
        { cause: e },
      );
    }
  }

  let raw: DatabaseSync;
  try {
    raw = new DatabaseSync(file, { readOnly, timeout });
  } catch (e) {
    throw new DbError("DB_OPEN_FAILED", `No se pudo abrir la base de datos ${file}: ${(e as Error).message}`, {
      cause: e,
    });
  }

  try {
    // Debe ir antes de la primera lectura: así SQLite pide el bloqueo exclusivo
    // del archivo y falla si otra conexión ya lo tiene abierto.
    if (exclusive) raw.exec("PRAGMA locking_mode=EXCLUSIVE");

    // Solo lecturas hasta saber de quién es el archivo.
    const appId = Number(raw.prepare("PRAGMA application_id").get()!.application_id);
    const objects = Number(raw.prepare("SELECT count(*) AS n FROM sqlite_schema").get()!.n);
    const isNew = appId === 0 && objects === 0;
    if (appId !== APPLICATION_ID && (readOnly || !isNew)) {
      throw new DbError(
        "DB_FOREIGN",
        `${file} es una base de SQLite, pero no es de raiz-relayer (application_id ${appId}). No se toca.`,
      );
    }

    if (!readOnly) {
      requireWal(raw.prepare("PRAGMA journal_mode=WAL").get()!.journal_mode, file);
      raw.exec("PRAGMA synchronous=FULL");
      raw.exec("PRAGMA secure_delete=ON");
      if (isNew) raw.exec(SET_APPLICATION_ID);
    }
    raw.exec("PRAGMA foreign_keys=ON");
    raw.exec("PRAGMA trusted_schema=OFF");
  } catch (e) {
    raw.close();
    if (e instanceof DbError) throw e;
    const code = sqlitePrimaryCode(e);
    if (code === SQLITE_NOTADB) {
      throw new DbError("DB_NOT_A_DATABASE", `${file} existe, pero no es una base de datos de SQLite. No se toca.`, {
        cause: e,
      });
    }
    if (code === SQLITE_CORRUPT) {
      throw new DbError(
        "DB_CORRUPT",
        `La base de datos ${file} está dañada (SQLite: ${(e as Error).message}). No se toca: restaura un respaldo.`,
        { cause: e },
      );
    }
    if (code === SQLITE_BUSY || code === SQLITE_LOCKED) {
      throw new DbError(
        "DB_BUSY",
        `La base de datos ${file} está en uso por otra conexión. Si es el relayer, detenlo antes de continuar.`,
        { cause: e },
      );
    }
    throw new DbError("DB_OPEN_FAILED", `No se pudo preparar la base de datos ${file}: ${(e as Error).message}`, {
      cause: e,
    });
  }

  return new SqliteDb(raw, file, readOnly);
}

/** Lo que `Db.path` dice de una base en memoria. */
export const MEMORY_DATABASE = ":memory:";

/**
 * Una base vacía en memoria, con la marca del relayer. Es para tests y para el
 * estado en memoria (src/state.ts): no hay archivo, ni WAL, ni nada que
 * sobreviva al proceso. El servidor no la usa nunca: `openDatabase` siempre
 * abre un archivo.
 */
export function openMemoryDatabase(): Db {
  const raw = new DatabaseSync(MEMORY_DATABASE);
  raw.exec(SET_APPLICATION_ID);
  raw.exec("PRAGMA foreign_keys=ON");
  raw.exec("PRAGMA trusted_schema=OFF");
  return new SqliteDb(raw, MEMORY_DATABASE, false);
}
