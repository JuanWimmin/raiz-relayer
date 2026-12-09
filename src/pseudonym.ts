/**
 * Seudónimo diario de la IP del cliente.
 *
 * La IP nunca se guarda ni se escribe en un log. Lo que se guarda (como clave de
 * los cupos por IP) y lo que sale en los logs es
 *
 *     HMAC-SHA-256(sal del día, IP normalizada), recortado a 22 caracteres base64url
 *
 * La sal es aleatoria, una por día UTC, y vive en la tabla `daily_salts`. Se
 * borra a los dos días (`SALT_RETENTION_DAYS`): desde entonces nadie, tampoco
 * quien opera el relayer, puede comprobar a qué IP correspondía un seudónimo.
 *
 * Es seudonimización, no anonimato. Mientras la sal existe, quien tenga la base
 * puede probar las 2^32 direcciones IPv4 y dar con la que produce un seudónimo.
 * Lo que se gana: un log o un respaldo filtrados no traen direcciones IP, y
 * pasados dos días el vínculo ya no se puede reconstruir.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { Db, Statement } from "./db/open.js";

const DAY_MS = 86_400_000;

export const SALT_BYTES = 32;
export const PSEUDONYM_LENGTH = 22;
/** Días que se conserva una sal: la de hoy y la de ayer. */
export const SALT_RETENTION_DAYS = 2;

/** Día UTC de un instante en milisegundos Unix: días enteros desde 1970. */
export function utcDay(ms: number): number {
  return Math.floor(ms / DAY_MS);
}

export interface SaltStore {
  /** Sal del día. La crea si no existe; pedirla otra vez devuelve la misma. */
  saltFor(day: number): Uint8Array;
  /** Borra las sales de los días anteriores a `day`. Devuelve cuántas. */
  purgeBefore(day: number): number;
  /** Días que tienen sal guardada, en orden. */
  days(): number[];
}

export class MemorySaltStore implements SaltStore {
  private readonly salts = new Map<number, Uint8Array>();

  saltFor(day: number): Uint8Array {
    let salt = this.salts.get(day);
    if (salt === undefined) {
      salt = randomBytes(SALT_BYTES);
      this.salts.set(day, salt);
    }
    return salt;
  }

  purgeBefore(day: number): number {
    let removed = 0;
    for (const stored of this.salts.keys()) {
      if (stored < day) {
        this.salts.delete(stored);
        removed += 1;
      }
    }
    return removed;
  }

  days(): number[] {
    return [...this.salts.keys()].sort((a, b) => a - b);
  }
}

export class SqliteSaltStore implements SaltStore {
  private readonly selectSalt: Statement<{ salt: Uint8Array }>;
  private readonly insertSalt: Statement;
  private readonly deleteBefore: Statement;
  private readonly selectDays: Statement<{ day: number }>;

  constructor(db: Db) {
    this.selectSalt = db.prepare<{ salt: Uint8Array }>("SELECT salt FROM daily_salts WHERE day = ?");
    // Si dos procesos piden la sal del mismo día a la vez, gana el primero y los dos leen la misma.
    this.insertSalt = db.prepare("INSERT INTO daily_salts (day, salt) VALUES (?, ?) ON CONFLICT (day) DO NOTHING");
    this.deleteBefore = db.prepare("DELETE FROM daily_salts WHERE day < ?");
    this.selectDays = db.prepare<{ day: number }>("SELECT day FROM daily_salts ORDER BY day");
  }

  saltFor(day: number): Uint8Array {
    const found = this.selectSalt.get([day]);
    if (found !== undefined) return found.salt;
    this.insertSalt.run([day, randomBytes(SALT_BYTES)]);
    return this.selectSalt.get([day])!.salt;
  }

  purgeBefore(day: number): number {
    return this.deleteBefore.run([day]).changes;
  }

  days(): number[] {
    return this.selectDays.all().map((row) => row.day);
  }
}

/** Calcula el seudónimo del día. La sal del día en curso se guarda en memoria. */
export class ClientPseudonyms {
  private readonly salts: SaltStore;
  private readonly now: () => number;
  private current: { day: number; salt: Uint8Array } | undefined;

  constructor(salts: SaltStore, now: () => number = Date.now) {
    this.salts = salts;
    this.now = now;
  }

  /** Seudónimo de hoy para una IP ya normalizada (`normalizeIp`). */
  of(ip: string): string {
    const day = utcDay(this.now());
    if (this.current?.day !== day) this.current = { day, salt: this.salts.saltFor(day) };
    return createHmac("sha256", this.current.salt).update(ip, "utf8").digest("base64url").slice(0, PSEUDONYM_LENGTH);
  }
}
