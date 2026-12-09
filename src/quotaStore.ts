/**
 * Dónde se guardan las ventanas de los cupos (`RateLimiter`, src/rateLimit.ts).
 *
 * Dos almacenes con el mismo contrato:
 *  - `SqliteQuotaStore`: la tabla `quota_windows`. Es el que usa el servidor: un
 *    cupo consumido sigue consumido después de un reinicio.
 *  - `MemoryQuotaStore`: un mapa en memoria, para tests que no necesitan disco.
 *
 * `atomic` es lo que hace que "revisar todos los cupos y consumirlos" sea una
 * sola unidad: o queda escrito todo, o nada. En SQLite es una transacción
 * (`BEGIN IMMEDIATE`), así que también vale entre procesos.
 */
import type { Db, Statement } from "./db/open.js";
import { transaction } from "./db/tx.js";

export interface QuotaWindow {
  count: number;
  windowStart: number;
  windowEnd: number;
}

export interface QuotaStore {
  /** La ventana guardada para (bucket, key), vigente o ya vencida. */
  get(bucket: string, key: string): QuotaWindow | undefined;
  /** Crea la ventana o reemplaza la que había. */
  put(bucket: string, key: string, window: QuotaWindow): void;
  /** Borra las ventanas que terminaron en `now` o antes. Devuelve cuántas. */
  purgeExpired(now: number): number;
  /** Número de ventanas guardadas. */
  size(): number;
  /**
   * Corre `fn` como una unidad: si lanza, nada de lo que escribió queda. Se
   * puede llamar desde dentro de otra unidad (se une a ella). `fn` es síncrona.
   */
  atomic<T>(fn: () => T): T;
}

function idOf(bucket: string, key: string): string {
  return `${bucket}\0${key}`;
}

export class MemoryQuotaStore implements QuotaStore {
  private entries = new Map<string, QuotaWindow>();
  private inUnit = false;

  get(bucket: string, key: string): QuotaWindow | undefined {
    const window = this.entries.get(idOf(bucket, key));
    return window === undefined ? undefined : { ...window };
  }

  put(bucket: string, key: string, window: QuotaWindow): void {
    this.entries.set(idOf(bucket, key), { ...window });
  }

  purgeExpired(now: number): number {
    let removed = 0;
    for (const [id, window] of this.entries) {
      if (window.windowEnd <= now) {
        this.entries.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  size(): number {
    return this.entries.size;
  }

  atomic<T>(fn: () => T): T {
    if (this.inUnit) return fn();
    // Las ventanas guardadas no se modifican en sitio (`get` y `put` trabajan
    // con copias): para deshacer basta con volver al mapa de antes.
    const before = new Map(this.entries);
    this.inUnit = true;
    try {
      return fn();
    } catch (e) {
      this.entries = before;
      throw e;
    } finally {
      this.inUnit = false;
    }
  }
}

export class SqliteQuotaStore implements QuotaStore {
  private readonly db: Db;
  private readonly selectWindow: Statement<QuotaWindow>;
  private readonly upsertWindow: Statement;
  private readonly deleteExpired: Statement;
  private readonly countWindows: Statement<{ n: number }>;

  constructor(db: Db) {
    this.db = db;
    this.selectWindow = db.prepare<QuotaWindow>(
      "SELECT count, window_start AS windowStart, window_end AS windowEnd FROM quota_windows WHERE bucket = ? AND key = ?",
    );
    this.upsertWindow = db.prepare(
      `INSERT INTO quota_windows (bucket, key, window_start, window_end, count) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (bucket, key) DO UPDATE SET
         window_start = excluded.window_start, window_end = excluded.window_end, count = excluded.count`,
    );
    this.deleteExpired = db.prepare("DELETE FROM quota_windows WHERE window_end <= ?");
    this.countWindows = db.prepare<{ n: number }>("SELECT count(*) AS n FROM quota_windows");
  }

  get(bucket: string, key: string): QuotaWindow | undefined {
    return this.selectWindow.get([bucket, key]);
  }

  put(bucket: string, key: string, window: QuotaWindow): void {
    this.upsertWindow.run([bucket, key, window.windowStart, window.windowEnd, window.count]);
  }

  purgeExpired(now: number): number {
    return this.deleteExpired.run([now]).changes;
  }

  size(): number {
    return this.countWindows.get()!.n;
  }

  atomic<T>(fn: () => T): T {
    return this.db.inTransaction ? fn() : transaction(this.db, fn);
  }
}
