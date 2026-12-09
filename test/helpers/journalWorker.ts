/**
 * Proceso auxiliar de los tests: un relayer de verdad cuya red es el proceso padre.
 *
 * Arranca con los mismos pasos que src/index.ts (abre la base, comprueba el
 * esquema, mantenimiento, llaves del operador, recuperación del diario, servicio
 * REAL, app REAL y el vigilante del sobre pendiente), pero sus clientes de RPC y
 * Horizon hablan con el padre por IPC (helpers/ipcNetwork.ts) y no escucha en
 * ningún puerto: el padre le manda cada petición HTTP por el mismo canal y
 * recibe la respuesta.
 *
 *   node --import tsx test/helpers/journalWorker.ts <base>
 *
 * La configuración llega por el entorno, como al relayer. No termina nunca por
 * su cuenta: el padre lo mata con SIGKILL en el punto que quiere probar. Por eso
 * solo importa módulos sin efectos secundarios: lo que creara al cargarse (un
 * archivo temporal, por ejemplo) no tendría quien lo borrara.
 *
 * Mensajes (además de los de la red):
 *   hijo → padre   { type: "ready", recovery }             ya atiende
 *   padre → hijo   { type: "http", id, url, headers, payload }
 *   hijo → padre   { type: "http-reply", id, statusCode, body }
 */
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { ensureSchemaReady } from "../../src/db/migrate.js";
import { openDatabase } from "../../src/db/open.js";
import { recoverAtStartup, watchPending } from "../../src/journal/startup.js";
import { createLogger } from "../../src/logger.js";
import { runMaintenance } from "../../src/maintenance.js";
import { sqliteState } from "../../src/state.js";
import type { Clients } from "../../src/stellar/client.js";
import { createStellarService } from "../../src/stellar/service.js";
import { ipcClients } from "./ipcNetwork.js";

export interface WorkerReady {
  type: "ready";
  recovery: { aborted: number; completed: number; pendingTxHash: string | null };
}
export interface HttpCommand {
  type: "http";
  id: number;
  url: string;
  headers: Record<string, string>;
  payload: unknown;
}
export interface HttpReply {
  type: "http-reply";
  id: number;
  statusCode: number;
  body: unknown;
}

const [path] = process.argv.slice(2);
if (path === undefined) throw new Error("falta la ruta de la base");
if (process.send === undefined) throw new Error("este proceso se lanza con `fork`");
const send: (message: WorkerReady | HttpReply) => void = process.send.bind(process);

const { config, signerKeypair } = loadConfig(process.env);
const logger = createLogger("silent");
const db = openDatabase(path);
ensureSchemaReady(db, { migrateOnStart: true });
const state = sqliteState(db);
runMaintenance(state, Date.now());
state.operatorKeys.sync(config.operatorKeys);
const recovery = recoverAtStartup(state.journal, logger);

const clients = ipcClients() as unknown as Clients;
const service = createStellarService({ config, signerKeypair, logger, clients, journal: state.journal });
const app = await buildApp({ config, service, logger, state });
watchPending(service, logger, { settleNow: recovery.pending !== undefined });

// Si el padre desaparece, este proceso no se queda huérfano.
process.on("disconnect", () => process.exit(0));

process.on("message", (message: unknown) => {
  if (typeof message !== "object" || message === null || (message as { type?: unknown }).type !== "http") return;
  const command = message as HttpCommand;
  void app.inject({ method: "POST", url: command.url, headers: command.headers, payload: command.payload as object }).then((res) => {
    send({ type: "http-reply", id: command.id, statusCode: res.statusCode, body: res.json() });
  });
});

send({
  type: "ready",
  recovery: { aborted: recovery.aborted, completed: recovery.completed, pendingTxHash: recovery.pending?.txHash ?? null },
});
