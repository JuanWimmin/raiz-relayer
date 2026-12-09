/**
 * Revisión adversarial de las afirmaciones de durabilidad (TM-DUR-01, TM-DUR-03
 * y TM-DUR-04). Es parte de la suite: corre con todos los demás tests.
 *
 * Primera parte: restaurar sobre una base dañada. Los tests con la etiqueta
 * entre corchetes respaldan TM-DUR-04 y cuentan en el informe de afirmaciones
 * (scripts/claims-report.mjs); el control no la lleva: comprueba que el daño es
 * de verdad y que la salida a mano sigue funcionando.
 *
 * Segunda parte, «sondas»: intentos de romper las afirmaciones que no rompieron
 * nada, y dos observaciones; quedan para poder repetirlos. Nombran la
 * afirmación sin corchetes a propósito: test/claims/model.test.ts lee el
 * archivo entero y contaría como cita cualquier etiqueta entre corchetes, y una
 * sonda no respalda nada.
 *
 * Las sondas de caídas corren con la app, el servicio y el diario REALES sobre
 * una base en disco y la red de mentira de test/helpers/chain.ts con sus reglas
 * intactas: cada sobre se aplica como mucho una vez, en su secuencia y antes de
 * su `maxTime`.
 */
import { copyFileSync, readFileSync, readdirSync, renameSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { checksumPathOf, createBackup, fileStamp, sha256File } from "../../src/db/backup.js";
import { ensureSchemaReady, inspectSchema, migrate } from "../../src/db/migrate.js";
import { migration0001 } from "../../src/db/migrations/0001_core.js";
import { openDatabase } from "../../src/db/open.js";
import { restoreBackup } from "../../src/db/restore.js";
import { testConfig } from "../helpers/app.js";
import { FakeChain, type FreezePoint } from "../helpers/chain.js";
import { expectDbError } from "../helpers/expect.js";
import { FIXTURE_FILE, FIXTURE_ROWS, readFixtureTables } from "../helpers/fixture.js";
import { startHolder } from "../helpers/process.js";
import {
  type ErrorBody,
  type Relayer,
  advance,
  bootRelayer,
  deposit,
  drive,
  fakeNetwork,
  flush,
  freshAmount,
} from "../helpers/relayer.js";
import { closing, tmpDir } from "../helpers/tmp.js";

const KEY = "operacion-1";

/** Hora fija para los nombres que lleva la fecha (`.damaged-<fecha>`). */
const T0 = 1_796_126_400_000;

const lost = (request: Promise<unknown>): void => {
  request.catch(() => undefined);
};

/** Cada sobre del diario junto a lo que la red hizo con él. */
function story(relayer: Relayer, chain: FakeChain): Array<{ job: number; n: number; journal: string; chain: string | undefined }> {
  return relayer
    .jobs()
    .flatMap((job) => relayer.journal.attempts(job.id).map((a) => ({ job: job.id, n: a.n, journal: a.state, chain: chain.get(a.txHash)?.state })));
}

/**
 * Sobres que el diario da por no aplicados (rechazado o caducado) y la red
 * aplicó. Es la comprobación de la matriz de caídas: «no se aplicó» solo puede
 * constar de un sobre que de verdad no se aplicó.
 */
function falselyNotApplied(relayer: Relayer, chain: FakeChain): ReturnType<typeof story> {
  return story(relayer, chain).filter(
    (s) => (s.journal === "rejected" || s.journal === "expired") && (s.chain === "applied_ok" || s.chain === "applied_fail"),
  );
}

const errorCode = (res: LightMyRequestResponse): string | undefined => (res.json() as Partial<ErrorBody>).error?.code;

/** La instantánea conocida (y su checksum), copiada a una carpeta temporal. */
function knownSnapshot(dir: string): string {
  const file = join(dir, basename(FIXTURE_FILE));
  copyFileSync(FIXTURE_FILE, file);
  copyFileSync(checksumPathOf(FIXTURE_FILE), checksumPathOf(file));
  return file;
}

type Damage = (bytes: Buffer, pageSize: number) => Buffer;

/** Tres maneras en que un disco deja a medias un archivo de SQLite. */
const DAMAGES: Array<[name: string, damage: Damage]> = [
  ["la primera página pisada", (bytes, pageSize) => bytes.fill(0xff, 100, pageSize)],
  ["una página de datos pisada", (bytes, pageSize) => bytes.fill(0xff, bytes.length - 2 * pageSize, bytes.length - pageSize)],
  ["el archivo cortado por la mitad", (bytes, pageSize) => bytes.subarray(0, pageSize * Math.floor(bytes.length / pageSize / 2))],
];

/** Una base del relayer al día, con filas y cerrada en orden. Devuelve su ruta. */
function filledDatabase(dest: string): string {
  const live = openDatabase(dest);
  migrate(live);
  const insert = live.prepare("INSERT INTO quota_windows (bucket, key, window_start, window_end, count) VALUES ('relleno', ?, 0, 1, 1)");
  for (let i = 0; i < 400; i += 1) insert.run([`clave-${String(i).padStart(4, "0")}-${"x".repeat(60)}`]);
  live.close();
  return dest;
}

/** Daña el archivo principal de una base, sin tocar su `-wal` ni su `-shm`. */
function damageFile(dest: string, damage: Damage): string {
  const bytes = readFileSync(dest);
  writeFileSync(dest, damage(bytes, bytes.readUInt16BE(16)));
  return dest;
}

/** Una base del relayer al día, con filas, cerrada en orden y después dañada. Devuelve su ruta. */
function damagedDatabase(dest: string, damage: Damage): string {
  return damageFile(filledDatabase(dest), damage);
}

// ─────────────────────────────────────────────────────────────────────────────
// Restaurar sobre una base dañada
// ─────────────────────────────────────────────────────────────────────────────

describe("restaurar sobre una base dañada (src/db/restore.ts)", () => {
  it.each(DAMAGES)("[TM-DUR-04] la instantánea conocida se restaura, con sus filas exactas, sobre una base dañada (%s), que queda apartada tal cual", (_name, damage) => {
    const dir = tmpDir();
    const snapshot = knownSnapshot(dir);
    const dest = damagedDatabase(join(dir, "viva", "relayer.db"), damage);
    const damaged = sha256File(dest);

    // Restaurar un respaldo es justo lo que necesita una base dañada.
    const result = restoreBackup(snapshot, dest, { now: () => T0 });
    const aside = `${dest}.damaged-${fileStamp(T0)}`;
    expect(result).toMatchObject({ replaced: null, setAside: aside });
    // Nada se borra: la dañada está al lado, byte a byte la que había, y no queda ningún temporal.
    expect(readdirSync(dirname(dest)).sort()).toEqual(["relayer.db", basename(aside)]);
    expect(sha256File(aside)).toBe(damaged);
    expect(readFixtureTables(closing(openDatabase(dest)))).toEqual(FIXTURE_ROWS);
  });

  it("[TM-DUR-04] tras un SIGKILL, la base dañada se aparta con su -wal y su -shm tal como estaban, aunque SQLite borre el -wal al intentar abrirla", async () => {
    const dir = tmpDir();
    const snapshot = knownSnapshot(dir);
    const dest = filledDatabase(join(dir, "viva", "relayer.db"));

    // Otro proceso confirma 5 filas más y muere sin cerrar: quedan en el -wal, con el -shm al lado.
    const holder = await startHolder(dest, 5);
    await holder.kill();
    expect(readdirSync(dirname(dest)).sort()).toEqual(["relayer.db", "relayer.db-shm", "relayer.db-wal"]);
    // Una página de datos a media base, que el -wal no tapa.
    damageFile(dest, (bytes, pageSize) => {
      const middle = pageSize * Math.floor(bytes.length / pageSize / 2);
      return bytes.fill(0xff, middle, middle + pageSize);
    });
    const before = { main: sha256File(dest), wal: sha256File(`${dest}-wal`), shm: sha256File(`${dest}-shm`) };

    const result = restoreBackup(snapshot, dest, { now: () => T0 });
    const aside = `${dest}.damaged-${fileStamp(T0)}`;
    expect(result).toMatchObject({ replaced: null, setAside: aside });
    expect(readdirSync(dirname(dest)).sort()).toEqual(["relayer.db", basename(aside), `${basename(aside)}-shm`, `${basename(aside)}-wal`]);
    // El -wal y el -shm son los que había. El principal puede no serlo: al cerrar la conexión que
    // intentó leerla, SQLite pasa a la base lo confirmado en el -wal, que sigue al lado igualmente.
    expect({ wal: sha256File(`${aside}-wal`), shm: sha256File(`${aside}-shm`) }).toEqual({ wal: before.wal, shm: before.shm });
    expect(readFixtureTables(closing(openDatabase(dest)))).toEqual(FIXTURE_ROWS);
  });

  it("[TM-DUR-04] un destino vacío (0 bytes) con un -wal que tiene datos no se toca, porque SQLite borraría ese -wal al abrirlo; apartados a mano, la instantánea se restaura con sus filas exactas", async () => {
    const dir = tmpDir();
    const snapshot = knownSnapshot(dir);
    const dest = filledDatabase(join(dir, "viva", "relayer.db"));

    // Otro proceso confirma 5 filas más y muere sin cerrar: quedan en el -wal. Después el archivo principal
    // se queda en 0 bytes.
    const holder = await startHolder(dest, 5);
    await holder.kill();
    truncateSync(dest, 0);
    const wal = sha256File(`${dest}-wal`);

    const e = expectDbError(() => restoreBackup(snapshot, dest, { now: () => T0 }), "RESTORE_FAILED");
    expect(e.message).toContain("aparta tú");
    // Todo sigue como estaba: el principal vacío, y el -wal con sus datos.
    expect(readdirSync(dirname(dest)).sort()).toEqual(["relayer.db", "relayer.db-shm", "relayer.db-wal"]);
    expect(statSync(dest).size).toBe(0);
    expect(sha256File(`${dest}-wal`)).toBe(wal);

    // Apartados a mano, la misma instantánea se restaura.
    for (const suffix of ["", "-wal", "-shm"]) renameSync(`${dest}${suffix}`, `${dest}.vacia${suffix}`);
    expect(restoreBackup(snapshot, dest, { now: () => T0 })).toMatchObject({ replaced: null, setAside: null });
    expect(readFixtureTables(closing(openDatabase(dest)))).toEqual(FIXTURE_ROWS);
  });

  it("control: el relayer no arranca con la base dañada (su error manda a restaurar un respaldo) y, apartada a mano, la misma instantánea se restaura sin apartar nada", () => {
    const dir = tmpDir();
    const snapshot = knownSnapshot(dir);
    const [, damage] = DAMAGES[0] as [string, Damage];
    const dest = damagedDatabase(join(dir, "viva", "relayer.db"), damage);

    expect(expectDbError(() => openDatabase(dest), "DB_CORRUPT").message).toContain("restaura un respaldo");
    renameSync(dest, `${dest}.danada`);
    expect(restoreBackup(snapshot, dest)).toMatchObject({ replaced: null, setAside: null });
    expect(readFixtureTables(closing(openDatabase(dest)))).toEqual(FIXTURE_ROWS);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Sondas que pasan
// ─────────────────────────────────────────────────────────────────────────────

/** Lo que dice una respuesta que no es un 200 tiene que ser cierto y dejar reintentar (como en la matriz de caídas). */
function expectTruthfulRefusal(chain: FakeChain, res: LightMyRequestResponse): void {
  const { error } = res.json<ErrorBody>();
  expect(["TX_TIMEOUT", "TX_EXPIRED"]).toContain(error.code);
  expect(error.retryable).toBe(true);
  if (error.code === "TX_EXPIRED") {
    expect(["lost", "rejected", "dropped", undefined]).toContain(chain.get(String(error.details?.["txHash"]))?.state);
  }
}

/** Reintenta con la misma llave hasta el 200 y comprueba que la operación quedó aplicada exactamente una vez. */
async function expectAppliedOnce(relayer: Relayer, chain: FakeChain, amount: string): Promise<{ txHash: string }> {
  let last = await drive(deposit(relayer, KEY, amount));
  for (let i = 0; i < 5 && last.statusCode !== 200; i += 1) {
    expectTruthfulRefusal(chain, last);
    last = await drive(deposit(relayer, KEY, amount));
  }
  expect(last.statusCode).toBe(200);
  const body = last.json<{ txHash: string; ledger: number }>();
  expect(chain.get(body.txHash)).toMatchObject({ state: "applied_ok", ledger: body.ledger });
  expect((await drive(deposit(relayer, KEY, amount))).json()).toEqual(body);

  await advance(40_000);
  expect(chain.violations).toEqual([]);
  expect(chain.applied()).toHaveLength(1);
  expect(falselyNotApplied(relayer, chain)).toEqual([]);
  expect(relayer.journal.pendingAttempt()).toBeUndefined();
  return body;
}

/**
 * Caídas que la matriz (test/journal/crashMatrix.test.ts) no recorre: las del
 * segundo recorrido de una misma tarea. Otra transacción de la cuenta gasta la
 * secuencia entre la lectura y el envío y la red rechaza el primer sobre con
 * txBadSeq. Ese rechazo no prueba que el sobre no entrara (TM-DUR-05): el
 * relayer pregunta por su hash y, mientras el primero pueda aplicarse, no firma
 * otro, así que la petición acaba en TX_TIMEOUT. El reintento, con la misma
 * llave, prueba que el primero caducó y reconstruye. Con `retry`, la caída
 * ocurre en ese reintento. `armOnSend` dice en qué envío se arma: 0, durante
 * el del primer sobre; 1, durante el del segundo.
 */
const REBUILD_CRASHES: Array<{ name: string; point: FreezePoint; armOnSend: number; envelopes: number; retry: boolean }> = [
  { name: "sin que vuelva el rechazo del primer sobre", point: "send:after", armOnSend: 0, envelopes: 1, retry: false },
  { name: "al pedir la secuencia para el segundo", point: "getAccount", armOnSend: 0, envelopes: 1, retry: true },
  { name: "con el segundo firmado y sin salir", point: "send:before", armOnSend: 0, envelopes: 1, retry: true },
  { name: "con el segundo ya en la red", point: "send:after", armOnSend: 1, envelopes: 2, retry: true },
  { name: "con el segundo aplicado y sin enterarse", point: "poll", armOnSend: 1, envelopes: 2, retry: true },
];

/** Dónde muere el SEGUNDO proceso, el que heredó un sobre firmado y sin enviar. */
const RECOVERY_CRASHES: Array<{ name: string; point: FreezePoint }> = [
  { name: "preguntando por el sobre", point: "poll" },
  { name: "antes de que el reenvío salga", point: "send:before" },
  { name: "con el reenvío ya en la red", point: "send:after" },
];

describe("sondas que pasan · caídas fuera de la matriz", () => {
  it.each(REBUILD_CRASHES)("sonda TM-DUR-03: caída durante la reconstrucción, $name: una sola aplicación y reintentos veraces", async ({ point, armOnSend, envelopes, retry }) => {
    const config = testConfig();
    const chain = fakeNetwork();
    const file = join(tmpDir(), "relayer.db");
    const amount = freshAmount();

    const first = await bootRelayer(file, chain, { config });
    chain.onSimulate = (n) => {
      if (n === 1) chain.sequence += 1n;
    };
    chain.onSend = () => {
      if (chain.sendAttempts.length === armOnSend) chain.freezeAt = point;
    };
    if (retry) {
      const timeout = await drive(deposit(first, KEY, amount));
      expect(timeout.statusCode).toBe(503);
      expect(errorCode(timeout)).toBe("TX_TIMEOUT");
      expect(chain.seen()).toEqual([expect.objectContaining({ state: "rejected" })]);
    }
    lost(deposit(first, KEY, amount));
    await flush();
    if (point === "poll") await advance(8_000);
    expect(chain.frozen).toBe(true);
    expect(chain.seen()).toHaveLength(envelopes);
    expect(chain.seen()[0]).toMatchObject({ state: "rejected" });
    first.kill();
    chain.onSimulate = undefined;
    chain.onSend = undefined;
    chain.freezeAt = undefined;

    const second = await bootRelayer(file, chain, { config });
    await expectAppliedOnce(second, chain, amount);
    // El primer sobre nunca se aplicó; el único aplicado es el segundo, lo firmara quien lo firmara.
    expect(chain.seen()).toHaveLength(2);
    expect(chain.seen()[0]).toMatchObject({ state: "rejected" });
  });

  it.each(RECOVERY_CRASHES)("sonda TM-DUR-03: dos caídas seguidas, la segunda $name: el tercer proceso termina con ESE sobre", async ({ point }) => {
    const config = testConfig();
    const chain = fakeNetwork();
    const file = join(tmpDir(), "relayer.db");
    const amount = freshAmount();

    const first = await bootRelayer(file, chain, { config });
    chain.freezeAt = "send:before";
    lost(deposit(first, KEY, amount));
    await flush();
    const signed = first.journal.pendingAttempt()?.txHash;
    expect(signed).toBeDefined();
    first.kill();

    // El segundo proceso arranca, empieza a resolver el sobre heredado y muere en ese punto.
    chain.freezeAt = point;
    const second = await bootRelayer(file, chain, { config });
    await flush();
    expect(chain.frozen).toBe(true);
    second.kill();
    chain.freezeAt = undefined;

    const third = await bootRelayer(file, chain, { config });
    const body = await expectAppliedOnce(third, chain, amount);
    expect(body.txHash).toBe(signed);
    expect(chain.seen().map((tx) => tx.hash)).toEqual([signed]);
    // Nadie volvió a pedir la secuencia: no se construyó ningún otro sobre.
    expect(chain.accountReads).toBe(1);
  });

  it("sonda TM-DUR-03: durante la recuperación, la misma llave con otro cuerpo se rechaza y dos reintentos iguales reciben el mismo resultado", async () => {
    const config = testConfig();
    const chain = fakeNetwork();
    const file = join(tmpDir(), "relayer.db");
    const amount = freshAmount();

    const first = await bootRelayer(file, chain, { config });
    chain.freezeAt = "send:after";
    lost(deposit(first, KEY, amount));
    await flush();
    const signed = first.journal.pendingAttempt()?.txHash;
    first.kill();
    chain.freezeAt = undefined;

    const second = await bootRelayer(file, chain, { config });
    const [other, same, twin] = await Promise.all([
      drive(deposit(second, KEY, freshAmount())),
      drive(deposit(second, KEY, amount)),
      drive(deposit(second, KEY, amount)),
    ]);
    expect(other.statusCode).toBe(422);
    expect(errorCode(other)).toBe("IDEMPOTENCY_MISMATCH");
    expect(same.statusCode).toBe(200);
    expect(same.json()).toMatchObject({ txHash: signed });
    expect(twin.json()).toEqual(same.json());
    await advance(40_000);
    expect(chain.seen().map((tx) => tx.hash)).toEqual([signed]);
    expect(chain.applied()).toHaveLength(1);
    expect(chain.violations).toEqual([]);
  });
});

describe("sondas que pasan · respaldo, restauración y migración en los bordes", () => {
  it("sonda TM-DUR-04: tras un SIGKILL real, el respaldo de solo lectura trae lo que quedó en el WAL, y restaurar encima lo guarda y no deja un WAL viejo junto a la base nueva", async () => {
    const dir = tmpDir();
    const snapshot = knownSnapshot(dir);
    const dest = join(dir, "viva", "relayer.db");
    const holderRows = "SELECT count(*) AS n FROM quota_windows WHERE bucket = 'holder'";

    // Otro proceso confirma 7 filas y muere sin cerrar: quedan en el -wal.
    const holder = await startHolder(dest, 7);
    await holder.kill();
    expect(readdirSync(dirname(dest)).sort()).toEqual(["relayer.db", "relayer.db-shm", "relayer.db-wal"]);

    const copy = join(dir, "tras-sigkill.snapshot");
    const reader = openDatabase(dest, { readOnly: true });
    createBackup(reader, copy);
    reader.close();
    expect(closing(openDatabase(copy, { readOnly: true })).prepare(holderRows).get()).toEqual({ n: 7 });

    const result = restoreBackup(snapshot, dest);
    expect(result.replaced).not.toBeNull();
    expect(closing(openDatabase(result.replaced?.path ?? "", { readOnly: true })).prepare(holderRows).get()).toEqual({ n: 7 });
    const restored = closing(openDatabase(dest));
    expect(readFixtureTables(restored)).toEqual(FIXTURE_ROWS);
    expect(restored.prepare(holderRows).get()).toEqual({ n: 0 });
    expect(restored.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  });

  it("sonda TM-DUR-01: una base a medio migrar (una tabla de la 0002 sin su fila en schema_migrations) no se da por migrada: falla entera y sigue en la versión 1", () => {
    const dir = tmpDir();
    const db = closing(openDatabase(join(dir, "relayer.db")));
    migrate(db, { migrations: [migration0001] });
    db.exec("CREATE TABLE operator_keys (key_id TEXT PRIMARY KEY) STRICT");

    expect(expectDbError(() => migrate(db, { now: () => 1_000 }), "MIGRATION_FAILED").message).toContain("se deshizo entera");
    expect(inspectSchema(db)).toMatchObject({ state: "behind", current: 1 });
    expect(db.prepare("SELECT version FROM schema_migrations").all()).toEqual([{ version: 1 }]);

    // Observación: cada intento fallido deja su instantánea previa, una copia entera de la base. Con
    // MIGRATE_ON_START y una plataforma que reinicia sola, una migración que falla siempre las va acumulando.
    expectDbError(() => migrate(db, { now: () => 2_000 }), "MIGRATION_FAILED");
    const leftovers = readdirSync(dir).filter((name) => name.includes(".pre-migrate-v1-") && !name.endsWith(".sha256"));
    expect(leftovers).toHaveLength(2);
  });

  it("observación TM-DUR-01: el checksum cubre el texto de cada migración, no el esquema que hay en la base: sin el índice del único sobre pendiente la base pasa por «al día», arranca, y su instantánea se restaura", () => {
    const dir = tmpDir();
    const db = closing(openDatabase(join(dir, "relayer.db")));
    migrate(db);
    db.exec("DROP INDEX job_attempts_single_pending");

    expect(inspectSchema(db).state).toBe("current");
    expect(() => ensureSchemaReady(db, { migrateOnStart: false })).not.toThrow();
    const snapshot = join(dir, "desviada.snapshot");
    createBackup(db, snapshot);
    const restored = join(dir, "restaurada", "relayer.db");
    expect(() => restoreBackup(snapshot, restored)).not.toThrow();
    const indexes = closing(openDatabase(restored)).prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'job_attempts_single_pending'").all();
    expect(indexes).toEqual([]);
  });
});
