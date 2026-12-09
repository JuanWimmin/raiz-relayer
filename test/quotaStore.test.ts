/**
 * Almacén de cupos (src/quotaStore.ts) y el limitador encima de él.
 *
 * Los mismos tests corren sobre los dos almacenes: el de memoria y el de
 * SQLite tienen que comportarse igual. Lo que solo tiene sentido con disco
 * (que el estado sobreviva) está en test/durability.test.ts.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/open.js";
import { MemoryQuotaStore, type QuotaStore, SqliteQuotaStore } from "../src/quotaStore.js";
import { DAY_MS, RateLimiter, makeLimits } from "../src/rateLimit.js";
import { fakeClock, freshDatabase } from "./helpers/db.js";
import { expectDbError } from "./helpers/expect.js";
import { closing, tmpDir } from "./helpers/tmp.js";

const TEN_MIN = 10 * 60_000;
// 2026-08-27T23:59:00Z
const NEAR_MIDNIGHT = Date.UTC(2026, 7, 27, 23, 59, 0);

const STORES: [string, () => QuotaStore][] = [
  ["memoria", () => new MemoryQuotaStore()],
  ["SQLite", () => new SqliteQuotaStore(freshDatabase())],
];

describe.each(STORES)("almacén de cupos en %s", (_name, make) => {
  it("guarda una ventana, la reemplaza y la lee; cubos y claves no se mezclan", () => {
    const store = make();
    expect(store.get("b", "k")).toBeUndefined();
    expect(store.size()).toBe(0);

    store.put("b", "k", { count: 1, windowStart: 100, windowEnd: 200 });
    store.put("b", "otra", { count: 7, windowStart: 0, windowEnd: 50 });
    store.put("otro", "k", { count: 9, windowStart: 5, windowEnd: 6 });
    expect(store.get("b", "k")).toEqual({ count: 1, windowStart: 100, windowEnd: 200 });
    expect(store.size()).toBe(3);

    store.put("b", "k", { count: 2, windowStart: 300, windowEnd: 400 });
    expect(store.get("b", "k")).toEqual({ count: 2, windowStart: 300, windowEnd: 400 });
    expect(store.get("b", "otra")).toEqual({ count: 7, windowStart: 0, windowEnd: 50 });
    expect(store.get("otro", "k")).toEqual({ count: 9, windowStart: 5, windowEnd: 6 });
    expect(store.size()).toBe(3);
    // El separador entre cubo y clave no deja que ("a", "b:c") se confunda con ("a:b", "c").
    store.put("a", "b:c", { count: 1, windowStart: 0, windowEnd: 1 });
    expect(store.get("a:b", "c")).toBeUndefined();
  });

  it("lo que devuelve `get` es una copia: cambiarla no cambia lo guardado", () => {
    const store = make();
    const window = { count: 1, windowStart: 0, windowEnd: 10 };
    store.put("b", "k", window);
    window.count = 99;
    store.get("b", "k")!.count = 77;
    expect(store.get("b", "k")).toEqual({ count: 1, windowStart: 0, windowEnd: 10 });
  });

  it("purgeExpired borra las ventanas que ya terminaron y deja las vigentes", () => {
    const store = make();
    store.put("b", "vencida", { count: 1, windowStart: 0, windowEnd: 100 });
    store.put("b", "justo-ahora", { count: 1, windowStart: 0, windowEnd: 150 });
    store.put("b", "vigente", { count: 1, windowStart: 0, windowEnd: 151 });
    expect(store.purgeExpired(150)).toBe(2);
    expect(store.size()).toBe(1);
    expect(store.get("b", "vigente")).toBeDefined();
    expect(store.purgeExpired(150)).toBe(0);
  });

  it("atomic: si la función lanza, nada de lo que escribió queda; si termina, queda todo", () => {
    const store = make();
    store.put("b", "previa", { count: 1, windowStart: 0, windowEnd: 10 });

    expect(() =>
      store.atomic(() => {
        store.put("b", "previa", { count: 2, windowStart: 0, windowEnd: 10 });
        store.put("b", "nueva", { count: 1, windowStart: 0, windowEnd: 10 });
        throw new Error("a medias");
      }),
    ).toThrow("a medias");
    expect(store.get("b", "previa")).toEqual({ count: 1, windowStart: 0, windowEnd: 10 });
    expect(store.get("b", "nueva")).toBeUndefined();

    const result = store.atomic(() => {
      store.put("b", "nueva", { count: 1, windowStart: 0, windowEnd: 10 });
      return "listo";
    });
    expect(result).toBe("listo");
    expect(store.size()).toBe(2);
  });

  it("atomic se puede anidar: la unidad de dentro se une a la de fuera y se deshace con ella", () => {
    const store = make();
    expect(() =>
      store.atomic(() => {
        store.atomic(() => store.put("b", "dentro", { count: 1, windowStart: 0, windowEnd: 10 }));
        // La de dentro ya "terminó", pero la de fuera falla: no queda nada.
        throw new Error("falla la de fuera");
      }),
    ).toThrow("falla la de fuera");
    expect(store.size()).toBe(0);
    // Después de un fallo el almacén sigue sirviendo.
    store.atomic(() => store.atomic(() => store.put("b", "dentro", { count: 1, windowStart: 0, windowEnd: 10 })));
    expect(store.size()).toBe(1);
  });
});

describe.each(STORES)("RateLimiter sobre %s", (_name, make) => {
  it("ventana fija desde el primer uso: se agota, espera lo que falta y se reabre", () => {
    const clock = fakeClock(1_000_000);
    const rl = new RateLimiter({ now: clock.now, store: make() });

    expect(rl.consume("faucet:addr", "GADDR", 1, TEN_MIN)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
    clock.advance(60_000);
    expect(rl.check("faucet:addr", "GADDR", 1, TEN_MIN)).toEqual({ allowed: false, remaining: 0, retryAfterMs: TEN_MIN - 60_000 });
    expect(rl.consume("faucet:addr", "GADDR", 1, TEN_MIN)).toEqual({ allowed: false, remaining: 0, retryAfterMs: TEN_MIN - 60_000 });
    // Otra clave no se entera.
    expect(rl.check("faucet:addr", "GOTRA", 1, TEN_MIN).allowed).toBe(true);

    clock.advance(TEN_MIN - 60_000 - 1);
    expect(rl.check("faucet:addr", "GADDR", 1, TEN_MIN).allowed).toBe(false);
    clock.advance(1);
    expect(rl.check("faucet:addr", "GADDR", 1, TEN_MIN)).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
    // La ventana nueva arranca en este uso, no donde terminó la anterior.
    clock.advance(5_000);
    expect(rl.consume("faucet:addr", "GADDR", 1, TEN_MIN).allowed).toBe(true);
    expect(rl.snapshot("faucet:addr", "GADDR", 1, TEN_MIN)).toEqual({ used: 1, remaining: 0, resetsInMs: TEN_MIN });
  });

  it("ventana diaria: es el día UTC y se reinicia a las 00:00", () => {
    const clock = fakeClock(NEAR_MIDNIGHT);
    const rl = new RateLimiter({ now: clock.now, store: make() });

    expect(rl.snapshot("faucet:day", "global", 2, DAY_MS)).toEqual({ used: 0, remaining: 2, resetsInMs: 60_000 });
    expect(rl.consume("faucet:day", "global", 2, DAY_MS)).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
    expect(rl.consume("faucet:day", "global", 2, DAY_MS)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
    expect(rl.check("faucet:day", "global", 2, DAY_MS)).toEqual({ allowed: false, remaining: 0, retryAfterMs: 60_000 });
    expect(rl.snapshot("faucet:day", "global", 2, DAY_MS)).toEqual({ used: 2, remaining: 0, resetsInMs: 60_000 });

    clock.advance(59_999);
    expect(rl.consume("faucet:day", "global", 2, DAY_MS).allowed).toBe(false);
    clock.advance(1); // 00:00:00 UTC del día siguiente
    expect(rl.snapshot("faucet:day", "global", 2, DAY_MS)).toEqual({ used: 0, remaining: 2, resetsInMs: DAY_MS });
    expect(rl.consume("faucet:day", "global", 2, DAY_MS)).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
  });

  it("check y snapshot no consumen ni escriben; consume sube hasta el máximo y ahí se queda", () => {
    const store = make();
    const rl = new RateLimiter({ now: () => 0, store });
    for (let i = 0; i < 5; i++) expect(rl.check("b", "k", 3, TEN_MIN).allowed).toBe(true);
    expect(rl.snapshot("b", "k", 3, TEN_MIN)).toEqual({ used: 0, remaining: 3, resetsInMs: 0 });
    expect(store.size()).toBe(0);

    expect(rl.consume("b", "k", 3, TEN_MIN).remaining).toBe(2);
    expect(rl.consume("b", "k", 3, TEN_MIN).remaining).toBe(1);
    expect(rl.consume("b", "k", 3, TEN_MIN).remaining).toBe(0);
    expect(rl.consume("b", "k", 3, TEN_MIN).allowed).toBe(false);
    expect(rl.consume("b", "k", 3, TEN_MIN).allowed).toBe(false);
    expect(store.get("b", "k")?.count).toBe(3);
  });

  it("un cupo de cero no deja pasar a nadie y no guarda nada", () => {
    const store = make();
    const rl = new RateLimiter({ now: () => NEAR_MIDNIGHT, store });
    expect(rl.check("b", "k", 0, DAY_MS)).toEqual({ allowed: false, remaining: 0, retryAfterMs: 60_000 });
    expect(rl.consume("b", "k", 0, DAY_MS)).toEqual({ allowed: false, remaining: 0, retryAfterMs: 60_000 });
    expect(store.size()).toBe(0);
  });

  it("una ventana vencida cuenta como si no existiera, y el barrido perezoso acaba borrándola", () => {
    const clock = fakeClock(0);
    const store = make();
    const rl = new RateLimiter({ now: clock.now, store });
    for (let i = 0; i < 100; i++) rl.consume("b", `viejo${i}`, 1, 1_000);
    clock.advance(2_000);
    // Vencidas: ya no limitan, aunque sigan guardadas.
    expect(rl.check("b", "viejo0", 1, 1_000).allowed).toBe(true);
    expect(rl.size()).toBe(100);
    // El barrido corre cada 256 consumos.
    for (let i = 0; i < 156; i++) rl.consume("b", `nuevo${i}`, 1, 60_000);
    expect(rl.size()).toBe(156);
    expect(store.get("b", "viejo0")).toBeUndefined();
  });

  it("atomic: varios cupos se consumen todos o ninguno", () => {
    const clock = fakeClock(NEAR_MIDNIGHT);
    const store = make();
    const rl = new RateLimiter({ now: clock.now, store });
    const limits = makeLimits(
      {
        rates: {
          faucetPerAddressWindowMs: TEN_MIN,
          faucetDaily: 5,
          registerDaily: 5,
          mintDaily: 5,
          vaultDaily: 5,
          perIpPerMinute: 60,
          faucetPerIpDaily: 5,
          registerPerIpDaily: 5,
          vaultPerIpDaily: 5,
          redeemFailuresPerIpPerHour: 5,
        },
      },
      rl,
    );

    expect(() =>
      limits.atomic(() => {
        expect(limits.faucetAddress("GADDR").consume().allowed).toBe(true);
        expect(limits.faucetDaily().consume().allowed).toBe(true);
        throw new Error("falla antes del tercero");
      }),
    ).toThrow("falla antes del tercero");
    expect(limits.faucetAddress("GADDR").snapshot().used).toBe(0);
    expect(limits.faucetDaily().snapshot().used).toBe(0);
    expect(store.size()).toBe(0);

    limits.atomic(() => {
      limits.faucetAddress("GADDR").consume();
      limits.faucetDaily().consume();
      limits.faucetPerIpDaily("seudonimo").consume();
    });
    expect(limits.faucetAddress("GADDR").check().allowed).toBe(false);
    expect(limits.faucetDaily().snapshot().used).toBe(1);
    expect(limits.faucetPerIpDaily("seudonimo").snapshot().used).toBe(1);
    expect(store.size()).toBe(3);
  });
});

describe("almacén de cupos en SQLite", () => {
  it("una ventana es una fila de quota_windows, con los tiempos en milisegundos", () => {
    const db = freshDatabase();
    const rl = new RateLimiter({ now: () => NEAR_MIDNIGHT, store: new SqliteQuotaStore(db) });
    rl.consume("faucet:day", "global", 50, DAY_MS);
    rl.consume("faucet:day", "global", 50, DAY_MS);
    rl.consume("faucet:addr", "GADDR", 1, TEN_MIN);

    const dayStart = Date.UTC(2026, 7, 27);
    expect(db.prepare("SELECT * FROM quota_windows ORDER BY bucket").all()).toEqual([
      { bucket: "faucet:addr", key: "GADDR", window_start: NEAR_MIDNIGHT, window_end: NEAR_MIDNIGHT + TEN_MIN, count: 1 },
      { bucket: "faucet:day", key: "global", window_start: dayStart, window_end: dayStart + DAY_MS, count: 2 },
    ]);
  });

  it("dos conexiones a la misma base ven el mismo contador: no hay copia en memoria que se desfase", () => {
    const dir = tmpDir();
    const a = new RateLimiter({ now: () => 0, store: new SqliteQuotaStore(freshDatabase(dir)) });
    const b = new RateLimiter({ now: () => 0, store: new SqliteQuotaStore(closing(openDatabase(join(dir, "relayer.db")))) });

    expect(a.consume("b", "k", 3, TEN_MIN).remaining).toBe(2);
    expect(b.consume("b", "k", 3, TEN_MIN).remaining).toBe(1);
    expect(a.consume("b", "k", 3, TEN_MIN).remaining).toBe(0);
    expect(b.consume("b", "k", 3, TEN_MIN).allowed).toBe(false);
    expect(a.snapshot("b", "k", 3, TEN_MIN).used).toBe(3);
  });

  it("atomic es una transacción de la base, y no admite una función asíncrona", () => {
    const db = freshDatabase();
    const store = new SqliteQuotaStore(db);
    expect(db.inTransaction).toBe(false);
    store.atomic(() => {
      expect(db.inTransaction).toBe(true);
      // Anidada: sigue siendo la misma transacción.
      store.atomic(() => expect(db.inTransaction).toBe(true));
      expect(db.inTransaction).toBe(true);
    });
    expect(db.inTransaction).toBe(false);

    expectDbError(
      () =>
        store.atomic(async () => {
          store.put("b", "k", { count: 1, windowStart: 0, windowEnd: 10 });
        }),
      "TX_MISUSE",
    );
    expect(store.size()).toBe(0);
    expect(db.inTransaction).toBe(false);
  });
});
