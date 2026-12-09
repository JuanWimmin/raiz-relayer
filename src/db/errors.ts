/**
 * Errores de la capa de base de datos.
 *
 * Cada uno lleva un `code` estable (lo que revisan los tests y el CLI) y un
 * mensaje en español pensado para quien opera el relayer: dice qué pasó y, si
 * hay algo que hacer, qué comando correr. Ningún mensaje incluye datos de una
 * fila.
 */
export type DbErrorCode =
  /** No se pudo abrir o crear el archivo (ruta, permisos, disco). */
  | "DB_OPEN_FAILED"
  /** El archivo existe pero no es una base de SQLite. */
  | "DB_NOT_A_DATABASE"
  /** Es una base de SQLite, pero no es de raiz-relayer (`application_id` ajeno). */
  | "DB_FOREIGN"
  /** SQLite la reconoce como base, pero está dañada. */
  | "DB_CORRUPT"
  /** El sistema de archivos no admite el modo WAL (por ejemplo, NFS). */
  | "DB_NO_WAL"
  /** Otra conexión tiene la base abierta o bloqueada. */
  | "DB_BUSY"
  /** Uso incorrecto del ayudante de transacción (anidada o asíncrona). */
  | "TX_MISUSE"
  /** La lista de migraciones del código está mal formada. Es un error de programación. */
  | "MIGRATIONS_INVALID"
  /** Una migración ya aplicada no coincide con la del código (checksum o nombre). */
  | "SCHEMA_MISMATCH"
  /** La base tiene migraciones que este código no conoce (se arrancó una versión anterior). */
  | "SCHEMA_AHEAD"
  /** Faltan migraciones por aplicar y nadie pidió aplicarlas. */
  | "SCHEMA_NOT_READY"
  /** Una migración falló; se deshizo entera. */
  | "MIGRATION_FAILED"
  /** El archivo de respaldo (o su `.sha256`) ya existe: nunca se sobrescribe. */
  | "BACKUP_EXISTS"
  /** No se pudo escribir el respaldo. */
  | "BACKUP_FAILED"
  /** No hay archivo `.sha256` junto a la instantánea. */
  | "CHECKSUM_MISSING"
  /** El `.sha256` no tiene un SHA-256 en hexadecimal. */
  | "CHECKSUM_MALFORMED"
  /** El contenido de la instantánea no coincide con su `.sha256`. */
  | "CHECKSUM_MISMATCH"
  /** La instantánea no pasa las comprobaciones de integridad de SQLite. */
  | "SNAPSHOT_CORRUPT"
  /** No se pudo leer la instantánea. */
  | "SNAPSHOT_UNREADABLE"
  | "RESTORE_FAILED";

export class DbError extends Error {
  readonly code: DbErrorCode;

  constructor(code: DbErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DbError";
    this.code = code;
  }
}

export function isDbError(e: unknown): e is DbError {
  return e instanceof DbError;
}

/**
 * Código extendido de SQLite de un error de `node:sqlite` (campo `errcode`), o
 * `undefined` si el error no viene de SQLite. Se compara el código primario
 * (byte bajo): 5 = BUSY, 6 = LOCKED, 11 = CORRUPT, 26 = NOTADB.
 */
export function sqlitePrimaryCode(e: unknown): number | undefined {
  if (typeof e !== "object" || e === null) return undefined;
  const errcode = (e as { errcode?: unknown }).errcode;
  return typeof errcode === "number" ? errcode & 0xff : undefined;
}

export const SQLITE_BUSY = 5;
export const SQLITE_LOCKED = 6;
export const SQLITE_CORRUPT = 11;
export const SQLITE_NOTADB = 26;

/**
 * ¿El error dice que otra conexión tiene la base ocupada? Vale para un `DbError`
 * (`DB_BUSY`) y para el error crudo de SQLite que lanza una sentencia cuando se
 * le acaba el tiempo de espera. Es una condición pasajera: se puede reintentar.
 */
export function isBusyError(e: unknown): boolean {
  if (isDbError(e)) return e.code === "DB_BUSY";
  const code = sqlitePrimaryCode(e);
  return code === SQLITE_BUSY || code === SQLITE_LOCKED;
}
