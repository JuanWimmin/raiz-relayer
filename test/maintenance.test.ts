/**
 * Qué guarda la base de la IP de un cliente (nada en claro) y cuánto dura lo
 * que guarda: purga de ventanas y de sales (src/maintenance.ts).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBackup } from "../src/db/backup.js";
import { DbError, isBusyError } from "../src/db/errors.js";
import { migrate } from "../src/db/migrate.js";
import { openDatabase } from "../src/db/open.js";
import { RelayerError } from "../src/errors.js";
import { eventSourcesFor } from "../src/events/sources.js";
import { generateInviteCode } from "../src/invites/code.js";
import { type NewJob, encodePayload } from "../src/journal/store.js";
import { MAINTENANCE_INTERVAL_MS, runMaintenance, scheduleMaintenance } from "../src/maintenance.js";
import { OPERATOR_NONCE_RETENTION_MS } from "../src/operator/auth.js";
import { ClientPseudonyms, utcDay } from "../src/pseudonym.js";
import { DAY_MS, RateLimiter } from "../src/rateLimit.js";
import { memoryState, sqliteState } from "../src/state.js";
import { BARRIO, captureLogs, freshAddr, fromIp, makeApp, merchantBody, post } from "./helpers/app.js";
import { fakeClock, freshDatabase } from "./helpers/db.js";
import { POOL, TREASURY, endOfLedger, eventId } from "./helpers/events.js";
import { KEY_ID, operatorKey } from "./helpers/operator.js";
import { closing, tmpDir } from "./helpers/tmp.js";

const TEN_MIN = 10 * 60_000;
// Día D = 2026-12-01, a mediodía UTC.
const D_NOON = Date.UTC(2026, 11, 1, 12, 0, 0);
const D = utcDay(D_NOON);

const HOUR = 3_600_000;
/** Una tarea del diario que responde por su llave una hora después de terminar. */
const task = (key: string): NewJob => ({
  kind: "faucet",
  scope: "faucet",
  idempotencyKey: key,
  requestHash: "h1",
  payload: encodePayload({ address: "GABC" }),
  ttlMs: HOUR,
});
const envelope = (hash: string, sequence: string) => ({ hash, envelopeXdr: `xdr-${sequence}`, sequence, maxTime: 1_900_000_000 });

/** El archivo principal y el WAL, tal como están en disco en este momento. */
function onDisk(file: string): Buffer {
  const wal = `${file}-wal`;
  return Buffer.concat([readFileSync(file), existsSync(wal) ? readFileSync(wal) : Buffer.alloc(0)]);
}

describe("la IP en reposo", () => {
  it("[TM-DB-01] la base no guarda la IP en claro: ni en las tablas, ni en el archivo, ni en el WAL, ni en un respaldo", async () => {
    const dir = tmpDir();
    const db = freshDatabase(dir);
    const state = sqliteState(db);
    state.operatorKeys.sync([operatorKey()]);
    const app = await makeApp({ state });
    const faucetAddress = freshAddr();

    // Cuatro clientes: IPv4 e IPv6 detrás del proxy, uno que llega directo y una IPv4 escrita como IPv6.
    // El segundo intenta canjear un código que nadie emitió: lo que queda de él es su cuenta de canjes rechazados.
    const responses = [
      await post(app, "/v1/faucet", { address: faucetAddress }, fromIp("203.0.113.10")),
      await post(app, "/v1/invites/redeem", { code: generateInviteCode(), address: freshAddr() }, fromIp("2001:db8:1:2:aaaa::1")),
      await post(app, "/v1/register-merchant", merchantBody(), {}, "198.51.100.77"),
      await post(app, "/v1/vault/deposit", { barrioId: BARRIO, amountStroops: "20000000" }, fromIp("::ffff:203.0.113.44")),
    ];
    expect(responses.map((r) => r.statusCode)).toEqual([200, 404, 200, 200]);

    // Lo que SÍ hay: una fila por cliente y cupo, con un seudónimo por clave.
    const perIp = db.prepare<{ bucket: string; key: string }>("SELECT bucket, key FROM quota_windows WHERE bucket LIKE '%:ip-%' ORDER BY bucket").all();
    expect(perIp.map((row) => row.bucket)).toEqual(["faucet:ip-day", "redeem:ip-fail", "register:ip-day", "vault:ip-day"]);
    for (const row of perIp) expect(row.key).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(new Set(perIp.map((row) => row.key)).size).toBe(4);

    const fragments = ["203.0.113", "198.51.100", "2001:db8", "2001:0db8", "db8:1:2", "aaaa::1", "::ffff"];

    // 1) Todas las filas de todas las tablas.
    const tables = db.prepare<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all();
    expect(tables.map((t) => t.name)).toContain("quota_windows");
    const dump = tables
      .map((t) => `${t.name}: ${JSON.stringify(db.prepare(`SELECT * FROM "${t.name}"`).all(), (_k, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : v))}`)
      .join("\n");
    expect(dump).toContain(faucetAddress); // control: el volcado sí trae lo que hay
    for (const fragment of fragments) expect(dump, fragment).not.toContain(fragment);

    // 2) Los bytes en disco: archivo principal, WAL y un respaldo.
    const snapshot = join(dir, "copia.snapshot");
    createBackup(db, snapshot);
    expect(statSync(`${db.path}-wal`).size).toBeGreaterThan(0);
    const bytes = Buffer.concat([onDisk(db.path), readFileSync(snapshot)]).toString("latin1");
    expect(bytes).toContain(faucetAddress); // control: el escaneo encuentra lo que sí se guarda
    expect(bytes).toContain(perIp[0]!.key);
    for (const fragment of fragments) expect(bytes, fragment).not.toContain(fragment);
  });
});

describe("purga de lo vencido", () => {
  it("[TM-DB-01] las ventanas vencidas se purgan en la siguiente pasada, y la sal de un día a los dos días", () => {
    const state = sqliteState(freshDatabase());
    const clock = fakeClock(D_NOON);
    const limiter = new RateLimiter({ store: state.quotas, now: clock.now });
    const pseudonyms = new ClientPseudonyms(state.salts, clock.now);

    const key = pseudonyms.of("203.0.113.10");
    limiter.consume("faucet:ip-day", key, 10, DAY_MS);
    limiter.consume("faucet:addr", "GADDR", 1, TEN_MIN);

    // Nada ha vencido. Quedan creadas la sal de hoy y la de mañana.
    expect(runMaintenance(state, clock.now())).toEqual({ windowsPurged: 0, saltsPurged: 0, jobsPurged: 0, noncesPurged: 0, walTruncated: true });
    expect(state.salts.days()).toEqual([D, D + 1]);
    expect(state.quotas.size()).toBe(2);

    // Diez minutos después venció la ventana por dirección.
    clock.advance(TEN_MIN);
    expect(runMaintenance(state, clock.now())).toEqual({ windowsPurged: 1, saltsPurged: 0, jobsPurged: 0, noncesPurged: 0, walTruncated: true });
    expect(state.quotas.get("faucet:addr", "GADDR")).toBeUndefined();
    expect(state.quotas.get("faucet:ip-day", key)?.count).toBe(1);

    // Día D+1, 00:00:00.000: venció la ventana diaria. La sal de D sigue: es la de ayer.
    clock.set(Date.UTC(2026, 11, 2));
    expect(runMaintenance(state, clock.now())).toEqual({ windowsPurged: 1, saltsPurged: 0, jobsPurged: 0, noncesPurged: 0, walTruncated: true });
    expect(state.quotas.size()).toBe(0);
    expect(state.salts.days()).toEqual([D, D + 1, D + 2]);

    // Último instante del día D+1: todavía está.
    clock.set(Date.UTC(2026, 11, 3) - 1);
    expect(runMaintenance(state, clock.now()).saltsPurged).toBe(0);
    expect(state.salts.days()).toContain(D);

    // Día D+2: la sal de D se borra. Desde aquí nadie puede ligar aquel seudónimo a una IP.
    clock.advance(1);
    expect(runMaintenance(state, clock.now())).toEqual({ windowsPurged: 0, saltsPurged: 1, jobsPurged: 0, noncesPurged: 0, walTruncated: true });
    expect(state.salts.days()).toEqual([D + 1, D + 2, D + 3]);
    // Repetirla no hace nada más.
    expect(runMaintenance(state, clock.now())).toEqual({ windowsPurged: 0, saltsPurged: 0, jobsPurged: 0, noncesPurged: 0, walTruncated: true });
  });

  it("[TM-DB-01] lo purgado tampoco queda en los bytes del archivo ni del WAL", () => {
    const db = freshDatabase();
    const state = sqliteState(db);
    const clock = fakeClock(D_NOON);
    const limiter = new RateLimiter({ store: state.quotas, now: clock.now });
    const key = new ClientPseudonyms(state.salts, clock.now).of("203.0.113.10");
    const salt = Buffer.from(state.salts.saltFor(D));
    limiter.consume("faucet:ip-day", key, 10, DAY_MS);

    // Control: antes de purgar, la sal y el seudónimo están en disco y el escaneo los encuentra.
    expect(onDisk(db.path).includes(salt)).toBe(true);
    expect(onDisk(db.path).includes(Buffer.from(key))).toBe(true);
    // También después de pasar el WAL al archivo principal.
    runMaintenance(state, clock.now());
    expect(onDisk(db.path).includes(salt)).toBe(true);
    expect(onDisk(db.path).includes(Buffer.from(key))).toBe(true);

    clock.set(Date.UTC(2026, 11, 3));
    expect(runMaintenance(state, clock.now())).toEqual({ windowsPurged: 1, saltsPurged: 1, jobsPurged: 0, noncesPurged: 0, walTruncated: true });
    expect(statSync(`${db.path}-wal`).size).toBe(0);
    expect(onDisk(db.path).includes(salt)).toBe(false);
    expect(onDisk(db.path).includes(Buffer.from(key))).toBe(false);
    // Las sales que siguen vigentes no se tocaron.
    expect(onDisk(db.path).includes(Buffer.from(state.salts.saltFor(D + 2)))).toBe(true);
  });

  it("si otra conexión está leyendo, el WAL no se puede vaciar: la purga se hace igual y se reintenta en la siguiente pasada", () => {
    const dir = tmpDir();
    const file = join(dir, "relayer.db");
    // Espera corta ante bloqueos: el test no tiene por qué tardar los 5 s por defecto.
    const db = closing(openDatabase(file, { busyTimeoutMs: 50 }));
    migrate(db);
    const state = sqliteState(db);
    state.quotas.put("b", "vencida", { count: 1, windowStart: 0, windowEnd: 1 });

    // Un respaldo en curso, por ejemplo: una lectura abierta sobre el estado de este momento.
    const reader = closing(openDatabase(file, { readOnly: true }));
    reader.exec("BEGIN");
    expect(reader.prepare("SELECT count(*) AS n FROM quota_windows").get()).toEqual({ n: 1 });

    expect(runMaintenance(state, D_NOON)).toEqual({ windowsPurged: 1, saltsPurged: 0, jobsPurged: 0, noncesPurged: 0, walTruncated: false });
    expect(state.quotas.size()).toBe(0);

    reader.exec("COMMIT");
    expect(runMaintenance(state, D_NOON)).toEqual({ windowsPurged: 0, saltsPurged: 0, jobsPurged: 0, noncesPurged: 0, walTruncated: true });
  });

  it("[TM-DUR-03] las tareas del diario que terminaron y vencieron se purgan, con sus sobres, en la misma pasada; las abiertas y las que esperan revisión, nunca", () => {
    for (const state of [sqliteState(freshDatabase()), memoryState()]) {
      const journal = state.journal;
      // Dos terminadas (una aplicada, una fallida), una en revisión y una en vuelo.
      const done = journal.accept(task("k1"));
      journal.forJob(done).signed(envelope("a1".repeat(32), "5001"));
      journal.forJob(done).settled("a1".repeat(32), { state: "success", ledger: 9 });
      const failed = journal.accept(task("k2"));
      journal.fail(failed, new RelayerError("RPC_UNREACHABLE", "x"));
      const review = journal.accept(task("k3"));
      journal.forJob(review).signed(envelope("b2".repeat(32), "5002"));
      journal.resolve("b2".repeat(32), { state: "unknown" });
      const flying = journal.accept(task("k4"));
      journal.forJob(flying).signed(envelope("c3".repeat(32), "5003"));

      const expiries = [journal.get(done)?.expiresAt ?? 0, journal.get(failed)?.expiresAt ?? 0];
      // Mientras responden por su llave, se conservan.
      expect(runMaintenance(state, Math.min(...expiries) - 1).jobsPurged).toBe(0);
      expect(journal.findByKey("faucet", "k1")).toMatchObject({ id: done, state: "succeeded" });
      // Vencido el plazo, se borran las dos, y con ellas el sobre de la primera.
      expect(runMaintenance(state, Math.max(...expiries)).jobsPurged).toBe(2);
      expect(journal.get(done)).toBeUndefined();
      expect(journal.get(failed)).toBeUndefined();
      expect(journal.attempts(done)).toEqual([]);
      // Un año después, lo que nadie pudo cerrar sigue ahí.
      expect(runMaintenance(state, Math.max(...expiries) + 365 * DAY_MS).jobsPurged).toBe(0);
      expect(journal.get(review)).toMatchObject({ state: "needs_review", idempotencyKey: "k3" });
      expect(journal.get(flying)).toMatchObject({ state: "in_flight", idempotencyKey: "k4" });
      expect(journal.pendingAttempt()?.jobId).toBe(flying);
      state.db?.close();
    }
  });

  it("[TM-OP-02] los nonces del operador se purgan a los diez minutos, cuando su petición ya no pasaría por el timestamp; las invitaciones y la auditoría, nunca", () => {
    const db = freshDatabase();
    const clock = fakeClock(D_NOON);
    const state = sqliteState(db, { now: clock.now });
    state.operatorKeys.sync([operatorKey()]);
    state.invites.issue({ issuerKeyId: KEY_ID, territoryId: BARRIO, expiresAt: clock.now() + TEN_MIN, codeHashes: [new Uint8Array(32).fill(7)] });
    const nonces = (): number => db.prepare<{ n: number }>("SELECT count(*) AS n FROM operator_nonces").get()?.n ?? -1;

    expect(state.operatorKeys.rememberNonce(KEY_ID, "nonce-viejo", clock.now())).toBe(true);
    clock.advance(60_000);
    expect(state.operatorKeys.rememberNonce(KEY_ID, "nonce-nuevo", clock.now())).toBe(true);

    // Un milisegundo antes de cumplir los diez minutos el primero sigue ahí: repetirlo se nota.
    clock.set(D_NOON + OPERATOR_NONCE_RETENTION_MS - 1);
    expect(runMaintenance(state, clock.now()).noncesPurged).toBe(0);
    expect(state.operatorKeys.rememberNonce(KEY_ID, "nonce-viejo", clock.now())).toBe(false);

    clock.advance(1);
    expect(runMaintenance(state, clock.now())).toMatchObject({ noncesPurged: 1, jobsPurged: 0 });
    expect(nonces()).toBe(1);
    clock.advance(60_000);
    expect(runMaintenance(state, clock.now()).noncesPurged).toBe(1);
    expect(nonces()).toBe(0);

    // Un año después: la invitación (vencida hace mucho) y los eventos de auditoría siguen donde estaban.
    clock.advance(365 * DAY_MS);
    runMaintenance(state, clock.now());
    expect(state.invites.counts()).toEqual({ issued: 1, reserved: 0, redeemed: 0, revoked: 0, expired: 1 });
    expect(state.audit.verify()).toMatchObject({ ok: true, count: 2 });
  });

  it("[TM-EVT-01] [TM-EVT-02] el índice de eventos no se purga nunca: ni los eventos, ni los huecos, ni el cursor", () => {
    const db = freshDatabase();
    const clock = fakeClock(D_NOON);
    const state = sqliteState(db, { now: clock.now });
    const [payments] = eventSourcesFor({ pool: POOL, treasury: TREASURY });
    const source = state.events.createSource(payments!, 1_000);
    state.events.commit(source.id, {
      expectedCursor: null,
      cursor: endOfLedger(5_000),
      lastLedger: 5_000,
      events: [{ id: eventId(2_000), ledger: 2_000, closedAt: D_NOON - 30 * DAY_MS, txHash: "ab".repeat(32), territoryId: BARRIO, payload: { amount: "1" } }],
      gaps: [{ fromLedger: 1_000, toLedger: 1_119, reason: "retention" }],
    });
    const before = { source: state.events.source(POOL, "payment"), events: state.events.list({ throughLedger: 5_000, limit: 10 }), gaps: state.events.gaps() };

    // Lo que se borrara de aquí ya no se podría volver a pedir: el RPC conserva unos siete días.
    clock.advance(5 * 365 * DAY_MS);
    expect(runMaintenance(state, clock.now())).toEqual({ windowsPurged: 0, saltsPurged: 0, jobsPurged: 0, noncesPurged: 0, walTruncated: true });
    expect({ source: state.events.source(POOL, "payment"), events: state.events.list({ throughLedger: 5_000, limit: 10 }), gaps: state.events.gaps() }).toEqual(before);
    expect(before.events).toHaveLength(1);
    expect(before.gaps).toHaveLength(1);
  });

  it("con el estado en memoria purga igual; no hay WAL que vaciar", () => {
    const state = memoryState();
    state.quotas.put("b", "vencida", { count: 1, windowStart: 0, windowEnd: 1 });
    state.salts.saltFor(D - 5);
    expect(runMaintenance(state, D_NOON)).toEqual({ windowsPurged: 1, saltsPurged: 1, jobsPurged: 0, noncesPurged: 0, walTruncated: null });
    expect(state.salts.days()).toEqual([D, D + 1]);
  });

});

describe("pasada periódica", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("[TM-DB-01] corre cada hora aunque no llegue ninguna petición, y se detiene con stop()", () => {
    vi.useFakeTimers();
    vi.setSystemTime(D_NOON);
    const logs = captureLogs();
    const state = memoryState();
    state.quotas.put("b", "vence-pronto", { count: 1, windowStart: D_NOON, windowEnd: D_NOON + TEN_MIN });
    state.salts.saltFor(D);

    const loop = scheduleMaintenance(state, logs.logger);
    expect(MAINTENANCE_INTERVAL_MS).toBe(3_600_000);
    // Antes de la primera hora no ha corrido nada.
    vi.advanceTimersByTime(MAINTENANCE_INTERVAL_MS - 1);
    expect(state.quotas.size()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(state.quotas.size()).toBe(0);
    expect(state.salts.days()).toEqual([D, D + 1]);

    // Dos días después, sin una sola petición, la sal del día D ya no está.
    vi.advanceTimersByTime(2 * 86_400_000);
    expect(state.salts.days()).not.toContain(D);
    expect(state.salts.days()).toEqual([D + 1, D + 2, D + 3]);

    // Solo se escribe en el log cuando se purgó algo.
    const purges = logs.lines().filter((line) => line["msg"] === "mantenimiento: purga de cupos, sales, tareas y nonces vencidos");
    expect(purges.map((line) => [line["windowsPurged"], line["saltsPurged"]])).toEqual([
      [1, 0],
      [0, 1],
    ]);

    loop.stop();
    state.quotas.put("b", "nadie-la-purga", { count: 1, windowStart: 0, windowEnd: 1 });
    vi.advanceTimersByTime(10 * MAINTENANCE_INTERVAL_MS);
    expect(state.quotas.size()).toBe(1);
  });

  it("la pasada periódica también purga el diario, y lo deja dicho en el log", () => {
    vi.useFakeTimers();
    vi.setSystemTime(D_NOON);
    const logs = captureLogs();
    const state = memoryState();
    // Deja listas las sales de hoy y de mañana: así lo único que queda por purgar es la tarea.
    runMaintenance(state, D_NOON);
    const failed = state.journal.accept(task("k1"));
    state.journal.fail(failed, new RelayerError("RPC_UNREACHABLE", "x"));

    const loop = scheduleMaintenance(state, logs.logger);
    // Venció a la hora de fallar: la pasada de la primera hora ya la borra.
    vi.advanceTimersByTime(MAINTENANCE_INTERVAL_MS);
    loop.stop();

    expect(state.journal.get(failed)).toBeUndefined();
    const purges = logs.lines().filter((line) => line["msg"] === "mantenimiento: purga de cupos, sales, tareas y nonces vencidos");
    expect(purges).toMatchObject([{ windowsPurged: 0, saltsPurged: 0, jobsPurged: 1 }]);
  });

  it("si otra conexión tiene la base ocupada, la pasada se salta con un aviso y la siguiente lo vuelve a intentar", () => {
    vi.useFakeTimers();
    vi.setSystemTime(D_NOON);
    const logs = captureLogs();
    const file = join(tmpDir(), "relayer.db");
    // Espera corta ante bloqueos: el test no tiene por qué tardar los 5 s por defecto.
    const db = closing(openDatabase(file, { busyTimeoutMs: 50 }));
    migrate(db);
    const state = sqliteState(db);
    state.quotas.put("b", "vencida", { count: 1, windowStart: 0, windowEnd: 1 });

    // Otra conexión a mitad de una escritura: tiene el bloqueo y no lo suelta.
    const other = closing(openDatabase(file));
    other.exec("BEGIN IMMEDIATE");
    // Así falla una sentencia cuando se le acaba la espera: un error crudo de SQLite, no un DbError.
    let raw: unknown;
    try {
      runMaintenance(state, D_NOON);
    } catch (e) {
      raw = e;
    }
    expect(raw).toMatchObject({ code: "ERR_SQLITE_ERROR", errcode: 5 });
    expect(isBusyError(raw)).toBe(true);

    const loop = scheduleMaintenance(state, logs.logger);
    vi.advanceTimersByTime(MAINTENANCE_INTERVAL_MS);
    expect(state.quotas.size()).toBe(1);
    expect(logs.lines().map((line) => [line["level"], line["msg"]])).toEqual([
      [40, "mantenimiento: la base está ocupada; la purga se reintenta en la próxima pasada"],
    ]);

    other.exec("ROLLBACK");
    vi.advanceTimersByTime(MAINTENANCE_INTERVAL_MS);
    expect(state.quotas.size()).toBe(0);
    expect(logs.lines().at(-1)).toMatchObject({ msg: "mantenimiento: purga de cupos, sales, tareas y nonces vencidos", windowsPurged: 1, walTruncated: true });
    loop.stop();
  });

  it("isBusyError: reconoce el DB_BUSY del adaptador y el error crudo de SQLite, y nada más", () => {
    expect(isBusyError(new DbError("DB_BUSY", "ocupada"))).toBe(true);
    expect(isBusyError(new DbError("DB_CORRUPT", "dañada"))).toBe(false);
    expect(isBusyError(Object.assign(new Error("database is locked"), { errcode: 5 }))).toBe(true);
    // Código extendido: SQLITE_BUSY_SNAPSHOT (517) sigue siendo BUSY; SQLITE_LOCKED (6) también cuenta.
    expect(isBusyError(Object.assign(new Error("database is locked"), { errcode: 517 }))).toBe(true);
    expect(isBusyError(Object.assign(new Error("database table is locked"), { errcode: 6 }))).toBe(true);
    expect(isBusyError(Object.assign(new Error("database disk image is malformed"), { errcode: 11 }))).toBe(false);
    expect(isBusyError(new Error("otra cosa"))).toBe(false);
    expect(isBusyError(undefined)).toBe(false);
  });

  it("cualquier otro fallo de la base no se traga: sube, y el proceso se reinicia", () => {
    vi.useFakeTimers();
    const state = memoryState();
    state.quotas.purgeExpired = () => {
      throw new DbError("DB_CORRUPT", "la base está dañada");
    };
    const loop = scheduleMaintenance(state, captureLogs().logger);
    expect(() => vi.advanceTimersByTime(MAINTENANCE_INTERVAL_MS)).toThrow("la base está dañada");
    loop.stop();
  });
});
