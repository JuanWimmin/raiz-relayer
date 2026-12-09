/**
 * Seudónimo diario de la IP (src/pseudonym.ts) y sus sales.
 */
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/open.js";
import {
  ClientPseudonyms,
  MemorySaltStore,
  PSEUDONYM_LENGTH,
  SALT_BYTES,
  SALT_RETENTION_DAYS,
  type SaltStore,
  SqliteSaltStore,
  utcDay,
} from "../src/pseudonym.js";
import { fakeClock, freshDatabase } from "./helpers/db.js";
import { closing, tmpDir } from "./helpers/tmp.js";

const DAY_MS = 86_400_000;
// 2026-12-01T12:00:00Z
const NOON = Date.UTC(2026, 11, 1, 12, 0, 0);

const STORES: [string, () => SaltStore][] = [
  ["memoria", () => new MemorySaltStore()],
  ["SQLite", () => new SqliteSaltStore(freshDatabase())],
];

/** Almacén con una sal conocida (bytes 00..1f) para cualquier día: para los vectores. */
const FIXED_SALT = Uint8Array.from({ length: 32 }, (_, i) => i);
const fixedSalts: SaltStore = { saltFor: () => FIXED_SALT, purgeBefore: () => 0, days: () => [] };

describe("seudónimo de la IP", () => {
  it("vectores: HMAC-SHA-256(sal, IP normalizada) en base64url, primeros 22 caracteres", () => {
    // Calculados aparte con dos implementaciones (Node y Python) para la sal 00..1f.
    const pseudonyms = new ClientPseudonyms(fixedSalts, () => NOON);
    expect(pseudonyms.of("203.0.113.10")).toBe("H-8s1TURC8ReZ6D-H0QK2L");
    expect(pseudonyms.of("2001:db8:1:2::/64")).toBe("7_moDq5rHBX1p-bF7NJDX_");
    expect(pseudonyms.of("unknown")).toBe("j9VqozLyL-FtDb3vZ5DIG8");
    expect(PSEUDONYM_LENGTH).toBe(22);
    expect(SALT_BYTES).toBe(32);
    expect(SALT_RETENTION_DAYS).toBe(2);
  });

  it("utcDay cuenta días UTC enteros desde 1970", () => {
    expect(utcDay(0)).toBe(0);
    expect(utcDay(DAY_MS - 1)).toBe(0);
    expect(utcDay(DAY_MS)).toBe(1);
    expect(utcDay(Date.UTC(2026, 11, 1, 23, 59, 59, 999))).toBe(utcDay(NOON));
    expect(utcDay(Date.UTC(2026, 11, 2))).toBe(utcDay(NOON) + 1);
  });

  it.each(STORES)("en %s: estable durante el día, distinto por IP, y otro al día siguiente", (_name, make) => {
    const clock = fakeClock(NOON);
    const salts = make();
    const pseudonyms = new ClientPseudonyms(salts, clock.now);

    const a = pseudonyms.of("203.0.113.10");
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(a).not.toContain("203");
    expect(pseudonyms.of("203.0.113.10")).toBe(a);
    expect(pseudonyms.of("203.0.113.11")).not.toBe(a);
    // Es la fórmula documentada, con la sal guardada de ese día.
    const salt = salts.saltFor(utcDay(NOON));
    expect(a).toBe(createHmac("sha256", salt).update("203.0.113.10").digest("base64url").slice(0, 22));

    clock.set(Date.UTC(2026, 11, 1, 23, 59, 59, 999));
    expect(pseudonyms.of("203.0.113.10")).toBe(a);
    clock.advance(1); // 00:00:00 UTC: otro día, otra sal, otro seudónimo
    const next = pseudonyms.of("203.0.113.10");
    expect(next).not.toBe(a);
    expect(salts.days()).toEqual([utcDay(NOON), utcDay(NOON) + 1]);
    // Otro objeto sobre el mismo almacén da lo mismo: la sal no vive solo en memoria.
    expect(new ClientPseudonyms(salts, clock.now).of("203.0.113.10")).toBe(next);
  });
});

describe.each(STORES)("sales diarias en %s", (_name, make) => {
  it("una sal por día: 32 bytes aleatorios, y pedirla otra vez devuelve la misma", () => {
    const salts = make();
    const one = salts.saltFor(20_000);
    expect(one).toHaveLength(32);
    expect(Buffer.from(salts.saltFor(20_000)).equals(Buffer.from(one))).toBe(true);
    const other = salts.saltFor(20_001);
    expect(Buffer.from(other).equals(Buffer.from(one))).toBe(false);
    expect(salts.days()).toEqual([20_000, 20_001]);
    // No es una sal trivial.
    expect(new Set(one).size).toBeGreaterThan(8);
  });

  it("purgeBefore borra las sales de los días anteriores, y solo esas", () => {
    const salts = make();
    for (const day of [10, 11, 12, 13]) salts.saltFor(day);
    expect(salts.purgeBefore(12)).toBe(2);
    expect(salts.days()).toEqual([12, 13]);
    expect(salts.purgeBefore(12)).toBe(0);
    // Una sal borrada no vuelve: si se pide otra vez ese día, es otra distinta.
    const before = Buffer.from(salts.saltFor(13));
    salts.purgeBefore(14);
    expect(Buffer.from(salts.saltFor(13)).equals(before)).toBe(false);
  });
});

describe("sales diarias en SQLite", () => {
  it("la sal sobrevive a cerrar y reabrir la base: el seudónimo de una IP no cambia con un reinicio", () => {
    const dir = tmpDir();
    const file = join(dir, "relayer.db");
    const first = freshDatabase(dir);
    const before = new ClientPseudonyms(new SqliteSaltStore(first), () => NOON).of("203.0.113.10");
    first.close();

    const second = closing(openDatabase(file));
    expect(new ClientPseudonyms(new SqliteSaltStore(second), () => NOON).of("203.0.113.10")).toBe(before);
    expect(second.prepare("SELECT day, length(salt) AS bytes FROM daily_salts").all()).toEqual([{ day: utcDay(NOON), bytes: 32 }]);
  });

  it("dos conexiones que piden la sal del mismo día reciben la misma", () => {
    const dir = tmpDir();
    const a = new SqliteSaltStore(freshDatabase(dir));
    const b = new SqliteSaltStore(closing(openDatabase(join(dir, "relayer.db"))));
    const fromA = Buffer.from(a.saltFor(20_000));
    expect(Buffer.from(b.saltFor(20_000)).equals(fromA)).toBe(true);
    const fromB = Buffer.from(b.saltFor(20_001));
    expect(Buffer.from(a.saltFor(20_001)).equals(fromB)).toBe(true);
  });
});
