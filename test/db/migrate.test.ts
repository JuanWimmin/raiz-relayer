import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileStamp, readChecksumFile, sha256File } from "../../src/db/backup.js";
import {
  type Migration,
  applyMigration,
  ensureSchemaReady,
  inspectSchema,
  migrate,
  migrationChecksum,
  validateMigrations,
} from "../../src/db/migrate.js";
import { migration0001 } from "../../src/db/migrations/0001_core.js";
import { migration0002 } from "../../src/db/migrations/0002_invites.js";
import { migration0003 } from "../../src/db/migrations/0003_events.js";
import { migration0004 } from "../../src/db/migrations/0004_pockets.js";
import { MIGRATIONS } from "../../src/db/migrations/index.js";
import { type Db, openDatabase } from "../../src/db/open.js";
import { AuditLog } from "../../src/audit/log.js";
import { eventSourcesFor } from "../../src/events/sources.js";
import { generateInviteCode, hashInviteCode } from "../../src/invites/code.js";
import { InviteStore } from "../../src/invites/store.js";
import { OperatorKeys } from "../../src/operator/keys.js";
import { sqliteState } from "../../src/state.js";
import { expectDbError } from "../helpers/expect.js";
import { FIXTURE_ROWS, FIXTURE_T0, insertFixtureRows, readFixtureTables } from "../helpers/fixture.js";
import { closing, tmpDir } from "../helpers/tmp.js";

const T0 = 1_796_126_400_000;

/** Una segunda migración inventada, para probar el paso "de una versión anterior a la siguiente". */
const next: Migration = {
  version: MIGRATIONS.length + 1,
  name: "de_prueba",
  sql: `
CREATE TABLE notas (id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES jobs (id), texto TEXT NOT NULL) STRICT;
ALTER TABLE quota_windows ADD COLUMN nota TEXT;
`,
};
const WITH_NEXT: readonly Migration[] = [...MIGRATIONS, next];

function fresh(): { db: Db; file: string } {
  const file = join(tmpDir(), "relayer.db");
  return { db: closing(openDatabase(file)), file };
}

const tables = (db: Db): string[] =>
  db
    .prepare<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);

const migrationRows = (db: Db): unknown[] => db.prepare("SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version").all();

describe("migraciones", () => {
  it("[TM-DUR-01] de una base vacía a la última versión, con una fila por migración y su checksum", () => {
    const { db } = fresh();
    expect(inspectSchema(db)).toEqual({
      state: "empty",
      current: 0,
      latest: MIGRATIONS.length,
      applied: [],
      pending: MIGRATIONS.map((m) => m.version),
      problems: [],
    });

    const result = migrate(db, { now: () => T0 });
    expect(result).toEqual({ from: 0, to: MIGRATIONS.length, applied: MIGRATIONS.map((m) => m.version), snapshot: null });

    expect(tables(db)).toEqual([
      "audit_events",
      "daily_salts",
      "event_gaps",
      "event_sources",
      "events",
      "invites",
      "job_attempts",
      "jobs",
      "operator_keys",
      "operator_nonces",
      "pocket_receipts",
      "pocket_settlements",
      "quota_windows",
      "schema_migrations",
    ]);
    expect(migrationRows(db)).toEqual(
      MIGRATIONS.map((m) => ({ version: m.version, name: m.name, checksum: migrationChecksum(m), applied_at: T0 })),
    );
    const status = inspectSchema(db);
    expect(status.state).toBe("current");
    expect(status.current).toBe(MIGRATIONS.length);
    expect(status.pending).toEqual([]);
  });

  it("[TM-DUR-01] repetir la migración no cambia nada: ni filas, ni esquema, ni instantánea", () => {
    const { db, file } = fresh();
    migrate(db, { now: () => T0 });
    insertFixtureRows(db);
    const schemaBefore = db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all();
    const rowsBefore = migrationRows(db);
    const filesBefore = readdirSync(dirname(file)).sort();

    const again = migrate(db, { now: () => T0 + 5_000 });
    expect(again).toEqual({ from: MIGRATIONS.length, to: MIGRATIONS.length, applied: [], snapshot: null });
    expect(migrationRows(db)).toEqual(rowsBefore);
    expect(db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all()).toEqual(schemaBefore);
    expect(readFixtureTables(db)).toEqual(FIXTURE_ROWS);
    expect(readdirSync(dirname(file)).sort()).toEqual(filesBefore);
  });

  it("[TM-DUR-01] un checksum alterado se detecta, sea en el código o en la base, y no se escribe nada", () => {
    const { db } = fresh();
    migrate(db, { now: () => T0 });
    const rowsBefore = migrationRows(db);

    // (a) El código cambió una migración ya aplicada: un solo espacio de más.
    const edited: readonly Migration[] = [{ ...migration0001, sql: `${migration0001.sql} ` }, ...MIGRATIONS.slice(1)];
    const status = inspectSchema(db, edited);
    expect(status.state).toBe("mismatch");
    expect(status.pending).toEqual([]);
    expect(status.problems).toHaveLength(1);
    expect(status.problems[0]).toContain("0001_core se aplicó con otro contenido");
    const e = expectDbError(() => migrate(db, { migrations: edited }), "SCHEMA_MISMATCH");
    expect(e.message).toContain("No se toca");
    // Ni siquiera con MIGRATE_ON_START se arregla solo.
    expectDbError(() => ensureSchemaReady(db, { migrateOnStart: true, migrations: edited }), "SCHEMA_MISMATCH");
    expectDbError(() => ensureSchemaReady(db, { migrateOnStart: false, migrations: edited }), "SCHEMA_MISMATCH");
    expect(migrationRows(db)).toEqual(rowsBefore);

    // (b) Alguien cambió el checksum guardado en la base.
    db.prepare("UPDATE schema_migrations SET checksum = ? WHERE version = 1").run(["0".repeat(64)]);
    expect(inspectSchema(db).state).toBe("mismatch");
    expectDbError(() => migrate(db), "SCHEMA_MISMATCH");
  });

  it("[TM-DUR-01] una base de una versión anterior migra y conserva sus filas; antes se guarda una instantánea", () => {
    const { db, file } = fresh();
    migrate(db, { now: () => FIXTURE_T0 });
    insertFixtureRows(db);
    expect(inspectSchema(db, WITH_NEXT)).toMatchObject({ state: "behind", current: MIGRATIONS.length, pending: [next.version] });

    const later = FIXTURE_T0 + 3_600_000;
    const result = migrate(db, { migrations: WITH_NEXT, now: () => later });
    expect(result.from).toBe(MIGRATIONS.length);
    expect(result.to).toBe(next.version);
    expect(result.applied).toEqual([next.version]);

    // Las filas de antes siguen ahí, exactas, y el esquema nuevo ya funciona.
    expect(readFixtureTables(db)).toEqual(FIXTURE_ROWS);
    expect(tables(db)).toContain("notas");
    db.prepare("INSERT INTO notas (job_id, texto) VALUES (?, ?)").run([1, "hola"]);
    db.prepare("UPDATE quota_windows SET nota = ? WHERE key = ?").run(["x", "*"]);
    expect(inspectSchema(db, WITH_NEXT).state).toBe("current");

    // La instantánea previa: al lado de la base, con su checksum, en la versión anterior y con las mismas filas.
    const snapshot = result.snapshot;
    expect(snapshot).not.toBeNull();
    expect(snapshot?.path).toBe(`${file}.pre-migrate-v${MIGRATIONS.length}-${fileStamp(later)}`);
    expect(readChecksumFile(snapshot!.path)).toBe(snapshot!.sha256);
    expect(sha256File(snapshot!.path)).toBe(snapshot!.sha256);
    const before = closing(openDatabase(snapshot!.path, { readOnly: true }));
    expect(inspectSchema(before, WITH_NEXT)).toMatchObject({ state: "behind", current: MIGRATIONS.length });
    expect(readFixtureTables(before)).toEqual(FIXTURE_ROWS);
    expect(tables(before)).not.toContain("notas");
  });

  it("si la instantánea previa no se puede escribir, no se migra", () => {
    const { db, file } = fresh();
    migrate(db, { now: () => T0 });
    const later = T0 + 1;
    // Ya hay un archivo con el nombre que le tocaría a la instantánea.
    writeFileSync(`${file}.pre-migrate-v${MIGRATIONS.length}-${fileStamp(later)}`, "ocupado");

    expectDbError(() => migrate(db, { migrations: WITH_NEXT, now: () => later }), "BACKUP_EXISTS");
    expect(inspectSchema(db, WITH_NEXT)).toMatchObject({ state: "behind", current: MIGRATIONS.length });
    expect(tables(db)).not.toContain("notas");
  });

  it("una base nueva no saca instantánea: no hay nada que guardar", () => {
    const { db, file } = fresh();
    const result = migrate(db, { migrations: WITH_NEXT, now: () => T0 });
    expect(result.snapshot).toBeNull();
    expect(result.applied).toEqual(WITH_NEXT.map((m) => m.version));
    expect(readdirSync(dirname(file)).filter((f) => f.includes("pre-migrate"))).toEqual([]);
  });

  it("una migración que falla se deshace entera: ni tablas a medias ni fila en schema_migrations", () => {
    const { db } = fresh();
    migrate(db, { now: () => T0 });
    const broken: Migration = {
      version: MIGRATIONS.length + 1,
      name: "rota",
      sql: "CREATE TABLE a_medias (x INTEGER) STRICT;\nCREATE TABLE jobs (x INTEGER) STRICT;",
    };
    const e = expectDbError(() => migrate(db, { migrations: [...MIGRATIONS, broken], now: () => T0, snapshot: false }), "MIGRATION_FAILED");
    expect(e.message).toContain(`${String(broken.version).padStart(4, "0")}_rota`);
    expect(e.message).toContain("se deshizo entera");
    expect(tables(db)).not.toContain("a_medias");
    expect(db.inTransaction).toBe(false);
    expect(inspectSchema(db)).toMatchObject({ state: "current", current: MIGRATIONS.length });
  });

  it("una base más nueva que el código se rechaza: no hay vuelta atrás automática", () => {
    const { db } = fresh();
    migrate(db, { migrations: WITH_NEXT, now: () => T0 });

    const status = inspectSchema(db, MIGRATIONS);
    expect(status).toMatchObject({ state: "ahead", current: next.version, latest: MIGRATIONS.length, pending: [] });
    expect(status.problems[0]).toContain("que este código no conoce");
    const e = expectDbError(() => migrate(db, { migrations: MIGRATIONS }), "SCHEMA_AHEAD");
    expect(e.message).toContain("Arranca la versión del relayer que la migró");
    expectDbError(() => ensureSchemaReady(db, { migrateOnStart: true, migrations: MIGRATIONS }), "SCHEMA_AHEAD");
  });

  it("detecta una tabla schema_migrations con huecos o con otro nombre de migración", () => {
    const { db } = fresh();
    migrate(db, { migrations: WITH_NEXT, now: () => T0 });

    db.prepare("UPDATE schema_migrations SET name = 'otro' WHERE version = 1").run();
    const renamed = inspectSchema(db, WITH_NEXT);
    expect(renamed.state).toBe("mismatch");
    expect(renamed.problems[0]).toContain('se aplicó con el nombre "otro"');

    db.prepare("DELETE FROM schema_migrations WHERE version = 1").run();
    const holes = inspectSchema(db, WITH_NEXT);
    expect(holes.state).toBe("mismatch");
    expect(holes.problems[0]).toContain("no es consecutiva");
  });
});

describe("las migraciones no cambian sin que se note", () => {
  it("el checksum de cada una es el que quedó fijado aquí", () => {
    // Si este test falla, alguien editó una migración que ya puede estar aplicada.
    // Lo correcto casi siempre es deshacer el cambio y escribir una migración nueva.
    expect(migration0001.version).toBe(1);
    expect(migration0001.name).toBe("core");
    expect(migrationChecksum(migration0001)).toBe("d5e843822f2a29be1be4550005b54f2a492e6ff9f5c49dbfa2ef63a6939defc4");
    expect(migration0002.version).toBe(2);
    expect(migration0002.name).toBe("invites");
    expect(migrationChecksum(migration0002)).toBe("aec6d2958b3e1d4a2675d6b42520342a121b70ede60d1a63fbb1edee195b5786");
    expect(migration0003.version).toBe(3);
    expect(migration0003.name).toBe("events");
    expect(migrationChecksum(migration0003)).toBe("390de8cea5c239fd30216fb34ee73b3ca423bdae25bb404cda6719df6f1c372c");
    expect(migration0004.version).toBe(4);
    expect(migration0004.name).toBe("pockets");
    expect(migrationChecksum(migration0004)).toBe("e24a9979f509e293b08e93295bee5dca95f9d9b1e85aac8e8430c7a3948a76fb");
    // Una migración nueva se fija aquí en el mismo PR que la añade.
    expect(MIGRATIONS.map((m) => m.version)).toEqual([1, 2, 3, 4]);
  });

  it("el SQL va en ASCII y sin retornos de carro, se haya clonado el repo como se haya clonado", () => {
    for (const m of MIGRATIONS) {
      expect(m.sql).not.toContain("\r");
      expect(/^[\x09\x0a\x20-\x7e]*$/.test(m.sql), `${m.name}: solo ASCII`).toBe(true);
    }
  });
});

describe("validateMigrations", () => {
  const ok: Migration = { version: 1, name: "uno", sql: "CREATE TABLE a (x INTEGER) STRICT;" };

  it("acepta la lista real y rechaza las mal formadas", () => {
    expect(() => validateMigrations(MIGRATIONS)).not.toThrow();
    expectDbError(() => validateMigrations([]), "MIGRATIONS_INVALID");
    expect(expectDbError(() => validateMigrations([{ ...ok, version: 2 }]), "MIGRATIONS_INVALID").message).toContain("sin huecos");
    expect(expectDbError(() => validateMigrations([ok, { ...ok, version: 3, name: "tres" }]), "MIGRATIONS_INVALID").message).toContain(
      "en la posición 2 está la versión 3",
    );
    expectDbError(() => validateMigrations([{ ...ok, name: "Con Mayúsculas" }]), "MIGRATIONS_INVALID");
    expectDbError(() => validateMigrations([{ ...ok, name: "" }]), "MIGRATIONS_INVALID");
    expectDbError(() => validateMigrations([{ ...ok, sql: "  \n " }]), "MIGRATIONS_INVALID");
    expect(expectDbError(() => validateMigrations([{ ...ok, sql: "CREATE TABLE a (x INTEGER);\r\n" }]), "MIGRATIONS_INVALID").message).toContain(
      "retornos de carro",
    );
  });

  it("migrate y ensureSchemaReady validan la lista antes de tocar la base", () => {
    const { db } = fresh();
    expectDbError(() => migrate(db, { migrations: [] }), "MIGRATIONS_INVALID");
    expectDbError(() => ensureSchemaReady(db, { migrateOnStart: true, migrations: [] }), "MIGRATIONS_INVALID");
    expect(tables(db)).toEqual([]);
  });
});

describe("applyMigration", () => {
  it("no vuelve a aplicar una migración que ya corrió otro proceso", () => {
    const { db } = fresh();
    expect(applyMigration(db, migration0001, () => T0)).toBe(true);
    expect(applyMigration(db, migration0001, () => T0 + 1)).toBe(false);
    expect(migrationRows(db)).toHaveLength(1);
  });

  it("se niega a saltarse una versión", () => {
    const { db } = fresh();
    const far: Migration = { version: 3, name: "lejana", sql: "CREATE TABLE lejana (x INTEGER) STRICT;" };
    const e = expectDbError(() => applyMigration(db, far, () => T0), "SCHEMA_MISMATCH");
    expect(e.message).toContain("la base está en la versión 0");
    expect(tables(db)).toEqual([]);
  });
});

describe("ensureSchemaReady — lo que hace el servidor al arrancar", () => {
  it("con la base al día no hace nada", () => {
    const { db } = fresh();
    migrate(db, { now: () => T0 });
    const { status, migrated } = ensureSchemaReady(db, { migrateOnStart: false });
    expect(migrated).toBeNull();
    expect(status.state).toBe("current");
  });

  it("con la base sin migrar se niega y dice qué comando correr", () => {
    const { db, file } = fresh();
    const e = expectDbError(() => ensureSchemaReady(db, { migrateOnStart: false }), "SCHEMA_NOT_READY");
    expect(e.message).toContain(file);
    expect(e.message).toContain(`está en la versión 0 del esquema y este relayer necesita la ${MIGRATIONS.length}`);
    expect(e.message).toContain('"raiz-relayer migrate"');
    expect(e.message).toContain("MIGRATE_ON_START=true");
    // Negarse no escribe nada.
    expect(tables(db)).toEqual([]);
  });

  it("con la base atrasada se niega igual, y sus filas siguen intactas", () => {
    const { db } = fresh();
    migrate(db, { now: () => FIXTURE_T0 });
    insertFixtureRows(db);
    expectDbError(() => ensureSchemaReady(db, { migrateOnStart: false, migrations: WITH_NEXT }), "SCHEMA_NOT_READY");
    expect(readFixtureTables(db)).toEqual(FIXTURE_ROWS);
    expect(tables(db)).not.toContain("notas");
  });

  it("con MIGRATE_ON_START migra, con instantánea previa si la base tenía datos", () => {
    const { db } = fresh();
    const first = ensureSchemaReady(db, { migrateOnStart: true, now: () => T0 });
    expect(first.status.state).toBe("current");
    expect(first.migrated).toMatchObject({ from: 0, to: MIGRATIONS.length, snapshot: null });

    const second = ensureSchemaReady(db, { migrateOnStart: true, migrations: WITH_NEXT, now: () => T0 + 1_000 });
    expect(second.status).toMatchObject({ state: "current", current: next.version });
    expect(second.migrated?.applied).toEqual([next.version]);
    expect(existsSync(second.migrated?.snapshot?.path ?? "")).toBe(true);
  });
});

describe("esquema de la versión 1", () => {
  function migrated(): Db {
    const { db } = fresh();
    migrate(db, { migrations: [migration0001], now: () => T0 });
    return db;
  }
  const insertJob = (db: Db, over: Record<string, string | number | null> = {}): number =>
    db
      .prepare(
        "INSERT INTO jobs (kind, scope, idempotency_key, request_hash, payload, state, created_at, updated_at, expires_at) " +
          "VALUES (:kind, :scope, :idempotency_key, :request_hash, :payload, :state, :created_at, :updated_at, :expires_at)",
      )
      .run({
        kind: "faucet",
        scope: "faucet",
        idempotency_key: null,
        request_hash: "h",
        payload: "{}",
        state: "accepted",
        created_at: T0,
        updated_at: T0,
        expires_at: T0 + 1,
        ...over,
      }).lastInsertRowid;
  const insertAttempt = (db: Db, jobId: number, n: number, state: string, hash: string): void => {
    db.prepare(
      "INSERT INTO job_attempts (job_id, n, tx_hash, envelope_xdr, source_sequence, max_time, state, created_at, updated_at) VALUES (?, ?, ?, 'x', '1', 1, ?, ?, ?)",
    ).run([jobId, n, hash, state, T0, T0]);
  };

  it("[TM-DUR-05] la base no admite un segundo intento pendiente, de la misma tarea o de otra", () => {
    const db = migrated();
    const a = insertJob(db);
    const b = insertJob(db);
    insertAttempt(db, a, 1, "pending", "hash-a1");

    expect(() => insertAttempt(db, a, 2, "pending", "hash-a2")).toThrow(/UNIQUE constraint failed/);
    expect(() => insertAttempt(db, b, 1, "pending", "hash-b1")).toThrow(/UNIQUE constraint failed/);

    // Cuando el primero se asienta, ya puede escribirse el siguiente. Los asentados no chocan entre sí.
    db.prepare("UPDATE job_attempts SET state = 'rejected' WHERE tx_hash = ?").run(["hash-a1"]);
    insertAttempt(db, a, 2, "pending", "hash-a2");
    db.prepare("UPDATE job_attempts SET state = 'success' WHERE tx_hash = ?").run(["hash-a2"]);
    insertAttempt(db, b, 1, "pending", "hash-b1");
    db.prepare("UPDATE job_attempts SET state = 'success' WHERE tx_hash = ?").run(["hash-b1"]);
    expect(db.prepare("SELECT count(*) AS n FROM job_attempts").get()).toEqual({ n: 3 });
    // Y un asentado no puede volver a "pending" si ya hay otro pendiente.
    insertAttempt(db, b, 2, "pending", "hash-b2");
    expect(() => db.prepare("UPDATE job_attempts SET state = 'pending' WHERE tx_hash = ?").run(["hash-a2"])).toThrow(/UNIQUE constraint failed/);
  });

  it("una llave de idempotencia es única dentro de su ámbito; sin llave no hay límite", () => {
    const db = migrated();
    insertJob(db, { idempotency_key: "k1" });
    expect(() => insertJob(db, { idempotency_key: "k1" })).toThrow(/UNIQUE constraint failed/);
    insertJob(db, { idempotency_key: "k1", scope: "otro-ambito" });
    insertJob(db);
    insertJob(db);
    expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({ n: 4 });
  });

  it("rechaza estados desconocidos, contadores negativos, tipos equivocados e intentos sin tarea", () => {
    const db = migrated();
    expect(() => insertJob(db, { state: "inventado" })).toThrow(/CHECK constraint failed/);
    const job = insertJob(db);
    expect(() => insertAttempt(db, job, 1, "inventado", "h1")).toThrow(/CHECK constraint failed/);
    expect(() => insertAttempt(db, 9_999, 1, "success", "h2")).toThrow(/FOREIGN KEY constraint failed/);
    expect(() =>
      db.prepare("INSERT INTO quota_windows (bucket, key, window_start, window_end, count) VALUES ('b', 'k', 0, 1, -1)").run(),
    ).toThrow(/CHECK constraint failed/);
    expect(() => insertJob(db, { created_at: "ayer" })).toThrow(/cannot store TEXT value in INTEGER column/);
    // Un mismo hash de transacción no puede figurar en dos intentos.
    insertAttempt(db, job, 1, "success", "repetido");
    expect(() => insertAttempt(db, job, 2, "failed", "repetido")).toThrow(/UNIQUE constraint failed/);
  });

  it("el id de una tarea nunca se reutiliza, aunque se borre la última", () => {
    const db = migrated();
    const first = insertJob(db);
    const second = insertJob(db);
    db.prepare("DELETE FROM jobs WHERE id = ?").run([second]);
    const third = insertJob(db);
    expect([first, second, third]).toEqual([1, 2, 3]);
  });
});

describe("de la versión 1 a la 2: invitaciones, llaves del operador y auditoría", () => {
  it("[TM-DUR-01] una base en la versión 1 con datos migra a la 2 sin perder una fila, y deja su instantánea previa", () => {
    const { db, file } = fresh();
    migrate(db, { migrations: [migration0001], now: () => FIXTURE_T0 });
    insertFixtureRows(db);
    const UP_TO_2 = [migration0001, migration0002];
    expect(inspectSchema(db, UP_TO_2)).toMatchObject({ state: "behind", current: 1, pending: [2] });

    const later = FIXTURE_T0 + 3_600_000;
    const result = migrate(db, { migrations: UP_TO_2, now: () => later });
    expect(result).toMatchObject({ from: 1, to: 2, applied: [2] });
    expect(readFixtureTables(db)).toEqual(FIXTURE_ROWS);
    expect(tables(db)).toEqual(expect.arrayContaining(["audit_events", "invites", "operator_keys", "operator_nonces"]) as string[]);
    for (const table of ["audit_events", "invites", "operator_keys", "operator_nonces"]) {
      expect(db.prepare<{ n: number }>(`SELECT count(*) AS n FROM "${table}"`).get()).toEqual({ n: 0 });
    }
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);

    // La instantánea previa está en la versión 1, con las mismas filas y sin las tablas nuevas.
    expect(result.snapshot?.path).toBe(`${file}.pre-migrate-v1-${fileStamp(later)}`);
    const before = closing(openDatabase(result.snapshot?.path ?? "", { readOnly: true }));
    expect(inspectSchema(before)).toMatchObject({ state: "behind", current: 1 });
    expect(readFixtureTables(before)).toEqual(FIXTURE_ROWS);
    expect(tables(before)).not.toContain("invites");

    // Y lo nuevo funciona sobre lo viejo: una invitación se reserva para una tarea que ya estaba en el diario.
    // (El relayer de hoy necesita el esquema entero, así que antes se aplica lo que falta.)
    migrate(db, { now: () => later + 1_000 });
    const state = sqliteState(db, { now: () => later });
    state.operatorKeys.sync([{ id: "op-1", publicKey: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", purpose: "invites", status: "active" }]);
    const hash = hashInviteCode(generateInviteCode());
    state.invites.issue({ issuerKeyId: "op-1", territoryId: "11".repeat(32), expiresAt: later + 86_400_000, codeHashes: [hash] });
    expect(state.invites.findByHash(hash)).toMatchObject({ id: 1, status: "issued", issuerActive: true });
    expect(state.audit.verify()).toMatchObject({ ok: true, count: 2 });
  });
});

describe("esquema de la versión 2", () => {
  const HASH = (n: number): Uint8Array => new Uint8Array(32).fill(n);
  function migrated(): Db {
    const { db } = fresh();
    migrate(db, { now: () => T0 });
    db.prepare("INSERT INTO operator_keys (key_id, public_key, purpose, status, first_seen_at) VALUES ('op-1', 'GA', 'invites', 'active', ?)").run([T0]);
    return db;
  }
  const insertInvite = (db: Db, over: Record<string, string | number | Uint8Array | null> = {}): number =>
    db
      .prepare(
        "INSERT INTO invites (code_hash, territory_id, issuer_key_id, batch_id, issued_at, expires_at, status, job_id) " +
          "VALUES (:code_hash, :territory_id, :issuer_key_id, :batch_id, :issued_at, :expires_at, :status, :job_id)",
      )
      .run({
        code_hash: HASH(1),
        territory_id: "11".repeat(32),
        issuer_key_id: "op-1",
        batch_id: "lote",
        issued_at: T0,
        expires_at: T0 + 1,
        status: "issued",
        job_id: null,
        ...over,
      }).lastInsertRowid;
  const insertJob = (db: Db): number =>
    db
      .prepare(
        "INSERT INTO jobs (kind, scope, request_hash, payload, state, created_at, updated_at, expires_at) VALUES ('redeem-invite', 'redeem-invite', 'h', '{}', 'succeeded', ?, ?, ?)",
      )
      .run([T0, T0, T0 + 1]).lastInsertRowid;

  it("[TM-INV-09] de un código solo cabe su hash: 32 bytes exactos, y uno solo por código", () => {
    const db = migrated();
    insertInvite(db);
    expect(() => insertInvite(db)).toThrow(/UNIQUE constraint failed: invites.code_hash/);
    expect(() => insertInvite(db, { code_hash: new Uint8Array(31) })).toThrow(/CHECK constraint failed/);
    expect(() => insertInvite(db, { code_hash: new Uint8Array(33) })).toThrow(/CHECK constraint failed/);
    // Un código en claro (20 símbolos) no entra en esa columna, ni como texto ni como bytes.
    expect(() => insertInvite(db, { code_hash: "0123ABCDEFGHJKMNPQRS" })).toThrow(/cannot store TEXT value in BLOB column/);
    expect(() => insertInvite(db, { code_hash: Buffer.from("0123ABCDEFGHJKMNPQRS", "ascii") })).toThrow(/CHECK constraint failed/);
    expect(() => insertInvite(db, { code_hash: null })).toThrow(/NOT NULL constraint failed/);
    expect(db.prepare("SELECT count(*) AS n FROM invites").get()).toEqual({ n: 1 });
  });

  it("una invitación es de una llave que consta, tiene un estado conocido y su id no se reutiliza", () => {
    const db = migrated();
    expect(() => insertInvite(db, { issuer_key_id: "nadie" })).toThrow(/FOREIGN KEY constraint failed/);
    expect(() => insertInvite(db, { status: "expired" })).toThrow(/CHECK constraint failed/);
    expect(() => insertInvite(db, { expires_at: "mañana" })).toThrow(/cannot store TEXT value in INTEGER column/);
    // La llave de una invitación no se puede borrar.
    insertInvite(db);
    expect(() => db.prepare("DELETE FROM operator_keys WHERE key_id = 'op-1'").run()).toThrow(/FOREIGN KEY constraint failed/);

    const second = insertInvite(db, { code_hash: HASH(2) });
    db.prepare("DELETE FROM invites WHERE id = ?").run([second]);
    expect(insertInvite(db, { code_hash: HASH(3) })).toBe(second + 1);
  });

  it("cuando el diario borra la tarea de un canje, la invitación se queda sin `job_id` y con todo lo demás", () => {
    const db = migrated();
    const job = insertJob(db);
    const invite = insertInvite(db, { status: "redeemed", job_id: job });
    expect(() => insertInvite(db, { code_hash: HASH(2), job_id: 9_999 })).toThrow(/FOREIGN KEY constraint failed/);

    db.prepare("DELETE FROM jobs WHERE id = ?").run([job]);
    expect(db.prepare("SELECT id, status, job_id FROM invites").all()).toEqual([{ id: invite, status: "redeemed", job_id: null }]);
  });

  it("las llaves del operador: un id y una clave pública por llave, activa o retirada; un nonce por llave una sola vez", () => {
    const db = migrated();
    const insertKey = (id: string, publicKey: string, status: string): unknown =>
      db.prepare("INSERT INTO operator_keys (key_id, public_key, purpose, status, first_seen_at) VALUES (?, ?, 'invites', ?, ?)").run([id, publicKey, status, T0]);
    expect(() => insertKey("op-1", "GB", "active")).toThrow(/UNIQUE constraint failed: operator_keys.key_id/);
    expect(() => insertKey("op-2", "GA", "active")).toThrow(/UNIQUE constraint failed: operator_keys.public_key/);
    expect(() => insertKey("op-2", "GB", "suspendida")).toThrow(/CHECK constraint failed/);
    insertKey("op-2", "GB", "retired");

    const insertNonce = (keyId: string, nonce: string): unknown =>
      db.prepare("INSERT INTO operator_nonces (key_id, nonce, seen_at) VALUES (?, ?, ?)").run([keyId, nonce, T0]);
    insertNonce("op-1", "n1");
    expect(() => insertNonce("op-1", "n1")).toThrow(/UNIQUE constraint failed/);
    insertNonce("op-2", "n1");
    insertNonce("op-1", "n2");
    expect(db.prepare("SELECT count(*) AS n FROM operator_nonces").get()).toEqual({ n: 3 });
  });

  it("[TM-INV-08] un evento de auditoría guarda dos hashes de 32 bytes, y la tabla solo admite inserciones", () => {
    const db = migrated();
    const insertEvent = (id: number, prev: Uint8Array, hash: Uint8Array): unknown =>
      db
        .prepare("INSERT INTO audit_events (id, at, kind, actor, detail, prev_hash, hash) VALUES (?, ?, 'invites.issued', 'operator:op-1', '{}', ?, ?)")
        .run([id, T0, prev, hash]);
    insertEvent(1, HASH(0), HASH(1));
    expect(() => insertEvent(2, new Uint8Array(31), HASH(2))).toThrow(/CHECK constraint failed/);
    expect(() => insertEvent(2, HASH(1), new Uint8Array(33))).toThrow(/CHECK constraint failed/);
    expect(() => db.prepare("UPDATE audit_events SET actor = 'otro' WHERE id = 1").run()).toThrow(/no admite UPDATE/);
    expect(() => db.prepare("DELETE FROM audit_events WHERE id = 1").run()).toThrow(/no admite DELETE/);
    expect(() => db.prepare("DELETE FROM audit_events").run()).toThrow(/no admite DELETE/);
    expect(() =>
      db
        .prepare("INSERT OR REPLACE INTO audit_events (id, at, kind, actor, detail, prev_hash, hash) VALUES (1, ?, 'x', 'y', '{}', ?, ?)")
        .run([T0, HASH(0), HASH(9)]),
    ).toThrow(/no admite reemplazar una fila/);
    expect(db.prepare("SELECT id, actor FROM audit_events").all()).toEqual([{ id: 1, actor: "operator:op-1" }]);
    // Los tres triggers son parte del esquema: quitar uno es cambiar la migración.
    const triggers = db.prepare<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").all();
    expect(triggers.map((t) => t.name)).toEqual(["audit_events_no_delete", "audit_events_no_replace", "audit_events_no_update"]);
  });
});

describe("de la versión 2 a la última", () => {
  it("[TM-DUR-01] una base en la versión 2 con datos migra sin perder una fila, y deja su instantánea previa", () => {
    const { db, file } = fresh();
    const UP_TO_2 = [migration0001, migration0002];
    migrate(db, { migrations: UP_TO_2, now: () => FIXTURE_T0 });
    insertFixtureRows(db);
    // Lo que trajo la versión 2, escrito con el código de verdad: una llave, dos invitaciones y su auditoría.
    const audit = new AuditLog(db, { now: () => FIXTURE_T0 });
    new OperatorKeys(db, { audit, now: () => FIXTURE_T0 }).sync([
      { id: "op-1", publicKey: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", purpose: "invites", status: "active" },
    ]);
    const hashes = [hashInviteCode(generateInviteCode()), hashInviteCode(generateInviteCode())];
    new InviteStore(db, { audit, now: () => FIXTURE_T0 }).issue({
      issuerKeyId: "op-1",
      territoryId: "11".repeat(32),
      expiresAt: FIXTURE_T0 + 86_400_000,
      codeHashes: hashes,
    });
    const V2_TABLES = ["audit_events", "invites", "operator_keys", "operator_nonces"];
    const dump = (source: Db): unknown[][] => V2_TABLES.map((table) => source.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all());
    const before = dump(db);
    expect(before.map((rows) => rows.length)).toEqual([2, 2, 1, 0]);
    const pending = MIGRATIONS.slice(2).map((m) => m.version);
    expect(inspectSchema(db)).toMatchObject({ state: "behind", current: 2, pending });

    const later = FIXTURE_T0 + 3_600_000;
    const result = migrate(db, { now: () => later });
    expect(result).toMatchObject({ from: 2, to: MIGRATIONS.length, applied: pending });
    expect(readFixtureTables(db)).toEqual(FIXTURE_ROWS);
    expect(dump(db)).toEqual(before);
    for (const table of ["event_sources", "events", "event_gaps", "pocket_receipts"]) {
      expect(db.prepare<{ n: number }>(`SELECT count(*) AS n FROM "${table}"`).get()).toEqual({ n: 0 });
    }
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);

    // La instantánea previa está en la versión 2, con las mismas filas y sin las tablas nuevas.
    expect(result.snapshot?.path).toBe(`${file}.pre-migrate-v2-${fileStamp(later)}`);
    const snapshot = closing(openDatabase(result.snapshot?.path ?? "", { readOnly: true }));
    expect(inspectSchema(snapshot)).toMatchObject({ state: "behind", current: 2, pending });
    expect(readFixtureTables(snapshot)).toEqual(FIXTURE_ROWS);
    expect(dump(snapshot)).toEqual(before);
    expect(tables(snapshot)).not.toContain("events");

    // Y lo nuevo funciona sobre lo viejo: el índice guarda una página, y la auditoría sigue encadenada.
    const state = sqliteState(db, { now: () => later });
    const [payments] = eventSourcesFor({ pool: "CD775D33SPEO3BTAZIEQTQGN6HERTR5YNEQOZWWKXLDKLJ2B34LCKBE2", treasury: "CACZWU3BXMCHI23CFN2GTPWCGSQKABMYF7EOMA2J63RMGAEZVXDFPATB" });
    const source = state.events.createSource(payments!, 1_000);
    const id = "0000004294967296000-0000000000";
    state.events.commit(source.id, {
      expectedCursor: null,
      cursor: id,
      lastLedger: 999,
      events: [{ id, ledger: 1_000, closedAt: later, txHash: "ab".repeat(32), territoryId: "11".repeat(32), payload: { amount: "1" } }],
    });
    expect(state.events.list({ throughLedger: 1_000, limit: 10 }).map((e) => e.id)).toEqual([id]);
    expect(state.audit.verify()).toMatchObject({ ok: true, count: 2 });
    expect(state.invites.findByHash(hashes[0]!)).toMatchObject({ status: "issued", issuerActive: true });
  });
});

describe("esquema de la versión 3", () => {
  const POOL = "CD775D33SPEO3BTAZIEQTQGN6HERTR5YNEQOZWWKXLDKLJ2B34LCKBE2";
  function migrated(): Db {
    const { db } = fresh();
    migrate(db, { now: () => T0 });
    return db;
  }
  const insertSource = (db: Db, over: Record<string, string | number | null> = {}): number =>
    db
      .prepare("INSERT INTO event_sources (contract_id, kind, schema_version, start_ledger) VALUES (:contract_id, :kind, :schema_version, :start_ledger)")
      .run({ contract_id: POOL, kind: "payment", schema_version: 1, start_ledger: 1_000, ...over }).lastInsertRowid;
  const insertEvent = (db: Db, over: Record<string, string | number | null> = {}): unknown =>
    db
      .prepare(
        "INSERT INTO events (id, source_id, ledger, closed_at, tx_hash, event_index, territory_id, payload) " +
          "VALUES (:id, :source_id, :ledger, :closed_at, :tx_hash, :event_index, :territory_id, :payload)",
      )
      .run({ id: "e1", source_id: 1, ledger: 1_000, closed_at: T0, tx_hash: "ab".repeat(32), event_index: 0, territory_id: "11".repeat(32), payload: "{}", ...over });
  const insertGap = (db: Db, over: Record<string, string | number | null> = {}): unknown =>
    db
      .prepare("INSERT INTO event_gaps (source_id, from_ledger, to_ledger, detected_at, reason) VALUES (:source_id, :from_ledger, :to_ledger, :detected_at, :reason)")
      .run({ source_id: 1, from_ledger: 1_000, to_ledger: 2_000, detected_at: T0, reason: "retention", ...over });

  it("una fuente por contrato y tipo de evento, con versión y punto de partida válidos; su id no se reutiliza", () => {
    const db = migrated();
    const first = insertSource(db);
    expect(() => insertSource(db)).toThrow(/UNIQUE constraint failed: event_sources.contract_id, event_sources.kind/);
    expect(() => insertSource(db, { kind: "" })).toThrow(/CHECK constraint failed/);
    expect(() => insertSource(db, { kind: "execution", schema_version: 0 })).toThrow(/CHECK constraint failed/);
    expect(() => insertSource(db, { kind: "execution", start_ledger: 0 })).toThrow(/CHECK constraint failed/);
    expect(() => insertSource(db, { kind: "execution", start_ledger: "mil" })).toThrow(/cannot store TEXT value in INTEGER column/);
    expect(() => insertSource(db, { kind: null })).toThrow(/NOT NULL constraint failed/);
    // Una fuente recién creada no tiene cursor ni nada leído.
    expect(db.prepare("SELECT cursor, last_ledger, updated_at FROM event_sources").all()).toEqual([{ cursor: null, last_ledger: null, updated_at: null }]);

    const second = insertSource(db, { kind: "execution" });
    db.prepare("DELETE FROM event_sources WHERE id = ?").run([second]);
    expect(insertSource(db, { kind: "execution" })).toBe(second + 1);
    expect(first).toBe(1);
  });

  it("[TM-EVT-01] un evento cabe una sola vez: por su id, y por su transacción y su posición dentro de la fuente", () => {
    const db = migrated();
    insertSource(db);
    insertSource(db, { kind: "execution" });
    insertEvent(db);
    // El mismo id no entra dos veces, aunque diga venir de otra transacción...
    expect(() => insertEvent(db, { tx_hash: "ef".repeat(32) })).toThrow(/UNIQUE constraint failed: events.id/);
    // ...ni la misma posición de la misma transacción con otro id.
    expect(() => insertEvent(db, { id: "e2" })).toThrow(/UNIQUE constraint failed: events.tx_hash, events.event_index, events.source_id/);
    // Otra posición, otra transacción u otra fuente sí son otro evento.
    insertEvent(db, { id: "e2", event_index: 1 });
    insertEvent(db, { id: "e3", tx_hash: "cd".repeat(32) });
    insertEvent(db, { id: "e4", source_id: 2 });
    expect(db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({ n: 4 });
  });

  it("un evento es de una fuente que existe y lleva todos sus datos, con su tipo; la fuente de un evento no se puede borrar", () => {
    const db = migrated();
    insertSource(db);
    expect(() => insertEvent(db, { source_id: 99 })).toThrow(/FOREIGN KEY constraint failed/);
    expect(() => insertEvent(db, { ledger: "mil" })).toThrow(/cannot store TEXT value in INTEGER column/);
    expect(() => insertEvent(db, { closed_at: "ayer" })).toThrow(/cannot store TEXT value in INTEGER column/);
    for (const column of ["id", "source_id", "ledger", "closed_at", "tx_hash", "event_index", "payload"]) {
      expect(() => insertEvent(db, { [column]: null }), column).toThrow(/NOT NULL constraint failed/);
    }
    // El territorio es lo único opcional.
    insertEvent(db, { territory_id: null });
    expect(() => db.prepare("DELETE FROM event_sources WHERE id = 1").run()).toThrow(/FOREIGN KEY constraint failed/);
  });

  it("[TM-EVT-02] un hueco es un rango de ledgers de una fuente, con su motivo, y no se anota dos veces", () => {
    const db = migrated();
    insertSource(db);
    insertGap(db);
    expect(() => insertGap(db)).toThrow(/UNIQUE constraint failed/);
    // El mismo rango con otro motivo es otro hueco; un ledger solo también es un rango.
    insertGap(db, { reason: "undecodable" });
    insertGap(db, { from_ledger: 3_000, to_ledger: 3_000 });
    expect(() => insertGap(db, { from_ledger: 2_001, to_ledger: 2_000 })).toThrow(/CHECK constraint failed/);
    expect(() => insertGap(db, { from_ledger: 0, to_ledger: 10 })).toThrow(/CHECK constraint failed/);
    expect(() => insertGap(db, { from_ledger: 5_000, to_ledger: 6_000, reason: "" })).toThrow(/CHECK constraint failed/);
    expect(() => insertGap(db, { from_ledger: 5_000, to_ledger: 6_000, source_id: 99 })).toThrow(/FOREIGN KEY constraint failed/);
    expect(() => insertGap(db, { from_ledger: 5_000, to_ledger: 6_000, detected_at: null })).toThrow(/NOT NULL constraint failed/);
    expect(db.prepare("SELECT count(*) AS n FROM event_gaps").get()).toEqual({ n: 3 });
    // Una fuente con huecos tampoco se puede borrar.
    expect(() => db.prepare("DELETE FROM event_sources WHERE id = 1").run()).toThrow(/FOREIGN KEY constraint failed/);
  });

  it("los índices de la lista de eventos son parte del esquema", () => {
    const db = migrated();
    const indexes = db
      .prepare<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'events' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all();
    expect(indexes.map((i) => i.name)).toEqual(["events_source", "events_territory"]);
  });
});
