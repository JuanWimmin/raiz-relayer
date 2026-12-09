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
  chmodSync,
  closeSync,
  existsSync,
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
import { DbError } from "./errors.js";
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
 */
export function createBackup(db: Db, dest: string): BackupInfo {
  const file = resolve(dest);
  const checksumPath = checksumPathOf(file);
  if (existsSync(file) || existsSync(checksumPath)) {
    throw new DbError("BACKUP_EXISTS", `Ya existe ${file} (o su .sha256). Un respaldo nunca sobrescribe: elige otro nombre.`);
  }
  if (db.inTransaction) {
    throw new DbError("TX_MISUSE", "No se puede sacar una instantánea dentro de una transacción.");
  }
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    db.prepare("VACUUM INTO ?").run([file]);
    // La instantánea lleva los mismos datos que la base: mismos permisos.
    chmodSync(file, 0o600);
    fsyncPath(file);
    const sha256 = sha256File(file);
    writeFileSync(checksumPath, `${sha256}  ${basename(file)}\n`, { flag: "wx", mode: 0o600 });
    fsyncPath(checksumPath);
    return { path: file, checksumPath, sha256, bytes: statSync(file).size };
  } catch (e) {
    // Lo que haya quedado a medias es de esta llamada: arriba se comprobó que no existía.
    rmSync(file, { force: true });
    rmSync(checksumPath, { force: true });
    throw new DbError("BACKUP_FAILED", `No se pudo escribir el respaldo en ${file}: ${(e as Error).message}`, {
      cause: e,
    });
  }
}
