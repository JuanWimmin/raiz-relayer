import { expect } from "vitest";
import { DbError, type DbErrorCode } from "../../src/db/errors.js";

/** Comprueba que `fn` lanza un `DbError` con ese código y lo devuelve, para mirar su mensaje. */
export function expectDbError(fn: () => unknown, code: DbErrorCode): DbError {
  let thrown: unknown;
  try {
    fn();
  } catch (e) {
    thrown = e;
  }
  expect(thrown, `se esperaba un DbError ${code}`).toBeInstanceOf(DbError);
  expect((thrown as DbError).code).toBe(code);
  return thrown as DbError;
}
