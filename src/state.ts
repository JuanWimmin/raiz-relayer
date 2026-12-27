/**
 * El estado que el relayer guarda entre peticiones, y dónde.
 *
 * El servidor lo guarda en la base de datos (`sqliteState`): sobrevive a un
 * reinicio. `memoryState` es para tests que no necesitan disco; con él nada
 * sobrevive al proceso.
 *
 * El diario de tareas, las invitaciones, las llaves del operador, la auditoría
 * (con las revocaciones de credenciales que se leen de ella), el índice de
 * eventos y los recibos y los cobros del pago diferido no tienen una versión
 * propia en memoria: en `memoryState` corren sobre una base SQLite en memoria, con
 * el mismo esquema. Así sus reglas están escritas una sola vez.
 */
import { AuditLog } from "./audit/log.js";
import { CredentialRevocations } from "./credentials/revocations.js";
import { migrate } from "./db/migrate.js";
import { type Db, openMemoryDatabase } from "./db/open.js";
import { transaction } from "./db/tx.js";
import { EventStore } from "./events/store.js";
import { InviteStore } from "./invites/store.js";
import { Journal } from "./journal/store.js";
import { OperatorKeys } from "./operator/keys.js";
import { SettlementStore } from "./pockets/settlements.js";
import { ReceiptStore } from "./pockets/store.js";
import { MemorySaltStore, type SaltStore, SqliteSaltStore } from "./pseudonym.js";
import { MemoryQuotaStore, type QuotaStore, SqliteQuotaStore } from "./quotaStore.js";

export interface RelayerState {
  /** La base de datos, o `null` si el estado vive en memoria. */
  db: Db | null;
  /** Ventanas de los cupos. */
  quotas: QuotaStore;
  /** Sales diarias del seudónimo de IP. */
  salts: SaltStore;
  /** Diario de tareas: llaves de idempotencia, sobres firmados y su resultado. */
  journal: Journal;
  /** Registro de auditoría: solo inserción, encadenado. */
  audit: AuditLog;
  /** Llaves del operador (solo las públicas) y nonces de sus peticiones. */
  operatorKeys: OperatorKeys;
  /** Invitaciones. Está suscrito al diario: el resultado de un canje se anota con el de su tarea. */
  invites: InviteStore;
  /** Índice de eventos de los contratos: fuentes, eventos decodificados y huecos. */
  events: EventStore;
  /** Revocaciones de credenciales de v2. Está suscrito al diario: cada revocación aplicada queda en la auditoría. */
  revocations: CredentialRevocations;
  /** Recibos del pago diferido que firmó este relayer. */
  receipts: ReceiptStore;
  /** Sobres del pago diferido que cobró este relayer. Está suscrito al diario: el resultado se anota con el de su tarea. */
  settlements: SettlementStore;
  /**
   * Corre `fn` como una sola unidad sobre todo el estado: si lanza, no queda
   * nada de lo que escribió (ni cupos consumidos ni tareas registradas). `fn`
   * es síncrona. Se puede llamar desde dentro de otra unidad.
   */
  atomic<T>(fn: () => T): T;
}

export interface StateOptions {
  /** Reloj inyectable (milisegundos Unix) para el diario, las invitaciones y la auditoría. */
  now?: (() => number) | undefined;
}

/** Lo que vive siempre en una base SQLite, sea un archivo o esté en memoria. */
function onDatabase(
  db: Db,
  opts: StateOptions,
): Pick<RelayerState, "journal" | "audit" | "operatorKeys" | "invites" | "events" | "revocations" | "receipts" | "settlements"> {
  const journal = new Journal(db, { now: opts.now });
  const audit = new AuditLog(db, { now: opts.now });
  const operatorKeys = new OperatorKeys(db, { audit, now: opts.now });
  const invites = new InviteStore(db, { audit, now: opts.now });
  journal.subscribe((job) => invites.onJobClosed(job));
  // El sobre de un canje cuya invitación ya no se puede canjear no se reenvía.
  journal.guardResend((attempt) => invites.haltReason(attempt.jobId) === undefined);
  const revocations = new CredentialRevocations({ audit });
  journal.subscribe((job) => revocations.onJobClosed(job));
  const events = new EventStore(db, { now: opts.now });
  const receipts = new ReceiptStore(db, { now: opts.now });
  const settlements = new SettlementStore(db, { now: opts.now });
  journal.subscribe((job) => settlements.onJobClosed(job));
  return { journal, audit, operatorKeys, invites, events, revocations, receipts, settlements };
}

export function sqliteState(db: Db, opts: StateOptions = {}): RelayerState {
  return {
    db,
    quotas: new SqliteQuotaStore(db),
    salts: new SqliteSaltStore(db),
    ...onDatabase(db, opts),
    atomic: (fn) => (db.inTransaction ? fn() : transaction(db, fn)),
  };
}

export function memoryState(opts: StateOptions = {}): RelayerState {
  const quotas = new MemoryQuotaStore();
  const memoryDb = openMemoryDatabase();
  migrate(memoryDb);
  return {
    db: null,
    quotas,
    salts: new MemorySaltStore(),
    ...onDatabase(memoryDb, opts),
    // Los cupos deshacen lo suyo si `fn` lanza, y la base en memoria, lo demás.
    atomic: (fn) => quotas.atomic(() => (memoryDb.inTransaction ? fn() : transaction(memoryDb, fn))),
  };
}
