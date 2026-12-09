/**
 * CLI de operación del relayer.
 *
 *   raiz-relayer migrate            aplica las migraciones pendientes
 *   raiz-relayer backup <archivo>   instantánea consistente + <archivo>.sha256
 *   raiz-relayer restore <archivo>  restaura una instantánea verificada
 *   raiz-relayer jobs list          tareas del diario, las más recientes primero
 *   raiz-relayer jobs settle <id>   cierra a mano una tarea en revisión
 *
 * No carga la configuración del servidor: estos comandos no firman nada y no
 * necesitan RELAYER_ADMIN_SECRET. Solo leen `DATABASE_PATH` (o `--db`).
 * `jobs` tampoco toca la red: lo que pasó con una transacción lo comprueba
 * quien opera, en un explorador, antes de cerrarla.
 *
 * Códigos de salida: 0 bien, 1 el comando falló, 2 uso incorrecto.
 */
import { parseArgs } from "node:util";
import { createBackup } from "../db/backup.js";
import { isDbError } from "../db/errors.js";
import { type Migration, ensureSchemaReady, migrate } from "../db/migrate.js";
import { type Db, openDatabase } from "../db/open.js";
import { resolveDatabasePath } from "../db/path.js";
import { restoreBackup } from "../db/restore.js";
import { type Job, type JobState, Journal, type StoredError } from "../journal/store.js";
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
  raiz-relayer jobs list            Lista las tareas del diario, las más recientes primero.
                                    --state <estado> filtra; --limit <n> (50 por defecto); --json.
  raiz-relayer jobs settle <id>     Cierra una tarea en revisión (needs_review) después de comprobar
                                    su hash en un explorador:
                                      --applied --ledger <n>   la transacción SÍ se aplicó, en ese ledger
                                      --not-applied            la transacción NO se aplicó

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

const JOB_STATES: readonly JobState[] = ["accepted", "in_flight", "succeeded", "failed", "aborted", "needs_review"];

function isJobState(value: string): value is JobState {
  return (JOB_STATES as readonly string[]).includes(value);
}

/**
 * El diario de una base que ya existe y está al día. `jobs` nunca crea ni
 * migra una base: se abre primero en solo lectura, porque abrirla para
 * escribir crearía un archivo vacío si la ruta está mal escrita.
 */
function openJournal(dbPath: string, readOnly: boolean, io: CliIo): { db: Db; journal: Journal } {
  let db = openDatabase(dbPath, { readOnly: true });
  try {
    ensureSchemaReady(db, { migrateOnStart: false, migrations: io.migrations });
    if (!readOnly) {
      db.close();
      db = openDatabase(dbPath);
    }
    return { db, journal: new Journal(db, { now: io.now }) };
  } catch (e) {
    db.close();
    throw e;
  }
}

const iso = (ms: number): string => new Date(ms).toISOString();

function errorCodeOf(job: Job): string | null {
  return job.error === null ? null : (JSON.parse(job.error) as StoredError).code;
}

function cmdJobsList(dbPath: string, opts: { state: JobState | undefined; limit: number; json: boolean }, io: CliIo): number {
  const { db, journal } = openJournal(dbPath, true, io);
  try {
    const jobs = journal.list({ state: opts.state, limit: opts.limit });
    if (opts.json) {
      // Sin la entrada de la tarea ni el sobre: basta para decidir, y no copia datos a una terminal.
      // El hash y la secuencia son lo que se busca en un explorador: una secuencia
      // que la cuenta gastó en una transacción con otro hash prueba que el sobre no se aplicó.
      const view = jobs.map((job) => ({
        id: job.id,
        kind: job.kind,
        state: job.state,
        hasIdempotencyKey: job.idempotencyKey !== null,
        createdAt: iso(job.createdAt),
        updatedAt: iso(job.updatedAt),
        expiresAt: iso(job.expiresAt),
        error: errorCodeOf(job),
        attempts: journal.attempts(job.id).map((a) => ({
          n: a.n,
          txHash: a.txHash,
          sequence: a.sourceSequence,
          state: a.state,
          ledger: a.ledger,
          txResult: a.txResult,
          maxTime: a.maxTime,
        })),
      }));
      io.out(JSON.stringify(view, null, 2));
      return 0;
    }
    if (jobs.length === 0) {
      io.out(opts.state === undefined ? "El diario no tiene tareas." : `No hay tareas en estado ${opts.state}.`);
      return 0;
    }
    for (const job of jobs) {
      const code = errorCodeOf(job);
      io.out(`#${job.id}  ${job.state}  ${job.kind}  ${iso(job.createdAt)}${code === null ? "" : `  ${code}`}`);
      for (const a of journal.attempts(job.id)) {
        io.out(`    sobre ${a.n}: ${a.state}  ${a.txHash}  secuencia ${a.sourceSequence}${a.ledger === null ? "" : `  ledger ${a.ledger}`}`);
      }
    }
    return 0;
  } finally {
    db.close();
  }
}

function cmdJobsSettle(dbPath: string, id: number, outcome: { applied: true; ledger: number } | { applied: false }, io: CliIo): number {
  const { db, journal } = openJournal(dbPath, false, io);
  try {
    const job = journal.get(id);
    if (job === undefined) {
      io.err(`Error: no existe la tarea #${id}.`);
      return 1;
    }
    if (!journal.settleByOperator(id, outcome)) {
      io.err(
        `Error: la tarea #${id} está en estado ${job.state}. Solo se cierran a mano las que están en revisión (needs_review).`,
      );
      return 1;
    }
    io.out(
      outcome.applied
        ? `Tarea #${id} cerrada como aplicada en el ledger ${outcome.ledger}. Quien reintente con su llave recibirá ese resultado.`
        : `Tarea #${id} cerrada como no aplicada. Su llave queda libre: la operación se puede pedir de nuevo.`,
    );
    return 0;
  } finally {
    db.close();
  }
}

/** Entero no negativo escrito solo con dígitos; `undefined` si no lo es. */
function parseCount(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d{1,15}$/.test(text)) return undefined;
  return Number(text);
}

/** Ejecuta el CLI y devuelve el código de salida. No llama a `process.exit`. */
export function runCli(argv: readonly string[], io: CliIo): number {
  let parsed: {
    values: {
      db?: string;
      help?: boolean;
      version?: boolean;
      state?: string;
      limit?: string;
      json?: boolean;
      applied?: boolean;
      "not-applied"?: boolean;
      ledger?: string;
    };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        db: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        state: { type: "string" },
        limit: { type: "string" },
        json: { type: "boolean" },
        applied: { type: "boolean" },
        "not-applied": { type: "boolean" },
        ledger: { type: "string" },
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
      case "jobs": {
        const [action, ...args] = rest;
        if (action === "list") {
          if (args.length > 0) return usageError("jobs list no recibe argumentos.");
          if (values.state !== undefined && !isJobState(values.state)) {
            return usageError(`--state debe ser uno de: ${JOB_STATES.join(", ")}.`);
          }
          const limit = values.limit === undefined ? 50 : parseCount(values.limit);
          if (limit === undefined || limit < 1) return usageError("--limit debe ser un entero mayor que cero.");
          return cmdJobsList(dbPath, { state: values.state, limit, json: values.json === true }, io);
        }
        if (action === "settle") {
          const [idText, ...extra] = args;
          const id = parseCount(idText);
          if (id === undefined || extra.length > 0) return usageError("jobs settle recibe un argumento: el número de la tarea.");
          const applied = values.applied === true;
          const notApplied = values["not-applied"] === true;
          if (applied === notApplied) return usageError("jobs settle necesita --applied o --not-applied (uno de los dos).");
          if (notApplied) {
            if (values.ledger !== undefined) return usageError("--ledger solo va con --applied.");
            return cmdJobsSettle(dbPath, id, { applied: false }, io);
          }
          const ledger = parseCount(values.ledger);
          if (ledger === undefined || ledger < 1) return usageError("--applied necesita --ledger <n>: el ledger donde se aplicó.");
          return cmdJobsSettle(dbPath, id, { applied: true, ledger }, io);
        }
        return usageError("jobs recibe una acción: list o settle.");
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
