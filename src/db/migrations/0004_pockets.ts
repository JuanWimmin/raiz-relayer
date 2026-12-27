/**
 * Migración 0004: los recibos del pago diferido.
 *
 * Como en las anteriores, el texto de `sql` es parte del contrato: su SHA-256
 * queda guardado en cada base migrada. Desde el primer tag que la incluya no se
 * toca. Va en ASCII, sin tildes.
 */
import type { Migration } from "../migrate.js";

export const migration0004: Migration = {
  version: 4,
  name: "pockets",
  sql: `
-- Recibos firmados: uno por llave de cada bolsillo y por clave del operador.
-- La clave publica de la llave, el activo, el tope y los plazos, que el recibo
-- tambien lleva, estan en la cadena y no cambian. Tiempos en milisegundos Unix.
CREATE TABLE pocket_receipts (
  contract_id     TEXT    NOT NULL,
  pocket_id       TEXT    NOT NULL CHECK (length(pocket_id) = 64),
  signer          TEXT    NOT NULL,
  key_index       INTEGER NOT NULL CHECK (key_index >= 0),
  level           TEXT    NOT NULL CHECK (level IN ('A', 'B')),
  observed_ledger INTEGER NOT NULL CHECK (observed_ledger >= 1),
  signature       TEXT    NOT NULL CHECK (length(signature) = 128),
  issued_at       INTEGER NOT NULL,
  PRIMARY KEY (contract_id, pocket_id, signer, key_index)
) STRICT, WITHOUT ROWID;
`,
};
