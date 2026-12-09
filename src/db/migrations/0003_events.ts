/**
 * Migración 0003: índice de eventos de los contratos.
 *
 * Como en las anteriores, el texto de `sql` es parte del contrato: su SHA-256
 * queda guardado en cada base migrada. Desde el primer tag que la incluya no se
 * toca. Va en ASCII, sin tildes.
 *
 * Respecto del esquema de partida del plan (seccion 6.3.2) cambia esto:
 *  - `event_sources.kind` no lleva una lista cerrada en un CHECK. La 0.5.0 suma
 *    tipos de evento, y cambiar un CHECK en SQLite obliga a reconstruir la tabla
 *    con las otras dos apuntando a ella. Los tipos que existen los decide el
 *    codigo (src/events/sources.ts), que es el unico que crea fuentes.
 *  - `event_gaps` lleva `id`, `reason` y un UNIQUE: un mismo hueco no se anota
 *    dos veces, y se distingue lo que el RPC ya no tenia (`retention`) de lo que
 *    esta version no supo leer (`undecodable`). Tampoco `reason` lleva lista
 *    cerrada, por lo mismo que `kind`.
 *  - Los ids de las fuentes son AUTOINCREMENT, como los de las tareas y las
 *    invitaciones: no se reutilizan.
 *  - Dos indices para las consultas de la API.
 */
import type { Migration } from "../migrate.js";

export const migration0003: Migration = {
  version: 3,
  name: "events",
  sql: `
-- Fuentes del indice: un contrato y un tipo de evento, con la version del
-- formato que emite ese contrato. cursor es el del RPC; last_ledger, el ultimo
-- ledger leido entero. Los dos se escriben en la misma transaccion que los
-- eventos de cada pagina. Tiempos en milisegundos Unix.
CREATE TABLE event_sources (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id    TEXT    NOT NULL,
  kind           TEXT    NOT NULL CHECK (length(kind) > 0),
  schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
  start_ledger   INTEGER NOT NULL CHECK (start_ledger >= 1),
  cursor         TEXT,
  last_ledger    INTEGER,
  updated_at     INTEGER,
  UNIQUE (contract_id, kind)
) STRICT;

-- Eventos ya decodificados. El id es el que da el RPC: ordena por ledger,
-- transaccion, operacion y posicion, asi que ordenar por id es ordenar por la
-- cadena. El payload es JSON; de un pago no guarda quien pago.
CREATE TABLE events (
  id           TEXT    PRIMARY KEY,
  source_id    INTEGER NOT NULL REFERENCES event_sources (id),
  ledger       INTEGER NOT NULL,
  closed_at    INTEGER NOT NULL,
  tx_hash      TEXT    NOT NULL,
  event_index  INTEGER NOT NULL,
  territory_id TEXT,
  payload      TEXT    NOT NULL,
  UNIQUE (tx_hash, event_index, source_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX events_source ON events (source_id, id);
CREATE INDEX events_territory ON events (territory_id, id);

-- Rangos de ledgers en los que el indice puede no tenerlo todo. No se borran:
-- lo que falto ya no se puede volver a pedir.
CREATE TABLE event_gaps (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id   INTEGER NOT NULL REFERENCES event_sources (id),
  from_ledger INTEGER NOT NULL,
  to_ledger   INTEGER NOT NULL,
  detected_at INTEGER NOT NULL,
  reason      TEXT    NOT NULL CHECK (length(reason) > 0),
  CHECK (from_ledger >= 1 AND from_ledger <= to_ledger),
  UNIQUE (source_id, from_ledger, to_ledger, reason)
) STRICT;
`,
};
