/**
 * El estado que el relayer guarda entre peticiones, y dónde.
 *
 * El servidor lo guarda en la base de datos (`sqliteState`): sobrevive a un
 * reinicio. `memoryState` es para tests que no necesitan disco; con él nada
 * sobrevive al proceso.
 */
import type { Db } from "./db/open.js";
import { MemorySaltStore, type SaltStore, SqliteSaltStore } from "./pseudonym.js";
import { MemoryQuotaStore, type QuotaStore, SqliteQuotaStore } from "./quotaStore.js";

export interface RelayerState {
  /** La base de datos, o `null` si el estado vive en memoria. */
  db: Db | null;
  /** Ventanas de los cupos. */
  quotas: QuotaStore;
  /** Sales diarias del seudónimo de IP. */
  salts: SaltStore;
}

export function sqliteState(db: Db): RelayerState {
  return { db, quotas: new SqliteQuotaStore(db), salts: new SqliteSaltStore(db) };
}

export function memoryState(): RelayerState {
  return { db: null, quotas: new MemoryQuotaStore(), salts: new MemorySaltStore() };
}
