/**
 * Migración 0002: llaves del operador, invitaciones y registro de auditoría.
 *
 * Como en la 0001, el texto de `sql` es parte del contrato: su SHA-256 queda
 * guardado en cada base migrada. Desde el primer tag que la incluya no se toca.
 * Va en ASCII, sin tildes.
 *
 * Respecto del esquema de partida del plan (seccion 6.3.2) cambia esto:
 *  - `invites.job_id` lleva ON DELETE SET NULL. El diario borra las tareas
 *    terminadas cuando vence su plazo; sin eso, la invitacion que apunta a una
 *    de ellas impediria borrarla.
 *  - `invites.ledger`. Con la tarea ya borrada, la invitacion sigue pudiendo
 *    responder lo mismo que respondio el canje: hash y ledger.
 *  - `invites.id` es AUTOINCREMENT, como `jobs.id`: el id es el sujeto de los
 *    eventos de auditoria y no debe reutilizarse nunca.
 *  - Un CHECK del largo de cada hash y tres indices.
 *  - `audit_events` lleva tres triggers y no dos: ademas de UPDATE y DELETE se
 *    aborta el INSERT que reemplazaria una fila (INSERT OR REPLACE).
 */
import type { Migration } from "../migrate.js";

export const migration0002: Migration = {
  version: 2,
  name: "invites",
  sql: `
-- Llaves publicas del operador, reflejo de OPERATOR_KEYS. El relayer no guarda
-- ningun secreto de emision. Una llave retirada no vuelve a activarse, y una
-- fila no se borra nunca: las invitaciones que emitio siguen apuntando a ella.
CREATE TABLE operator_keys (
  key_id        TEXT    PRIMARY KEY,
  public_key    TEXT    NOT NULL UNIQUE,
  purpose       TEXT    NOT NULL,
  status        TEXT    NOT NULL CHECK (status IN ('active', 'retired')),
  first_seen_at INTEGER NOT NULL,
  retired_at    INTEGER
) STRICT, WITHOUT ROWID;

-- Nonces de las peticiones de operador ya aceptadas. Una fila se escribe solo
-- despues de verificar la firma: una peticion sin autenticar no llena la tabla.
CREATE TABLE operator_nonces (
  key_id  TEXT    NOT NULL,
  nonce   TEXT    NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (key_id, nonce)
) STRICT, WITHOUT ROWID;

-- Invitaciones. Del codigo solo se guarda su hash (32 bytes); el codigo en
-- claro no entra nunca en esta base. Tiempos en milisegundos Unix.
CREATE TABLE invites (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash        BLOB    NOT NULL UNIQUE CHECK (length(code_hash) = 32),
  territory_id     TEXT    NOT NULL,
  issuer_key_id    TEXT    NOT NULL REFERENCES operator_keys (key_id),
  batch_id         TEXT    NOT NULL,
  issued_at        INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  status           TEXT    NOT NULL CHECK (status IN ('issued', 'reserved', 'redeemed', 'revoked')),
  -- La tarea que la canjea o la canjeo. Queda en NULL cuando el diario borra
  -- esa tarea, o cuando el canje no se aplico y la invitacion vuelve a quedar libre.
  job_id           INTEGER REFERENCES jobs (id) ON DELETE SET NULL,
  resident_address TEXT,
  redeemed_at      INTEGER,
  tx_hash          TEXT,
  ledger           INTEGER,
  -- En una invitacion reservada: se pidio revocarla con su canje en curso. Si
  -- ese canje no se aplica, queda revocada en vez de volver a quedar libre.
  revoked_at       INTEGER,
  revoked_by       TEXT
) STRICT;

CREATE INDEX invites_batch ON invites (batch_id);
CREATE INDEX invites_issuer ON invites (issuer_key_id, status);
CREATE INDEX invites_job ON invites (job_id);

-- Registro de auditoria: solo se inserta. Cada fila guarda el hash de la
-- anterior, asi que alterar o quitar una rompe la cadena de ahi en adelante.
CREATE TABLE audit_events (
  id         INTEGER PRIMARY KEY,
  at         INTEGER NOT NULL,
  kind       TEXT    NOT NULL,
  actor      TEXT    NOT NULL,
  -- El id de la invitacion o del lote. Nunca un codigo ni su hash.
  subject    TEXT,
  request_id TEXT,
  detail     TEXT    NOT NULL,
  prev_hash  BLOB    NOT NULL CHECK (length(prev_hash) = 32),
  hash       BLOB    NOT NULL CHECK (length(hash) = 32)
) STRICT;

CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events es de solo insercion: no admite UPDATE');
END;

CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events es de solo insercion: no admite DELETE');
END;

-- INSERT OR REPLACE borra la fila que choca SIN disparar el trigger de DELETE
-- (SQLite solo lo dispara con los triggers recursivos activados). Se cierra aqui.
CREATE TRIGGER audit_events_no_replace BEFORE INSERT ON audit_events
WHEN EXISTS (SELECT 1 FROM audit_events WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'audit_events es de solo insercion: no admite reemplazar una fila');
END;
`,
};
