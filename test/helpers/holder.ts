/**
 * Proceso auxiliar de los tests: hace de "relayer encendido".
 *
 * Abre la base con el adaptador real, opcionalmente migra y escribe filas ya
 * confirmadas (y, con `checkpoint`, las pasa del -wal al archivo principal),
 * avisa al padre y se queda ocioso con la conexión abierta. El padre lo cierra
 * con el mensaje "close" o lo mata con SIGKILL.
 *
 *   node --import tsx test/helpers/holder.ts <base> [filas] [checkpoint]
 */
import { migrate } from "../../src/db/migrate.js";
import { openDatabase } from "../../src/db/open.js";
import { transaction } from "../../src/db/tx.js";

const [path, rowsArg, checkpointArg] = process.argv.slice(2);
if (path === undefined) throw new Error("falta la ruta de la base");
const rows = Number(rowsArg ?? "0");

const db = openDatabase(path);
if (rows > 0) {
  migrate(db, { now: () => 1 });
  const insert = db.prepare("INSERT INTO quota_windows (bucket, key, window_start, window_end, count) VALUES (?, ?, 0, 1, ?)");
  // Una transacción por fila: cada una pasa por su propio COMMIT antes de avisar.
  for (let i = 0; i < rows; i++) transaction(db, () => insert.run(["holder", `k${i}`, i]));
}
if (checkpointArg === "checkpoint") db.checkpoint();

process.on("message", (message) => {
  if (message === "close") {
    db.close();
    process.exit(0);
  }
});
process.send?.("ready");
setInterval(() => undefined, 1_000);
