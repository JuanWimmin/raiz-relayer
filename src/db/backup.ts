/**
 * Respaldo: una instantánea consistente de la base y su checksum.
 *
 * `VACUUM INTO` copia la base dentro de una transacción de lectura, así que la
 * instantánea es consistente aunque el relayer esté escribiendo en ese momento,
 * e incluye lo que aún está en el WAL. El resultado es un archivo único, en modo
 * de diario clásico (sin -wal ni -shm): se puede copiar y verificar tal cual.
 *
 * Al lado queda `<archivo>.sha256`, con el formato de `sha256sum` (se puede
 * comprobar con `sha256sum -c`). `restore` lo exige.
 *
 * Es una herramienta local, no un servicio de respaldo: dónde se guardan las
 * instantáneas y cuántas se conservan lo decide quien opera el relayer.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { DbError, isDbError } from "./errors.js";
import type { Db } from "./open.js";

const READ_CHUNK_BYTES = 64 * 1024;

export interface BackupInfo {
  /** Ruta absoluta de la instantánea. */
  path: string;
  /** Ruta del archivo `.sha256` que la acompaña. */
  checksumPath: string;
  /** SHA-256 de la instantánea, en hexadecimal. */
  sha256: string;
  bytes: number;
}

/** Ruta del checksum que acompaña a un archivo. */
export function checksumPathOf(file: string): string {
  return `${file}.sha256`;
}

/** Marca de tiempo para nombres de archivo: `20261208T213045123Z`. */
export function fileStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:.]/g, "");
}

/** SHA-256 en hexadecimal del contenido de un archivo, leído por trozos. */
export function sha256File(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    for (;;) {
      const read = readSync(fd, buffer, 0, READ_CHUNK_BYTES, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/** Fuerza a disco el contenido de un archivo ya escrito. */
export function fsyncPath(path: string): void {
  const fd = openSync(path, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Fuerza a disco la entrada de directorio de un archivo recién creado o
 * renombrado: sin esto, tras un corte de luz el archivo puede no estar. Es de
 * mejor esfuerzo y nunca lanza; en Windows un directorio no se puede abrir así.
 */
export function fsyncDir(dir: string): void {
  if (process.platform === "win32") return;
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Mejor esfuerzo.
  }
}

/**
 * Borra un archivo que quedó a medias. Nunca lanza: quien la llama ya tiene un
 * error que contar, y el de la limpieza no debe taparlo.
 */
export function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Mejor esfuerzo.
  }
}

/**
 * Crea `path` vacío y solo para el usuario del relayer (0600). Falla si ya
 * existe: "comprobar que no existe" y "quedarse con el nombre" son un solo paso,
 * sin ventana entre los dos.
 */
function reserveFile(path: string): void {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      throw new DbError("BACKUP_EXISTS", `Ya existe ${path}. Un respaldo nunca sobrescribe: elige otro nombre.`, {
        cause: e,
      });
    }
    throw e;
  }
  closeSync(fd);
}

/**
 * Lee el SHA-256 de `<file>.sha256`. Acepta el formato de `sha256sum`
 * (`<hex>  <nombre>`) o el hexadecimal solo.
 */
export function readChecksumFile(file: string): string {
  const path = checksumPathOf(file);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new DbError(
        "CHECKSUM_MISSING",
        `Falta ${path}. Una instantánea solo se restaura con su checksum al lado.`,
        { cause: e },
      );
    }
    throw new DbError("SNAPSHOT_UNREADABLE", `No se pudo leer ${path}: ${(e as Error).message}`, { cause: e });
  }
  const token = text.trim().split(/\s+/)[0] ?? "";
  if (!/^[0-9a-fA-F]{64}$/.test(token)) {
    throw new DbError("CHECKSUM_MALFORMED", `${path} no empieza por un SHA-256 en hexadecimal (64 caracteres).`);
  }
  return token.toLowerCase();
}

/**
 * Escribe en `dest` una instantánea de la base y, al lado, su `.sha256`.
 * Nunca sobrescribe: si `dest` o su checksum ya existen, falla sin tocar nada.
 * Los dos archivos quedan solo para el usuario del relayer (0600).
 */
export function createBackup(db: Db, dest: string): BackupInfo {
  const file = resolve(dest);
  const checksumPath = checksumPathOf(file);
  if (db.inTransaction) {
    throw new DbError("TX_MISUSE", "No se puede sacar una instantánea dentro de una transacción.");
  }
  // Si algo falla solo se borra lo que esta llamada llegó a crear.
  const created: string[] = [];
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    for (const path of [file, checksumPath]) {
      reserveFile(path);
      created.push(path);
    }
    // VACUUM INTO acepta un destino que ya existe si está vacío. Así la
    // instantánea nace con los permisos de la base (lleva los mismos datos) y
    // no pasa ni un instante con los permisos por defecto.
    db.prepare("VACUUM INTO ?").run([file]);
    fsyncPath(file);
    const sha256 = sha256File(file);
    writeFileSync(checksumPath, `${sha256}  ${basename(file)}\n`);
    fsyncPath(checksumPath);
    fsyncDir(dirname(file));
    return { path: file, checksumPath, sha256, bytes: statSync(file).size };
  } catch (e) {
    for (const path of created) removeQuietly(path);
    if (isDbError(e)) throw e;
    throw new DbError("BACKUP_FAILED", `No se pudo escribir el respaldo en ${file}: ${(e as Error).message}`, {
      cause: e,
    });
  }
}
