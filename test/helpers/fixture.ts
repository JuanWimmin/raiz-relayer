/**
 * La instantánea conocida del test de respaldo y restauración (TM-DUR-04).
 *
 * `test/fixtures/relayer-v1.snapshot.db` es una base en la versión 1 del esquema
 * con las filas de `FIXTURE_ROWS`, y `relayer-v1.snapshot.db.sha256` su checksum.
 * El archivo está versionado para que el test restaure SIEMPRE los mismos bytes;
 * este módulo es su receta, para que no sea una caja negra:
 *
 *   npm run fixture             # la regenera en test/fixtures (se niega si ya existe)
 *   npm run fixture -- --force  # la reemplaza
 *
 * Se queda en la versión 1 para siempre: cuando haya migraciones nuevas, el mismo
 * test comprueba que una base de una versión anterior migra con sus filas.
 *
 * Los datos son inventados y se nota: la dirección es la cuenta "cero" de
 * Stellar, los hashes son SHA-256 de una etiqueta y los envelopes no son XDR.
 * No hay ninguna clave ni dato de nadie.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type BackupInfo, createBackup } from "../../src/db/backup.js";
import { migrate } from "../../src/db/migrate.js";
import { migration0001 } from "../../src/db/migrations/0001_core.js";
import { type Db, openDatabase } from "../../src/db/open.js";
import { transaction } from "../../src/db/tx.js";

export const FIXTURE_FILE = fileURLToPath(new URL("../fixtures/relayer-v1.snapshot.db", import.meta.url));

/**
 * SHA-256 del archivo versionado. Está escrito aquí, además de en el `.sha256`,
 * para que regenerar la instantánea sea un cambio visible en la revisión.
 */
export const FIXTURE_SHA256 = "cff649b864869918637ed8d70b8133331d8d61dcef394cdcf5d992aab2006926";

const DAY_MS = 86_400_000;
/** 2026-12-01T00:00:00Z. */
const DAY_START = Date.UTC(2026, 11, 1);
/** 2026-12-01T12:00:00Z: el "ahora" de todas las filas. */
export const FIXTURE_T0 = DAY_START + 12 * 3_600_000;

const ZERO_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const label = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const fakeEnvelope = (n: number): string => Buffer.from(`envelope inventado ${n} de la instantánea de prueba`, "utf8").toString("base64");

export interface FixtureRows {
  quota_windows: { bucket: string; key: string; window_start: number; window_end: number; count: number }[];
  /** `salt` en hexadecimal. */
  daily_salts: { day: number; salt: string }[];
  jobs: {
    id: number;
    kind: string;
    scope: string;
    idempotency_key: string | null;
    request_hash: string;
    payload: string;
    state: string;
    result: string | null;
    error: string | null;
    created_at: number;
    updated_at: number;
    expires_at: number;
  }[];
  job_attempts: {
    job_id: number;
    n: number;
    tx_hash: string;
    envelope_xdr: string;
    source_sequence: string;
    max_time: number;
    state: string;
    ledger: number | null;
    tx_result: string | null;
    created_at: number;
    updated_at: number;
  }[];
}

/** Las filas exactas que contiene la instantánea. */
export const FIXTURE_ROWS: FixtureRows = {
  quota_windows: [
    { bucket: "faucet:global:daily", key: "*", window_start: DAY_START, window_end: DAY_START + DAY_MS, count: 7 },
    {
      bucket: "faucet:ip:daily",
      key: "seudonimo-inventado-01",
      window_start: DAY_START,
      window_end: DAY_START + DAY_MS,
      count: 2,
    },
  ],
  daily_salts: [{ day: DAY_START / DAY_MS, salt: Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("hex") }],
  jobs: [
    {
      id: 1,
      kind: "faucet",
      scope: "faucet",
      idempotency_key: "llave-de-prueba-0001",
      request_hash: label("peticion 1"),
      payload: JSON.stringify({ address: ZERO_ACCOUNT }),
      state: "succeeded",
      result: JSON.stringify({ txHash: label("intento 1") }),
      error: null,
      created_at: FIXTURE_T0,
      updated_at: FIXTURE_T0 + 9_000,
      expires_at: FIXTURE_T0 + DAY_MS,
    },
    {
      id: 2,
      kind: "register_merchant",
      scope: "register-merchant",
      // Falló: la llave de idempotencia se liberó.
      idempotency_key: null,
      request_hash: label("peticion 2"),
      payload: JSON.stringify({ merchant: ZERO_ACCOUNT }),
      state: "failed",
      result: null,
      error: JSON.stringify({ code: "TX_FAILED", message: "fallo inventado" }),
      created_at: FIXTURE_T0 + 60_000,
      updated_at: FIXTURE_T0 + 71_000,
      expires_at: FIXTURE_T0 + 60_000 + DAY_MS,
    },
    {
      id: 3,
      kind: "faucet",
      scope: "faucet",
      idempotency_key: "llave-de-prueba-0003",
      request_hash: label("peticion 3"),
      payload: JSON.stringify({ address: ZERO_ACCOUNT }),
      state: "in_flight",
      result: null,
      error: null,
      created_at: FIXTURE_T0 + 120_000,
      updated_at: FIXTURE_T0 + 121_000,
      expires_at: FIXTURE_T0 + 120_000 + DAY_MS,
    },
  ],
  job_attempts: [
    {
      job_id: 1,
      n: 1,
      tx_hash: label("intento 1"),
      envelope_xdr: fakeEnvelope(1),
      source_sequence: "4398046511105",
      max_time: FIXTURE_T0 / 1_000 + 30,
      state: "success",
      ledger: 1_234_567,
      tx_result: "resultado inventado 1",
      created_at: FIXTURE_T0 + 1_000,
      updated_at: FIXTURE_T0 + 9_000,
    },
    {
      job_id: 2,
      n: 1,
      tx_hash: label("intento 2"),
      envelope_xdr: fakeEnvelope(2),
      source_sequence: "4398046511106",
      max_time: FIXTURE_T0 / 1_000 + 90,
      state: "failed",
      ledger: 1_234_580,
      tx_result: "resultado inventado 2",
      created_at: FIXTURE_T0 + 61_000,
      updated_at: FIXTURE_T0 + 71_000,
    },
    {
      job_id: 3,
      n: 1,
      tx_hash: label("intento 3"),
      envelope_xdr: fakeEnvelope(3),
      source_sequence: "4398046511107",
      max_time: FIXTURE_T0 / 1_000 + 150,
      state: "pending",
      ledger: null,
      tx_result: null,
      created_at: FIXTURE_T0 + 121_000,
      updated_at: FIXTURE_T0 + 121_000,
    },
  ],
};

/** Inserta `rows` en una base ya migrada (al menos) a la versión 1. */
export function insertFixtureRows(db: Db, rows: FixtureRows = FIXTURE_ROWS): void {
  transaction(db, () => {
    const quota = db.prepare(
      "INSERT INTO quota_windows (bucket, key, window_start, window_end, count) VALUES (:bucket, :key, :window_start, :window_end, :count)",
    );
    for (const r of rows.quota_windows) quota.run(r);

    const salt = db.prepare("INSERT INTO daily_salts (day, salt) VALUES (?, ?)");
    for (const r of rows.daily_salts) salt.run([r.day, Buffer.from(r.salt, "hex")]);

    const job = db.prepare(
      "INSERT INTO jobs (id, kind, scope, idempotency_key, request_hash, payload, state, result, error, created_at, updated_at, expires_at) " +
        "VALUES (:id, :kind, :scope, :idempotency_key, :request_hash, :payload, :state, :result, :error, :created_at, :updated_at, :expires_at)",
    );
    for (const r of rows.jobs) job.run(r);

    const attempt = db.prepare(
      "INSERT INTO job_attempts (job_id, n, tx_hash, envelope_xdr, source_sequence, max_time, state, ledger, tx_result, created_at, updated_at) " +
        "VALUES (:job_id, :n, :tx_hash, :envelope_xdr, :source_sequence, :max_time, :state, :ledger, :tx_result, :created_at, :updated_at)",
    );
    for (const r of rows.job_attempts) attempt.run(r);
  });
}

/** Lee las cuatro tablas de la versión 1, en orden de clave, con los BLOB en hexadecimal. */
export function readFixtureTables(db: Db): FixtureRows {
  return {
    quota_windows: db
      .prepare<FixtureRows["quota_windows"][number]>(
        "SELECT bucket, key, window_start, window_end, count FROM quota_windows ORDER BY bucket, key",
      )
      .all(),
    daily_salts: db
      .prepare<{ day: number; salt: Uint8Array }>("SELECT day, salt FROM daily_salts ORDER BY day")
      .all()
      .map((r) => ({ day: r.day, salt: Buffer.from(r.salt).toString("hex") })),
    jobs: db
      .prepare<FixtureRows["jobs"][number]>(
        "SELECT id, kind, scope, idempotency_key, request_hash, payload, state, result, error, created_at, updated_at, expires_at FROM jobs ORDER BY id",
      )
      .all(),
    job_attempts: db
      .prepare<FixtureRows["job_attempts"][number]>(
        "SELECT job_id, n, tx_hash, envelope_xdr, source_sequence, max_time, state, ledger, tx_result, created_at, updated_at FROM job_attempts ORDER BY job_id, n",
      )
      .all(),
  };
}

/**
 * Crea en `workDir` una base en la versión 1 con las filas de la instantánea.
 * Quien la recibe la cierra.
 */
export function buildFixtureDatabase(workDir: string): Db {
  const db = openDatabase(join(workDir, "fixture-source.db"));
  migrate(db, { migrations: [migration0001], now: () => FIXTURE_T0 });
  insertFixtureRows(db);
  return db;
}

/** Genera la instantánea en `dest` (y su `.sha256`) a partir de una base recién creada en `workDir`. */
export function buildFixtureSnapshot(workDir: string, dest: string): BackupInfo {
  const db = buildFixtureDatabase(workDir);
  try {
    return createBackup(db, dest);
  } finally {
    db.close();
  }
}
