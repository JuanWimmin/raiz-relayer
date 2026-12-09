/**
 * Migraciones versionadas, solo hacia adelante.
 *
 * Cada migración aplicada deja una fila en `schema_migrations` con el SHA-256 de
 * su SQL. Con eso el relayer distingue cuatro situaciones y no adivina ninguna:
 *
 *  - al día: no hay nada que hacer;
 *  - atrasada (o vacía): faltan migraciones. Se aplican con `migrate()`, que es lo
 *    que corre el comando `raiz-relayer migrate`. El servidor NO migra por su
 *    cuenta salvo con `MIGRATE_ON_START=true`;
 *  - adelantada: la base tiene migraciones que este código no conoce (se arrancó
 *    una versión anterior del relayer). Se rechaza: no hay vuelta atrás automática;
 *  - alterada: una migración ya aplicada no coincide con la del código. Se rechaza.
 *
 * Cada migración corre en su propia transacción: o entra entera, con su fila, o
 * no entra. Antes de migrar una base que ya tenía migraciones se saca una
 * instantánea al lado (`<base>.pre-migrate-v<versión>-<fecha>`), y si esa
 * instantánea falla, no se migra.
 */
import { createHash } from "node:crypto";
import { type BackupInfo, createBackup, fileStamp } from "./backup.js";
import { DbError } from "./errors.js";
import { MIGRATIONS } from "./migrations/index.js";
import type { Db } from "./open.js";
import { transaction } from "./tx.js";

export interface Migration {
  /** 1, 2, 3… sin huecos. */
  readonly version: number;
  /** Nombre corto en minúsculas, por ejemplo `core`. */
  readonly name: string;
  /** SQL de la migración. No puede traer BEGIN ni COMMIT: la transacción la pone `migrate()`. */
  readonly sql: string;
}

export interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
  appliedAt: number;
}

export type SchemaState = "empty" | "behind" | "current" | "ahead" | "mismatch";

export interface SchemaStatus {
  state: SchemaState;
  /** Versión más alta aplicada en la base (0 si ninguna). */
  current: number;
  /** Versión más alta que conoce este código. */
  latest: number;
  applied: AppliedMigration[];
  /** Versiones que faltan por aplicar. */
  pending: number[];
  /** Por qué la base está `ahead` o `mismatch`, en frases para quien opera. */
  problems: string[];
}

export interface MigrateOptions {
  migrations?: readonly Migration[] | undefined;
  /** Reloj inyectable (milisegundos Unix). */
  now?: (() => number) | undefined;
  /**
   * Instantánea automática antes de migrar una base que ya tenía migraciones.
   * Solo la desactiva `restore`, que trabaja sobre una copia.
   */
  snapshot?: boolean | undefined;
}

export interface MigrateResult {
  from: number;
  to: number;
  /** Versiones aplicadas en esta llamada. */
  applied: number[];
  /** La instantánea previa, si se sacó. */
  snapshot: BackupInfo | null;
}

const CREATE_SCHEMA_MIGRATIONS = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  checksum   TEXT    NOT NULL,
  applied_at INTEGER NOT NULL
) STRICT`;

/** SHA-256 (hexadecimal) del SQL de una migración. */
export function migrationChecksum(migration: Migration): string {
  return createHash("sha256").update(migration.sql, "utf8").digest("hex");
}

function label(migration: Migration): string {
  return `${String(migration.version).padStart(4, "0")}_${migration.name}`;
}

/** Comprueba que la lista del código está bien formada. Un fallo aquí es un error de programación. */
export function validateMigrations(migrations: readonly Migration[]): void {
  if (migrations.length === 0) {
    throw new DbError("MIGRATIONS_INVALID", "La lista de migraciones está vacía.");
  }
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) {
      throw new DbError(
        "MIGRATIONS_INVALID",
        `Las migraciones deben ir numeradas 1, 2, 3… sin huecos: en la posición ${i + 1} está la versión ${m.version}.`,
      );
    }
    if (!/^[a-z][a-z0-9_]*$/.test(m.name)) {
      throw new DbError("MIGRATIONS_INVALID", `Nombre de migración inválido en la versión ${m.version}: "${m.name}".`);
    }
    if (m.sql.trim() === "") {
      throw new DbError("MIGRATIONS_INVALID", `La migración ${label(m)} no tiene SQL.`);
    }
    // Un retorno de carro cambiaría el checksum según cómo se clonó el repo.
    if (m.sql.includes("\r")) {
      throw new DbError("MIGRATIONS_INVALID", `El SQL de la migración ${label(m)} contiene retornos de carro.`);
    }
  });
}

/** Lee el estado del esquema sin modificar nada. */
export function inspectSchema(db: Db, migrations: readonly Migration[] = MIGRATIONS): SchemaStatus {
  const hasTable =
    db.prepare("SELECT 1 AS x FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'").get() !==
    undefined;
  const applied: AppliedMigration[] = hasTable
    ? db
        .prepare<{ version: number; name: string; checksum: string; applied_at: number }>(
          "SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version",
        )
        .all()
        .map((r) => ({ version: r.version, name: r.name, checksum: r.checksum, appliedAt: r.applied_at }))
    : [];

  const latest = migrations.length;
  const altered: string[] = [];
  const unknown: string[] = [];
  applied.forEach((row, i) => {
    if (row.version !== i + 1) {
      altered.push(`la tabla schema_migrations no es consecutiva: en la posición ${i + 1} está la versión ${row.version}`);
      return;
    }
    const migration = migrations[i];
    if (migration === undefined) {
      unknown.push(`la base tiene la migración ${row.version} (${row.name}), que este código no conoce`);
      return;
    }
    if (row.name !== migration.name) {
      altered.push(
        `la migración ${row.version} se aplicó con el nombre "${row.name}" y el código la llama "${migration.name}"`,
      );
      return;
    }
    const expected = migrationChecksum(migration);
    if (row.checksum !== expected) {
      altered.push(
        `la migración ${label(migration)} se aplicó con otro contenido ` +
          `(la base guarda ${row.checksum.slice(0, 12)}… y el código tiene ${expected.slice(0, 12)}…)`,
      );
    }
  });

  const current = applied.length === 0 ? 0 : Math.max(...applied.map((a) => a.version));
  let state: SchemaState;
  if (altered.length > 0) state = "mismatch";
  else if (unknown.length > 0) state = "ahead";
  else if (applied.length === 0) state = "empty";
  else if (applied.length < latest) state = "behind";
  else state = "current";

  const pending =
    state === "empty" || state === "behind" ? migrations.slice(applied.length).map((m) => m.version) : [];
  return { state, current, latest, applied, pending, problems: [...altered, ...unknown] };
}

/** Lanza si la base está alterada o adelantada: en esos dos casos nunca se escribe en ella. */
export function assertSchemaUsable(db: Db, status: SchemaStatus): void {
  if (status.state === "mismatch") {
    throw new DbError(
      "SCHEMA_MISMATCH",
      `La base de datos ${db.path} no coincide con las migraciones de este código: ${status.problems.join("; ")}. ` +
        "No se toca. Si es una base de desarrollo, bórrala y vuelve a migrar; si no, restaura un respaldo.",
    );
  }
  if (status.state === "ahead") {
    throw new DbError(
      "SCHEMA_AHEAD",
      `La base de datos ${db.path} está en la versión ${status.current} del esquema y este relayer solo conoce hasta la ` +
        `${status.latest}: ${status.problems.join("; ")}. Arranca la versión del relayer que la migró, o restaura un respaldo anterior.`,
    );
  }
}

/**
 * Aplica UNA migración en su transacción. Devuelve `false` si ya estaba aplicada
 * (otro proceso la corrió mientras este esperaba el bloqueo). Exportada para los tests.
 */
export function applyMigration(db: Db, migration: Migration, now: () => number): boolean {
  try {
    return transaction(db, () => {
      db.exec(CREATE_SCHEMA_MIGRATIONS);
      const current = db
        .prepare<{ v: number }>("SELECT coalesce(max(version), 0) AS v FROM schema_migrations")
        .get()!.v;
      if (current >= migration.version) return false;
      if (current !== migration.version - 1) {
        throw new DbError(
          "SCHEMA_MISMATCH",
          `No se puede aplicar la migración ${label(migration)}: la base está en la versión ${current}.`,
        );
      }
      db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)").run([
        migration.version,
        migration.name,
        migrationChecksum(migration),
        now(),
      ]);
      return true;
    });
  } catch (e) {
    if (e instanceof DbError) throw e;
    throw new DbError(
      "MIGRATION_FAILED",
      `La migración ${label(migration)} falló y se deshizo entera: ${(e as Error).message}`,
      { cause: e },
    );
  }
}

/** Aplica las migraciones pendientes. Repetirla sobre una base al día no cambia nada. */
export function migrate(db: Db, options: MigrateOptions = {}): MigrateResult {
  const migrations = options.migrations ?? MIGRATIONS;
  const now = options.now ?? Date.now;
  validateMigrations(migrations);

  const before = inspectSchema(db, migrations);
  assertSchemaUsable(db, before);
  if (before.pending.length === 0) {
    return { from: before.current, to: before.current, applied: [], snapshot: null };
  }

  let snapshot: BackupInfo | null = null;
  if (before.current > 0 && options.snapshot !== false) {
    snapshot = createBackup(db, `${db.path}.pre-migrate-v${before.current}-${fileStamp(now())}`);
  }

  const applied: number[] = [];
  for (const migration of migrations.slice(before.current)) {
    if (applyMigration(db, migration, now)) applied.push(migration.version);
  }

  // Si otro proceso migró a la vez, aquí se comprueba que aplicó lo mismo.
  const after = inspectSchema(db, migrations);
  assertSchemaUsable(db, after);
  return { from: before.current, to: after.current, applied, snapshot };
}

export interface EnsureSchemaOptions extends MigrateOptions {
  /** `MIGRATE_ON_START`: si faltan migraciones, aplicarlas en vez de negarse a arrancar. */
  migrateOnStart: boolean;
}

/**
 * Lo que hace el servidor al arrancar: comprueba versión y checksums. Si la base
 * no está al día, se niega (`SCHEMA_NOT_READY`, con el comando que hay que
 * correr) salvo que `migrateOnStart` pida migrar aquí mismo.
 */
export function ensureSchemaReady(
  db: Db,
  options: EnsureSchemaOptions,
): { status: SchemaStatus; migrated: MigrateResult | null } {
  const migrations = options.migrations ?? MIGRATIONS;
  validateMigrations(migrations);
  const status = inspectSchema(db, migrations);
  assertSchemaUsable(db, status);
  if (status.state === "current") return { status, migrated: null };

  if (!options.migrateOnStart) {
    throw new DbError(
      "SCHEMA_NOT_READY",
      `La base de datos ${db.path} está en la versión ${status.current} del esquema y este relayer necesita la ${status.latest}. ` +
        'Corre "raiz-relayer migrate" antes de arrancar. Si la plataforma no permite un paso previo con el volumen montado, ' +
        "arranca con MIGRATE_ON_START=true.",
    );
  }
  const migrated = migrate(db, options);
  return { status: inspectSchema(db, migrations), migrated };
}
