/**
 * El estado que el relayer guarda entre peticiones, y dónde.
 *
 * El servidor lo guarda en la base de datos (`sqliteState`): sobrevive a un
 * reinicio. `memoryState` es para tests que no necesitan disco; con él nada
 * sobrevive al proceso.
 *
 * El diario de tareas no tiene una versión propia en memoria: en `memoryState`
 * corre sobre una base SQLite en memoria, con el mismo esquema. Así sus reglas
 * están escritas una sola vez.
 */
import { migrate } from "./db/migrate.js";
import { type Db, openMemoryDatabase } from "./db/open.js";
import { transaction } from "./db/tx.js";
import { Journal } from "./journal/store.js";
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
  /**
   * Corre `fn` como una sola unidad sobre todo el estado: si lanza, no queda
   * nada de lo que escribió (ni cupos consumidos ni tareas registradas). `fn`
   * es síncrona. Se puede llamar desde dentro de otra unidad.
   */
  atomic<T>(fn: () => T): T;
}

export interface StateOptions {
  /** Reloj inyectable (milisegundos Unix) para el diario. */
  now?: (() => number) | undefined;
}

export function sqliteState(db: Db, opts: StateOptions = {}): RelayerState {
  return {
    db,
    quotas: new SqliteQuotaStore(db),
    salts: new SqliteSaltStore(db),
    journal: new Journal(db, { now: opts.now }),
    atomic: (fn) => (db.inTransaction ? fn() : transaction(db, fn)),
  };
}

export function memoryState(opts: StateOptions = {}): RelayerState {
  const quotas = new MemoryQuotaStore();
  const journalDb = openMemoryDatabase();
  migrate(journalDb);
  return {
    db: null,
    quotas,
    salts: new MemorySaltStore(),
    journal: new Journal(journalDb, { now: opts.now }),
    // Los cupos deshacen lo suyo si `fn` lanza, y la base en memoria, lo del diario.
    atomic: (fn) => quotas.atomic(() => (journalDb.inTransaction ? fn() : transaction(journalDb, fn))),
  };
}
