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
import { MIGRATIONS } from "../../src/db/migrations/index.js";
import { type Db, openDatabase } from "../../src/db/open.js";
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

    expect(tables(db)).toEqual(["daily_salts", "job_attempts", "jobs", "quota_windows", "schema_migrations"]);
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

describe("la migración 0001 no cambia sin que se note", () => {
  it("su checksum es el que quedó fijado aquí", () => {
    // Si este test falla, alguien editó una migración que ya puede estar aplicada.
    // Lo correcto casi siempre es deshacer el cambio y escribir una migración nueva.
    expect(migration0001.version).toBe(1);
    expect(migration0001.name).toBe("core");
    expect(migrationChecksum(migration0001)).toBe("d5e843822f2a29be1be4550005b54f2a492e6ff9f5c49dbfa2ef63a6939defc4");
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
