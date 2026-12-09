import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sqlitePrimaryCode } from "../../src/db/errors.js";
import { type Db, openDatabase } from "../../src/db/open.js";
import { transaction } from "../../src/db/tx.js";
import { expectDbError } from "../helpers/expect.js";
import { closing, tmpDir } from "../helpers/tmp.js";

function setup(): { db: Db; file: string } {
  const file = join(tmpDir(), "relayer.db");
  const db = closing(openDatabase(file));
  db.exec("CREATE TABLE parent (id INTEGER PRIMARY KEY) STRICT");
  db.exec("CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent (id)) STRICT");
  return { db, file };
}

const count = (db: Db, table: "parent" | "child"): number =>
  db.prepare<{ n: number }>(table === "parent" ? "SELECT count(*) AS n FROM parent" : "SELECT count(*) AS n FROM child").get()!.n;

describe("transaction", () => {
  it("confirma lo que hizo la función y devuelve su valor", () => {
    const { db } = setup();
    const result = transaction(db, () => {
      expect(db.inTransaction).toBe(true);
      db.prepare("INSERT INTO parent (id) VALUES (?)").run([1]);
      db.prepare("INSERT INTO child (id, parent_id) VALUES (?, ?)").run([10, 1]);
      return "listo";
    });
    expect(result).toBe("listo");
    expect(db.inTransaction).toBe(false);
    expect(count(db, "parent")).toBe(1);
    expect(count(db, "child")).toBe(1);
  });

  it("si la función lanza, no queda nada escrito y el error llega tal cual", () => {
    const { db } = setup();
    const boom = new Error("a mitad de camino");
    expect(() =>
      transaction(db, () => {
        db.prepare("INSERT INTO parent (id) VALUES (?)").run([1]);
        throw boom;
      }),
    ).toThrow(boom);
    expect(db.inTransaction).toBe(false);
    expect(count(db, "parent")).toBe(0);
    // La conexión sigue sirviendo.
    transaction(db, () => db.prepare("INSERT INTO parent (id) VALUES (?)").run([2]));
    expect(count(db, "parent")).toBe(1);
  });

  it("no se anidan: la de dentro se rechaza y la de fuera se deshace", () => {
    const { db } = setup();
    const e = expectDbError(
      () =>
        transaction(db, () => {
          db.prepare("INSERT INTO parent (id) VALUES (?)").run([1]);
          transaction(db, () => undefined);
        }),
      "TX_MISUSE",
    );
    expect(e.message).toContain("no se anidan");
    expect(db.inTransaction).toBe(false);
    expect(count(db, "parent")).toBe(0);
  });

  it("rechaza una función asíncrona y deshace lo que alcanzó a escribir", async () => {
    const { db } = setup();
    let pending: Promise<void> | undefined;
    const e = expectDbError(
      () =>
        transaction(db, () => {
          db.prepare("INSERT INTO parent (id) VALUES (?)").run([1]);
          pending = Promise.resolve();
          return pending;
        }),
      "TX_MISUSE",
    );
    expect(e.message).toContain("asíncrona");
    await pending;
    expect(db.inTransaction).toBe(false);
    expect(count(db, "parent")).toBe(0);
  });

  it("toma el bloqueo de escritura al empezar: otra conexión lee lo confirmado pero no escribe", () => {
    const { db, file } = setup();
    db.prepare("INSERT INTO parent (id) VALUES (?)").run([1]);
    const other = closing(openDatabase(file, { busyTimeoutMs: 0 }));

    transaction(db, () => {
      // Todavía no se ha escrito nada en esta transacción y el bloqueo ya es suyo.
      let thrown: unknown;
      try {
        other.exec("BEGIN IMMEDIATE");
      } catch (err) {
        thrown = err;
      }
      expect(sqlitePrimaryCode(thrown)).toBe(5); // SQLITE_BUSY
      db.prepare("INSERT INTO parent (id) VALUES (?)").run([2]);
      // WAL: el lector ve la última versión confirmada, no la que está a medias.
      expect(count(other, "parent")).toBe(1);
    });
    expect(count(other, "parent")).toBe(2);
    transaction(other, () => other.prepare("INSERT INTO parent (id) VALUES (?)").run([3]));
    expect(count(db, "parent")).toBe(3);
  });

  it("si falla el propio COMMIT, deshace y no deja la transacción abierta", () => {
    const { db } = setup();
    let thrown: unknown;
    try {
      transaction(db, () => {
        // Con la comprobación diferida, la clave foránea rota se detecta en el COMMIT.
        db.exec("PRAGMA defer_foreign_keys=ON");
        db.prepare("INSERT INTO child (id, parent_id) VALUES (?, ?)").run([10, 999]);
      });
    } catch (err) {
      thrown = err;
    }
    expect(String((thrown as Error).message)).toMatch(/FOREIGN KEY constraint failed/);
    expect(db.inTransaction).toBe(false);
    expect(count(db, "child")).toBe(0);
  });

  it("si la función ya cerró la transacción por su cuenta, no intenta deshacerla otra vez", () => {
    const { db } = setup();
    const boom = new Error("después de deshacer a mano");
    expect(() =>
      transaction(db, () => {
        db.prepare("INSERT INTO parent (id) VALUES (?)").run([1]);
        db.exec("ROLLBACK");
        throw boom;
      }),
    ).toThrow(boom);
    expect(db.inTransaction).toBe(false);
    expect(count(db, "parent")).toBe(0);
  });
});
