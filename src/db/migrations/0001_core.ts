/**
 * Migración 0001: cupos, sales diarias y diario de tareas.
 *
 * El texto de `sql` es parte del contrato: su SHA-256 queda guardado en cada base
 * migrada y el relayer se niega a arrancar si deja de coincidir. Desde el primer
 * tag que la incluya no se toca ni una coma; lo que haga falta va en una migración
 * nueva. (Los saltos de línea no afectan: JavaScript los normaliza a LF dentro de
 * una plantilla, se haya clonado el repo con CRLF o no. Y el SQL va en ASCII a
 * propósito, sin tildes, para que tampoco dependa de cómo se guarde el archivo.)
 */
import type { Migration } from "../migrate.js";

export const migration0001: Migration = {
  version: 1,
  name: "core",
  sql: `
-- Cupos por ventana fija. "bucket" es el cupo y "key" a quien se le cuenta:
-- una direccion, el seudonimo de una IP o un valor fijo para el cupo global.
CREATE TABLE quota_windows (
  bucket       TEXT    NOT NULL,
  key          TEXT    NOT NULL,
  window_start INTEGER NOT NULL,
  window_end   INTEGER NOT NULL,
  count        INTEGER NOT NULL CHECK (count >= 0),
  PRIMARY KEY (bucket, key)
) STRICT, WITHOUT ROWID;

-- Sal del dia para el seudonimo de IP. "day" es el dia UTC (dias desde 1970).
CREATE TABLE daily_salts (
  day  INTEGER PRIMARY KEY,
  salt BLOB    NOT NULL
) STRICT;

-- Diario de tareas: una fila por peticion aceptada que firma una transaccion.
-- Tiempos en milisegundos Unix. AUTOINCREMENT: un id nunca se reutiliza, aunque
-- se purguen las filas vencidas.
CREATE TABLE jobs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  kind            TEXT    NOT NULL,
  scope           TEXT    NOT NULL,
  -- NULL si la peticion no la trajo, o si la tarea fallo y la llave se libero.
  idempotency_key TEXT,
  request_hash    TEXT    NOT NULL,
  -- JSON canonico de la entrada ya validada. Nunca un codigo ni un secreto.
  payload         TEXT    NOT NULL,
  state           TEXT    NOT NULL CHECK (state IN ('accepted', 'in_flight', 'succeeded', 'failed', 'aborted', 'needs_review')),
  result          TEXT,
  error           TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX jobs_idempotency ON jobs (scope, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Intentos: un envelope firmado por fila, escrito ANTES de enviarlo a la red.
CREATE TABLE job_attempts (
  job_id          INTEGER NOT NULL REFERENCES jobs (id),
  n               INTEGER NOT NULL,
  tx_hash         TEXT    NOT NULL UNIQUE,
  envelope_xdr    TEXT    NOT NULL,
  -- Numero de secuencia del envelope. Es un entero de 64 bits: va como texto.
  source_sequence TEXT    NOT NULL,
  -- timeBounds.maxTime del envelope, tal como se firmo: SEGUNDOS Unix. Es el
  -- unico tiempo de esta base que no va en milisegundos.
  max_time        INTEGER NOT NULL,
  state           TEXT    NOT NULL CHECK (state IN ('pending', 'success', 'failed', 'expired', 'rejected', 'unknown')),
  ledger          INTEGER,
  tx_result       TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (job_id, n)
) STRICT, WITHOUT ROWID;

-- Como mucho UN intento pendiente en toda la base. El relayer firma con una sola
-- cuenta y nunca construye un segundo envelope mientras el primero pueda
-- aplicarse; si un error de programacion lo intentara, falla aqui, al escribir
-- el intento y antes de enviar nada.
CREATE UNIQUE INDEX job_attempts_single_pending ON job_attempts (state) WHERE state = 'pending';
`,
};
