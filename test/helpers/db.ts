import { join } from "node:path";
import { migrate } from "../../src/db/migrate.js";
import { type Db, openDatabase } from "../../src/db/open.js";
import { closing, tmpDir } from "./tmp.js";

/** Una base nueva y migrada en una carpeta temporal del test. Se cierra sola al terminar. */
export function freshDatabase(dir: string = tmpDir()): Db {
  const db = closing(openDatabase(join(dir, "relayer.db")));
  migrate(db);
  return db;
}

/** Reloj manual: `now` es la función inyectable; `set` y `advance` lo mueven. */
export function fakeClock(start: number) {
  let t = start;
  return {
    now: () => t,
    set: (value: number) => {
      t = value;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}
