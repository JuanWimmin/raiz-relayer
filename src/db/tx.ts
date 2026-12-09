/**
 * Ayudante de transacción. `node:sqlite` no trae uno.
 *
 * `BEGIN IMMEDIATE` toma el bloqueo de escritura al empezar, no en la primera
 * escritura: así "revisar y consumir" es atómico (nadie escribe entre la lectura
 * y la escritura) y dos procesos no se quedan esperándose el uno al otro.
 *
 * La función es SÍNCRONA. Si devolviera una promesa, el COMMIT correría antes de
 * que el trabajo terminara; por eso una función asíncrona se rechaza y se
 * deshace. Tampoco se anidan: quien ya está dentro de una transacción recibe la
 * base y trabaja en ella, sin abrir otra.
 */
import { DbError } from "./errors.js";
import type { Db } from "./open.js";

function isThenable(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/** Corre `fn` dentro de una transacción: COMMIT si termina, ROLLBACK si lanza. */
export function transaction<T>(db: Db, fn: () => T): T {
  if (db.inTransaction) {
    throw new DbError("TX_MISUSE", "Ya hay una transacción abierta en esta conexión: no se anidan.");
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    if (isThenable(result)) {
      throw new DbError(
        "TX_MISUSE",
        "La función de una transacción no puede ser asíncrona: el COMMIT correría antes de que terminara.",
      );
    }
    db.exec("COMMIT");
    return result;
  } catch (e) {
    // Si lo que falló fue el propio COMMIT, la transacción puede seguir abierta.
    if (db.inTransaction) db.exec("ROLLBACK");
    throw e;
  }
}
