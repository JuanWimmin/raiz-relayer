/**
 * CLI de operación del relayer.
 *
 * Sobre la base de datos de esta máquina:
 *
 *   raiz-relayer migrate            aplica las migraciones pendientes
 *   raiz-relayer backup <archivo>   instantánea consistente + <archivo>.sha256
 *   raiz-relayer restore <archivo>  restaura una instantánea verificada
 *   raiz-relayer jobs list          tareas del diario, las más recientes primero
 *   raiz-relayer jobs settle <id>   cierra a mano una tarea en revisión
 *   raiz-relayer audit verify       recorre la cadena de auditoría
 *   raiz-relayer audit tail         los últimos eventos de auditoría
 *   raiz-relayer audit reconcile    cruza las credenciales de la cadena con los canjes y las revocaciones (v2)
 *   raiz-relayer audit ttl-list     la lista de las credenciales vivas para la CLI de TTL del monorepo (v2)
 *
 * Estos no cargan la configuración del servidor: no firman nada y no necesitan
 * RELAYER_SIGNER_SECRET. Solo leen `DATABASE_PATH` (o `--db`) y no tocan la
 * red: lo que pasó con una transacción lo comprueba quien opera, en un
 * explorador, antes de cerrarla. `audit reconcile` y `audit ttl-list` leen
 * además el archivo de despliegue (`DEPLOYMENTS_FILE`), para saber cuál es el
 * Governance.
 *
 * Contra un relayer, por HTTP, desde la máquina del operador (src/cli/invites.ts):
 *
 *   raiz-relayer invites keygen     crea la llave del operador
 *   raiz-relayer invites issue      genera códigos aquí y sube solo sus hashes
 *   raiz-relayer invites list       metadatos de las invitaciones
 *   raiz-relayer invites revoke     revoca invitaciones
 *
 * Desde cualquier máquina, sin base ni relayer (src/cli/attest.ts):
 *
 *   raiz-relayer attest verify <archivo>  comprueba la atestación de las llaves de un bolsillo
 *   raiz-relayer redeem                   cobra un sobre con tu cuenta (src/cli/redeem.ts)
 *
 * `runCli` ejecuta los primeros y es síncrono. `runCliAsync` es la entrada del
 * binario: los ejecuta todos.
 *
 * Códigos de salida: 0 bien, 1 el comando falló, 2 uso incorrecto. `audit
 * reconcile` tiene los suyos (src/cli/reconcile.ts): 0 todo cuadra, 1 hay
 * descuadres, 2 uso incorrecto, 3 sin descuadres pero algo no se puede
 * afirmar, 4 no se pudo conciliar. `audit ttl-list`, la misma convención
 * (src/cli/ttlList.ts): 0 la lista está completa, 2 uso incorrecto, 3 la lista
 * sale pero puede estar incompleta, 4 no hay lista. `attest verify`: 0 todas las
 * llaves tienen nivel, 1 alguna no, 2 uso incorrecto, 4 no se pudo leer un archivo.
 * `redeem`: 0 el sobre está pagado, 1 no se puede cobrar, 2 uso incorrecto, 3 se
 * puede volver a intentar, 4 no se pudo leer algo o no se pudo firmar.
 */
import { parseArgs } from "node:util";
import { AuditLog } from "../audit/log.js";
import { MAX_LEDGER } from "../config.js";
import { createBackup } from "../db/backup.js";
import { isDbError } from "../db/errors.js";
import { type Migration, ensureSchemaReady, migrate } from "../db/migrate.js";
import { type Db, openDatabase } from "../db/open.js";
import { resolveDatabasePath } from "../db/path.js";
import { restoreBackup } from "../db/restore.js";
import { type Job, type JobState, Journal, type StoredError } from "../journal/store.js";
import { REDEEM_JOB_KIND } from "../pockets/settlements.js";
import { sqliteState } from "../state.js";
import type { RpcLike } from "../stellar/submit.js";
import { VERSION } from "../version.js";
import { type AttestFlags, runAttest } from "./attest.js";
import { CliUsageError, type InvitesFlags, runInvites } from "./invites.js";
import { runReconcile } from "./reconcile.js";
import { type RedeemFlags, type RunProgram, runRedeem } from "./redeem.js";
import { runTtlList } from "./ttlList.js";

export interface CliIo {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Reloj inyectable (milisegundos Unix). */
  now?: (() => number) | undefined;
  /** Lista de migraciones inyectable. Solo para los tests; por defecto, la del código. */
  migrations?: readonly Migration[] | undefined;
  /** `fetch` inyectable, para `invites` y `attest`. Solo para los tests. */
  fetch?: typeof fetch | undefined;
  /** Espera entre reintentos, para `invites issue` y `redeem`. Solo para los tests. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** El RPC de Stellar y la CLI de Stellar, para `redeem`. Solo para los tests. */
  rpc?: RpcLike | undefined;
  stellar?: RunProgram | undefined;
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
  raiz-relayer audit verify         Recorre la cadena de auditoría y falla en la primera fila alterada o que
                                    falte, y si la tabla tiene alguna fila fuera de la cadena.
                                    --checkpoint <n>:<hash> la compara además con un punto de control
                                    guardado fuera (lo que publicó /v1/health en audit.count y audit.head).
  raiz-relayer audit tail           Muestra los últimos eventos de auditoría. --limit <n> (20); --json.
  raiz-relayer audit reconcile      Cruza las credenciales que el Governance del despliegue (DEPLOYMENTS_FILE) emitió
                                    y revocó en la cadena, tal como las indexó el relayer, con los canjes y las
                                    revocaciones de la base (v2). Solo lectura y sin red.
                                      --from-ledger <n>          desde ese ledger (por defecto, lo más antiguo que se conoce)
                                      --to-ledger <n>            hasta ese ledger (por defecto, lo más reciente)
                                      --admin-territory <hex64>  territorio con admin propio: lo suyo va aparte (repetible)
                                      --json                     el informe en JSON
                                    Sale con 0 si todo cuadra y el rango está cubierto entero, 1 si hay descuadres,
                                    2 si el uso es incorrecto, 3 si no hay descuadres pero algo no se puede afirmar
                                    y 4 si no pudo conciliar.
  raiz-relayer audit ttl-list       Escribe por la salida estándar la lista de las credenciales vivas del Governance
                                    del despliegue (DEPLOYMENTS_FILE), según el índice de eventos, en el formato que
                                    lee la CLI de TTL del monorepo (raiz-ttl-list/1). El resumen y los avisos van por
                                    la salida de errores. Solo lectura y sin red.
                                      --from-ledger <n>          el índice debe cubrir desde ese ledger: el del despliegue
                                                                 del Governance (por defecto, lo más antiguo que se conoce)
                                    Sale con 0 si la lista está completa, 2 si el uso es incorrecto, 3 si la lista sale
                                    pero puede estar incompleta (huecos, o un índice que empezó tarde) y 4 si no hay
                                    lista (entonces la salida estándar queda vacía).

Invitaciones (desde la máquina del operador, contra un relayer por HTTP):
  raiz-relayer invites keygen       Crea la llave del operador. --out <archivo> guarda ahí la clave secreta
                                    (nunca sobrescribe); muestra la entrada pública para OPERATOR_KEYS.
                                    --key-id <id> le pone nombre (por defecto, op-<año>-<mes>).
  raiz-relayer invites issue        Genera códigos en esta máquina, sube solo sus hashes y los muestra una vez:
                                      --territory <hex64>      territorio para el que valen (el id del barrio)
                                      --count <n>              cuántos, de 1 a 500
                                      --expires-in <duración>  en cuánto vencen, de 5m a 90d (30m, 12h, 7d…)
                                    Los códigos salen por la salida estándar, uno por línea; --json.
  raiz-relayer invites list         Lista invitaciones (metadatos; nunca códigos). Filtros: --batch <id>,
                                    --issuer <id de llave>, --status <issued|reserved|redeemed|revoked>;
                                    --after <n> y --limit <n> (100) para paginar; --json.
  raiz-relayer invites revoke       Revoca lo que no esté canjeado. Una de: --ids <n,n,…>, --batch <id>,
                                    --issuer <id de llave> o --all.
  Conexión, para issue, list y revoke (opción o variable de entorno):
    --url <https://…>               RAIZ_RELAYER_URL          el relayer
    --key-id <id>                   RAIZ_OPERATOR_KEY_ID      tu llave, como está en OPERATOR_KEYS
    --audience <red>:<cuenta>       RAIZ_OPERATOR_AUDIENCE    la de ese relayer (invites.audience en /v1/health)
    --secret-file <archivo>         RAIZ_OPERATOR_SECRET_FILE la clave secreta de tu llave; o, sin archivo,
                                    RAIZ_OPERATOR_SECRET. No hay opción para escribirla en la orden.

Pago diferido (desde cualquier máquina, sin base ni relayer):
  raiz-relayer attest verify <archivo>
                                    Comprueba la atestación de las llaves de un bolsillo y dice el nivel de cada una:
                                    A si el hardware impone que firme una sola vez, B si lo impone Android, o rechazada.
                                    Descarga de Google la lista de revocación; sin ella, todo sale rechazado. El informe
                                    va en JSON por la salida estándar y el resumen, por la de errores.
                                      --contract <C…>            el contrato pocket
                                      --pocket <hex64>           el bolsillo de ese contrato
                                      --passphrase <texto>       la frase de la red (por defecto, la de testnet)
                                      --challenge <hex64>        el reto, en vez del bolsillo
                                      --app <paquete>:<sha256>   la app que creó las llaves y la huella de su firma (por
                                                                 defecto, RAÍZ, como la firman sus versiones publicadas)
                                      --at <fecha>               repite una verificación de otro día: 2026-12-26T18:00:00Z
                                      --revocation-list <archivo>  la repite con una lista guardada
                                    Sale con 0 si todas las llaves tienen nivel, 1 si alguna no, 2 si el uso es incorrecto
                                    y 4 si no pudo leer un archivo.
  raiz-relayer redeem               Cobra un sobre con tu cuenta de testnet, que paga la comisión. Antes comprueba lo mismo
                                    que el relayer. Necesita la CLI de Stellar, que es quien firma: aquí no llega la clave.
                                      --envelope <archivo>       el sobre: el JSON de POST /v1/envelopes, o el texto de su
                                                                 código QR (raiz:sobre:2:…)
                                      --source <identidad>       la identidad de la CLI de Stellar con la que se firma
                                    El resultado va en JSON por la salida estándar. Sale con 0 si el sobre está pagado,
                                    1 si no se puede cobrar, 2 si el uso es incorrecto, 3 si se puede volver a intentar
                                    y 4 si no pudo leer algo o no pudo firmar.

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
  if (r.setAside !== null) io.out(`  la base anterior estaba dañada: quedó apartada en ${r.setAside}`);
  return 0;
}

const JOB_STATES: readonly JobState[] = ["accepted", "in_flight", "succeeded", "failed", "aborted", "needs_review"];

function isJobState(value: string): value is JobState {
  return (JOB_STATES as readonly string[]).includes(value);
}

/**
 * Una base que ya existe y está al día. `jobs` y `audit` nunca crean ni migran
 * una base: se abre primero en solo lectura, porque abrirla para escribir
 * crearía un archivo vacío si la ruta está mal escrita.
 */
function openCurrent(dbPath: string, readOnly: boolean, io: CliIo): Db {
  let db = openDatabase(dbPath, { readOnly: true });
  try {
    ensureSchemaReady(db, { migrateOnStart: false, migrations: io.migrations });
    if (!readOnly) {
      db.close();
      db = openDatabase(dbPath);
    }
    return db;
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
  const db = openCurrent(dbPath, true, io);
  try {
    const journal = new Journal(db, { now: io.now });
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

/**
 * Cierra a mano una tarea en revisión. Pasa por el estado completo y no solo
 * por el diario: si la tarea es el canje de una invitación, la invitación se
 * cierra con ella (queda canjeada o vuelve a quedar libre), y la decisión queda
 * en la auditoría. Todo en una sola transacción.
 */
function cmdJobsSettle(dbPath: string, id: number, outcome: { applied: true; ledger: number } | { applied: false }, io: CliIo): number {
  const db = openCurrent(dbPath, false, io);
  try {
    const state = sqliteState(db, { now: io.now });
    const journal = state.journal;
    // `--applied` haría que la pasarela diera el sobre por pagado sin volver a mirar la cadena.
    if (outcome.applied && journal.get(id)?.kind === REDEEM_JOB_KIND) {
      io.err(
        `Error: la tarea #${id} es el cobro de un sobre. Ciérrala con --not-applied, también si se aplicó o si no lo pudiste comprobar: ` +
          "si el sobre está pagado lo dirá la cadena, y el contrato no lo paga dos veces.",
      );
      return 1;
    }
    const found = state.atomic((): Job | undefined | "settled" => {
      const job = journal.get(id);
      const attempt = journal.attempts(id).at(-1);
      if (job === undefined || job.state !== "needs_review" || attempt === undefined) return job;
      state.audit.append({
        kind: "job.settled",
        // Quien tiene esta terminal y el archivo de la base. No hay una llave que lo firme.
        actor: "operator:cli",
        subject: `job:${id}`,
        detail: { jobKind: job.kind, applied: outcome.applied, ledger: outcome.applied ? outcome.ledger : null, txHash: attempt.txHash },
      });
      if (!journal.settleByOperator(id, outcome)) throw new Error(`La tarea #${id} no se pudo cerrar: el diario no la aceptó.`);
      return "settled";
    });
    if (found === undefined) {
      io.err(`Error: no existe la tarea #${id}.`);
      return 1;
    }
    if (found !== "settled") {
      io.err(
        `Error: la tarea #${id} está en estado ${found.state}. Solo se cierran a mano las que están en revisión (needs_review).`,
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

const CHECKPOINT_RE = /^([1-9]\d{0,14}):([0-9a-fA-F]{64})$/;

function cmdAuditVerify(dbPath: string, checkpoint: { count: number; head: string } | undefined, io: CliIo): number {
  const db = openCurrent(dbPath, true, io);
  try {
    const result = new AuditLog(db).verify(checkpoint);
    if (!result.ok) {
      io.err(
        result.brokenAt === null
          ? `Error: la auditoría NO cuadra con el punto de control: ${result.reason}.`
          : `Error: la auditoría NO cuadra. Evento #${result.brokenAt}: ${result.reason}.`,
      );
      io.err(`  Eventos que sí cuadran, desde el primero: ${result.verified}.`);
      return 1;
    }
    if (result.head === null) {
      io.out("La auditoría no tiene eventos.");
      return 0;
    }
    io.out(`Auditoría íntegra: ${result.count} ${result.count === 1 ? "evento" : "eventos"}, cada uno encadenado con el anterior.`);
    if (checkpoint !== undefined) io.out(`  El punto de control ${checkpoint.count}:${checkpoint.head} sigue en la cadena.`);
    // Lo que conviene guardar fuera de esta máquina para la próxima vez.
    io.out(`  Punto de control de ahora: ${result.count}:${result.head}`);
    if (checkpoint === undefined) {
      io.out("  Sin --checkpoint esto no detecta una cadena recortada o reescrita entera: para eso hace falta un punto de control guardado fuera.");
    }
    return 0;
  } finally {
    db.close();
  }
}

function cmdAuditTail(dbPath: string, opts: { limit: number; json: boolean }, io: CliIo): number {
  const db = openCurrent(dbPath, true, io);
  try {
    const events = new AuditLog(db).tail(opts.limit);
    if (opts.json) {
      io.out(JSON.stringify(events, null, 2));
      return 0;
    }
    if (events.length === 0) {
      io.out("La auditoría no tiene eventos.");
      return 0;
    }
    for (const e of events) {
      io.out(`#${e.id}  ${iso(e.at)}  ${e.kind}  ${e.actor}  ${e.subject ?? "-"}  ${JSON.stringify(e.detail)}${e.requestId === null ? "" : `  petición ${e.requestId}`}`);
    }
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

/** Un número de ledger: de 1 a MAX_LEDGER; `undefined` si no lo es. */
function parseLedger(text: string | undefined): number | undefined {
  const n = parseCount(text);
  return n === undefined || n < 1 || n > MAX_LEDGER ? undefined : n;
}

const TERRITORY_ID_RE = /^[0-9a-fA-F]{64}$/;

type Flags = InvitesFlags & AttestFlags & RedeemFlags & {
  db?: string;
  help?: boolean;
  version?: boolean;
  state?: string;
  applied?: boolean;
  "not-applied"?: boolean;
  ledger?: string;
  checkpoint?: string;
  "from-ledger"?: string;
  "to-ledger"?: string;
  "admin-territory"?: string[];
};

interface Parsed {
  values: Flags;
  command: string | undefined;
  rest: string[];
}

const CONNECTION_OPTIONS: readonly string[] = ["url", "key-id", "audience", "secret-file"];

/**
 * Las opciones que admite cada orden. `parseArgs` las conoce todas juntas; sin
 * esta tabla, una opción de otra orden se aceptaría en silencio y, por ejemplo,
 * `invites list --state issued` listaría todo sin filtrar.
 */
const OPTIONS_OF: Readonly<Record<string, readonly string[]>> = {
  migrate: ["db"],
  backup: ["db"],
  restore: ["db"],
  "jobs list": ["db", "state", "limit", "json"],
  "jobs settle": ["db", "applied", "not-applied", "ledger"],
  "audit verify": ["db", "checkpoint"],
  "audit tail": ["db", "limit", "json"],
  "audit reconcile": ["db", "from-ledger", "to-ledger", "admin-territory", "json"],
  "audit ttl-list": ["db", "from-ledger"],
  "invites keygen": ["out", "key-id"],
  "invites issue": [...CONNECTION_OPTIONS, "territory", "count", "expires-in", "json"],
  "invites list": [...CONNECTION_OPTIONS, "batch", "issuer", "status", "after", "limit", "json"],
  "invites revoke": [...CONNECTION_OPTIONS, "ids", "batch", "issuer", "all", "json"],
  "attest verify": ["contract", "pocket", "passphrase", "challenge", "app", "at", "revocation-list"],
  redeem: ["envelope", "source"],
};

/** La primera opción que no va con esa orden, si hay alguna. */
function strayOption(parsed: Parsed): string | undefined {
  const [action] = parsed.rest;
  const order = parsed.command !== undefined && Object.hasOwn(OPTIONS_OF, parsed.command) ? parsed.command : `${parsed.command ?? ""} ${action ?? ""}`;
  const allowed = Object.hasOwn(OPTIONS_OF, order) ? OPTIONS_OF[order] : undefined;
  if (allowed === undefined) return undefined;
  const stray = Object.keys(parsed.values).find((name) => !allowed.includes(name));
  return stray === undefined ? undefined : `la opción --${stray} no va con ${order}.`;
}

function usage(io: CliIo, message: string): number {
  io.err(`Uso incorrecto: ${message}`);
  io.err(USAGE);
  return 2;
}

/** Lee la línea de órdenes. Devuelve un código de salida si ya no hay nada más que hacer (ayuda, versión, uso incorrecto). */
function parseCli(argv: readonly string[], io: CliIo): Parsed | number {
  let parsed: { values: Flags; positionals: string[] };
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
        checkpoint: { type: "string" },
        "from-ledger": { type: "string" },
        "to-ledger": { type: "string" },
        "admin-territory": { type: "string", multiple: true },
        url: { type: "string" },
        "key-id": { type: "string" },
        audience: { type: "string" },
        "secret-file": { type: "string" },
        territory: { type: "string" },
        count: { type: "string" },
        "expires-in": { type: "string" },
        batch: { type: "string" },
        issuer: { type: "string" },
        status: { type: "string" },
        after: { type: "string" },
        ids: { type: "string" },
        all: { type: "boolean" },
        out: { type: "string" },
        contract: { type: "string" },
        pocket: { type: "string" },
        passphrase: { type: "string" },
        challenge: { type: "string" },
        app: { type: "string" },
        at: { type: "string" },
        "revocation-list": { type: "string" },
        envelope: { type: "string" },
        source: { type: "string" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (e) {
    return usage(io, (e as Error).message);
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
  const result: Parsed = { values, command, rest };
  const stray = strayOption(result);
  return stray === undefined ? result : usage(io, stray);
}

/** Las órdenes que usan la red. */
const REMOTE = { invites: runInvites, attest: runAttest, redeem: runRedeem } as const;

/**
 * Ejecuta una orden que trabaja sobre la base de esta máquina y devuelve el
 * código de salida. No llama a `process.exit`. Es síncrono: `invites`, `attest` y
 * `redeem`, que usan la red, van por `runCliAsync`.
 */
export function runCli(argv: readonly string[], io: CliIo): number {
  const parsed = parseCli(argv, io);
  if (typeof parsed === "number") return parsed;
  if (parsed.command !== undefined && Object.hasOwn(REMOTE, parsed.command)) throw new TypeError(`\`${parsed.command}\` es asíncrono: se ejecuta con runCliAsync.`);
  return runLocal(parsed, io);
}

/** El CLI completo: la entrada del binario. No llama a `process.exit`. */
export async function runCliAsync(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseCli(argv, io);
  if (typeof parsed === "number") return parsed;
  const remote = parsed.command !== undefined && Object.hasOwn(REMOTE, parsed.command) ? REMOTE[parsed.command as keyof typeof REMOTE] : undefined;
  if (remote === undefined) return runLocal(parsed, io);
  const [action, ...extra] = parsed.rest;
  try {
    return await remote(action, extra, parsed.values, io);
  } catch (e) {
    if (e instanceof CliUsageError) return usage(io, e.message);
    throw e;
  }
}

function runLocal({ values, command, rest }: Parsed, io: CliIo): number {
  const dbPath = resolveDatabasePath(values.db ?? io.env.DATABASE_PATH);
  const usageError = (message: string): number => usage(io, message);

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
      case "audit": {
        const [action, ...args] = rest;
        if (action === "verify") {
          if (args.length > 0) return usageError("audit verify no recibe argumentos.");
          const match = values.checkpoint === undefined ? null : CHECKPOINT_RE.exec(values.checkpoint);
          if (values.checkpoint !== undefined && match === null) {
            return usageError("--checkpoint tiene la forma <número de eventos>:<hash de la cabeza, 64 caracteres hex>.");
          }
          const checkpoint = match === null ? undefined : { count: Number(match[1]), head: (match[2] ?? "").toLowerCase() };
          return cmdAuditVerify(dbPath, checkpoint, io);
        }
        if (action === "tail") {
          if (args.length > 0) return usageError("audit tail no recibe argumentos.");
          const limit = values.limit === undefined ? 20 : parseCount(values.limit);
          if (limit === undefined || limit < 1) return usageError("--limit debe ser un entero mayor que cero.");
          return cmdAuditTail(dbPath, { limit, json: values.json === true }, io);
        }
        if (action === "reconcile") {
          if (args.length > 0) return usageError("audit reconcile no recibe argumentos.");
          const fromLedger = parseLedger(values["from-ledger"]);
          const toLedger = parseLedger(values["to-ledger"]);
          for (const [option, text, parsed] of [
            ["--from-ledger", values["from-ledger"], fromLedger],
            ["--to-ledger", values["to-ledger"], toLedger],
          ] as const) {
            if (text !== undefined && parsed === undefined) return usageError(`${option} debe ser un número de ledger: un entero de 1 a ${MAX_LEDGER}.`);
          }
          if (fromLedger !== undefined && toLedger !== undefined && fromLedger > toLedger) {
            return usageError("--from-ledger no puede ser mayor que --to-ledger.");
          }
          const adminTerritories = values["admin-territory"] ?? [];
          if (adminTerritories.some((territory) => !TERRITORY_ID_RE.test(territory))) {
            return usageError("--admin-territory es el id de un territorio: 64 caracteres hex.");
          }
          return runReconcile(() => openCurrent(dbPath, true, io), { fromLedger, toLedger, adminTerritories, json: values.json === true }, io);
        }
        if (action === "ttl-list") {
          if (args.length > 0) return usageError("audit ttl-list no recibe argumentos.");
          const fromLedger = parseLedger(values["from-ledger"]);
          if (values["from-ledger"] !== undefined && fromLedger === undefined) {
            return usageError(`--from-ledger debe ser un número de ledger: un entero de 1 a ${MAX_LEDGER}.`);
          }
          return runTtlList(() => openCurrent(dbPath, true, io), { fromLedger }, io);
        }
        return usageError("audit recibe una acción: verify, tail, reconcile o ttl-list.");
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
