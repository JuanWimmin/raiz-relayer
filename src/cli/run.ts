/**
 * CLI de operación del relayer.
 *
 *   raiz-relayer migrate            aplica las migraciones pendientes
 *   raiz-relayer backup <archivo>   instantánea consistente + <archivo>.sha256
 *   raiz-relayer restore <archivo>  restaura una instantánea verificada
 *
 * No carga la configuración del servidor: estos comandos no firman nada y no
 * necesitan RELAYER_ADMIN_SECRET. Solo leen `DATABASE_PATH` (o `--db`).
 *
 * Códigos de salida: 0 bien, 1 el comando falló, 2 uso incorrecto.
 */
import { parseArgs } from "node:util";
import { createBackup } from "../db/backup.js";
import { isDbError } from "../db/errors.js";
import { type Migration, migrate } from "../db/migrate.js";
import { openDatabase } from "../db/open.js";
import { resolveDatabasePath } from "../db/path.js";
import { restoreBackup } from "../db/restore.js";
import { VERSION } from "../version.js";

export interface CliIo {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Reloj inyectable (milisegundos Unix). */
  now?: (() => number) | undefined;
  /** Lista de migraciones inyectable. Solo para los tests; por defecto, la del código. */
  migrations?: readonly Migration[] | undefined;
}

export const USAGE = `raiz-relayer ${VERSION} — herramientas de operación

Uso:
  raiz-relayer migrate              Aplica las migraciones pendientes de la base de datos.
  raiz-relayer backup <archivo>     Escribe una instantánea consistente y su <archivo>.sha256.
                                    Se puede correr con el relayer encendido. Nunca sobrescribe.
  raiz-relayer restore <archivo>    Restaura una instantánea: verifica su .sha256 y su integridad,
                                    y la migra si es de una versión anterior. Detén antes el relayer.

Opciones:
  --db <ruta>      Base de datos. Por defecto: DATABASE_PATH, o ./data/relayer.db.
  -h, --help       Muestra esta ayuda.
  -v, --version    Muestra la versión.`;

function cmdMigrate(dbPath: string, io: CliIo): number {
  const db = openDatabase(dbPath);
  try {
    const r = migrate(db, { now: io.now, migrations: io.migrations });
    if (r.applied.length === 0) {
      io.out(`La base ${db.path} ya está al día (versión ${r.to} del esquema).`);
      return 0;
    }
    if (r.snapshot !== null) {
      io.out(`Instantánea previa: ${r.snapshot.path}`);
      io.out(`  sha256 ${r.snapshot.sha256}`);
    }
    io.out(`Base ${db.path}: esquema migrado de la versión ${r.from} a la ${r.to}.`);
    return 0;
  } finally {
    db.close();
  }
}

function cmdBackup(dbPath: string, dest: string, io: CliIo): number {
  // Solo lectura: un respaldo nunca crea ni modifica la base.
  const db = openDatabase(dbPath, { readOnly: true });
  try {
    const info = createBackup(db, dest);
    io.out(`Instantánea escrita: ${info.path} (${info.bytes} bytes)`);
    io.out(`  sha256 ${info.sha256}`);
    io.out(`  checksum en ${info.checksumPath}`);
    return 0;
  } finally {
    db.close();
  }
}

function cmdRestore(dbPath: string, snapshot: string, io: CliIo): number {
  const r = restoreBackup(snapshot, dbPath, { now: io.now, migrations: io.migrations });
  io.out(`Base restaurada en ${r.path}`);
  io.out(`  sha256 de la instantánea ${r.sha256}`);
  io.out(
    r.fromVersion === r.toVersion
      ? `  esquema en la versión ${r.toVersion}`
      : `  esquema migrado de la versión ${r.fromVersion} a la ${r.toVersion}`,
  );
  if (r.replaced !== null) io.out(`  la base anterior quedó guardada en ${r.replaced.path}`);
  return 0;
}

/** Ejecuta el CLI y devuelve el código de salida. No llama a `process.exit`. */
export function runCli(argv: readonly string[], io: CliIo): number {
  let parsed: { values: { db?: string; help?: boolean; version?: boolean }; positionals: string[] };
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        db: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (e) {
    io.err(`Uso incorrecto: ${(e as Error).message}`);
    io.err(USAGE);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help === true) {
    io.out(USAGE);
    return 0;
  }
  if (values.version === true) {
    io.out(VERSION);
    return 0;
  }

  const [command, ...rest] = positionals;
  const dbPath = resolveDatabasePath(values.db ?? io.env.DATABASE_PATH);
  const usageError = (message: string): number => {
    io.err(`Uso incorrecto: ${message}`);
    io.err(USAGE);
    return 2;
  };

  try {
    switch (command) {
      case undefined:
        return usageError("falta el comando.");
      case "migrate":
        if (rest.length > 0) return usageError("migrate no recibe argumentos.");
        return cmdMigrate(dbPath, io);
      case "backup": {
        const [dest, ...extra] = rest;
        if (dest === undefined || extra.length > 0) return usageError("backup recibe un argumento: el archivo de destino.");
        return cmdBackup(dbPath, dest, io);
      }
      case "restore": {
        const [snapshot, ...extra] = rest;
        if (snapshot === undefined || extra.length > 0) return usageError("restore recibe un argumento: la instantánea.");
        return cmdRestore(dbPath, snapshot, io);
      }
      default:
        return usageError(`comando desconocido "${command}".`);
    }
  } catch (e) {
    if (isDbError(e)) {
      io.err(`Error [${e.code}]: ${e.message}`);
      return 1;
    }
    throw e;
  }
}
