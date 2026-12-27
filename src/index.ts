/**
 * Bootstrap del relayer.
 *
 * Orden: config (falla rápido y sin stack si está mal) → logger → base de datos
 * (se abre y se comprueba el esquema; si no está al día el proceso sale con 1 y
 * dice qué comando correr, salvo con MIGRATE_ON_START=true; después se purga lo
 * vencido, y se repite cada hora; se reflejan en la base las llaves del operador
 * de OPERATOR_KEYS, y si la configuración pide reactivar una llave retirada el
 * proceso sale con 1; y se cierran en el diario las tareas que el proceso
 * anterior dejó abiertas sin ningún sobre en vuelo) → verificación
 * on-chain del firmante (¿la clave configurada puede firmar por la cuenta
 * firmante, el admin en v1 y el operador en v2?; si no, el proceso se niega a
 * arrancar) → servicio Stellar → app HTTP (si quedó un sobre firmado sin
 * resultado, se le pregunta a la red antes de firmar nada más) → listen →
 * índice de eventos (lee del RPC cada pocos segundos; no firma y no pasa por
 * la cola; las fuentes, de v1 o de v2, salen del archivo de despliegue). Apagado ordenado en
 * SIGTERM/SIGINT: deja de
 * aceptar conexiones, drena la cola de transacciones y sale con 0. Las DOS
 * fases (cerrar el servidor HTTP + drenar la cola) comparten un único tope
 * de `DRAIN_MAX_MS` = 100 s, por debajo del `kill_timeout = 120` de Fly. Un
 * error no capturado es fatal: mejor reiniciar que seguir firmando en un
 * estado desconocido.
 */
import { buildApp } from "./app.js";
import { ConfigError, loadConfig, redactConfig } from "./config.js";
import { isDbError } from "./db/errors.js";
import { ensureSchemaReady } from "./db/migrate.js";
import { type Db, openDatabase } from "./db/open.js";
import { EventIndexer, scheduleEventIndex } from "./events/indexer.js";
import { EVENT_INDEX_NO_SOURCES_WARNING, configuredEventSources } from "./events/sources.js";
import { recoverAtStartup, watchPending } from "./journal/startup.js";
import type { RecoveryReport } from "./journal/store.js";
import { createLogger, type Logger } from "./logger.js";
import { runMaintenance, scheduleMaintenance } from "./maintenance.js";
import { OPERATOR_PURPOSE_INVITES, OperatorKeysError } from "./operator/keys.js";
import { type RelayerState, sqliteState } from "./state.js";
import { createClients } from "./stellar/client.js";
import { createStellarService } from "./stellar/service.js";
import { verifySignerAuthority } from "./stellar/signer.js";

const DRAIN_POLL_MS = 500;
/**
 * Tope TOTAL del apagado (cierre HTTP + drenado de la cola). Debe quedar por
 * debajo de `kill_timeout` (120 s en fly.toml) contando el flush del logger
 * (≤ 1 s) para que Fly nunca nos mate a mitad de un job firmado.
 */
const DRAIN_MAX_MS = 100_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    /* unref: si todo termina antes, el timer no mantiene vivo el proceso. */
    setTimeout(resolve, ms).unref();
  });
}

/** Vacía el buffer de pino antes de salir (con transport pretty es asíncrono). */
function exitAfterFlush(logger: Logger, code: number): void {
  const timer = setTimeout(() => process.exit(code), 1_000);
  try {
    logger.flush(() => {
      clearTimeout(timer);
      process.exit(code);
    });
  } catch {
    clearTimeout(timer);
    process.exit(code);
  }
}

async function main(): Promise<void> {
  let loaded: ReturnType<typeof loadConfig>;
  try {
    loaded = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`[raiz-relayer] ${e.message}`);
      process.exit(1);
    }
    throw e;
  }
  const { config, signerKeypair, receiptKeypair, warnings } = loaded;

  const pretty = Boolean(process.stdout.isTTY) && process.env.NODE_ENV !== "production";
  const logger = createLogger(config.logLevel, pretty);
  /* Avisos de loadConfig (variables que ya no se usan, o la clave con su
   * nombre de la 0.4.0). Un `warn` por aviso, una vez, al arrancar. */
  for (const warning of warnings) logger.warn(warning);
  if (config.pocket !== undefined && receiptKeypair === undefined) logger.warn("pago diferido sin RECEIPT_SIGNING_SECRET: este relayer no firma recibos");

  process.on("unhandledRejection", (reason) => {
    logger.fatal({ err: reason }, "unhandledRejection: el proceso se reinicia");
    exitAfterFlush(logger, 1);
  });
  process.on("uncaughtException", (err) => {
    logger.fatal({ err }, "uncaughtException: el proceso se reinicia");
    exitAfterFlush(logger, 1);
  });

  /* La base se abre y se comprueba ANTES de tocar la red: es local, rápido y,
   * si el esquema no está al día, no tiene sentido seguir. El servidor no migra
   * por su cuenta: un cambio de esquema es un paso deliberado de quien opera
   * (`raiz-relayer migrate`), salvo que MIGRATE_ON_START=true lo pida aquí. */
  let db: Db;
  let state: RelayerState;
  let recovery: RecoveryReport;
  try {
    db = openDatabase(config.databasePath);
    try {
      const { status, migrated } = ensureSchemaReady(db, { migrateOnStart: config.migrateOnStart });
      if (migrated !== null) {
        logger.warn(
          { from: migrated.from, to: migrated.to, snapshot: migrated.snapshot?.path ?? null },
          "MIGRATE_ON_START: esquema de la base migrado al arrancar",
        );
      }
      /* Primera pasada de mantenimiento antes de atender a nadie: borra las
       * ventanas y las sales que vencieron mientras el relayer estuvo apagado
       * y deja lista la sal de hoy. */
      state = sqliteState(db);
      const purged = runMaintenance(state, Date.now());
      logger.info({ databasePath: db.path, schemaVersion: status.current, ...purged }, "base de datos lista");

      /* Las llaves del operador: lo que diga OPERATOR_KEYS se refleja en la
       * base. Una llave que ya no aparece queda retirada, y sus códigos dejan
       * de canjearse desde ahora. Si la configuración contradice lo que consta
       * (reactivar una llave retirada, cambiarle la clave a un id) no se
       * arranca: es un error de quien configura, no algo que adivinar. */
      const keySync = state.operatorKeys.sync(config.operatorKeys);
      const invitesEnabled = state.operatorKeys.hasActive(OPERATOR_PURPOSE_INVITES);
      if (keySync.added.length > 0 || keySync.retired.length > 0) {
        logger.warn({ added: keySync.added, retired: keySync.retired }, "llaves del operador: cambios respecto al arranque anterior");
      }
      if (invitesEnabled) logger.info("invitaciones activas: hay una llave de operador para emitirlas");
      else logger.warn("sin llave de operador activa: no se pueden emitir ni canjear invitaciones, y no se emiten credenciales");

      /* Las tareas que el proceso anterior dejó abiertas ya no tienen quien las
       * corra. Las que no llegaron a firmar nada se abortan aquí, antes de
       * atender a nadie; la que tenga un sobre sin resultado se queda como
       * está hasta que la red diga qué pasó (más abajo). */
      recovery = recoverAtStartup(state.journal, logger);
    } catch (e) {
      db.close();
      throw e;
    }
  } catch (e) {
    if (isDbError(e)) {
      logger.fatal({ code: e.code, databasePath: config.databasePath }, e.message);
      exitAfterFlush(logger, 1);
      return;
    }
    if (e instanceof OperatorKeysError) {
      logger.fatal(`${e.message} El relayer no arranca hasta que OPERATOR_KEYS sea coherente con lo que ya consta.`);
      exitAfterFlush(logger, 1);
      return;
    }
    throw e;
  }

  const clients = createClients(config);

  /* ¿La clave configurada PUEDE firmar por la cuenta firmante (el admin en
   * v1, el operador en v2)? Sustituye a la antigua igualdad "el secret deriva
   * a deployments.admin" (tras rotar la clave firma un firmante de la cuenta,
   * no la maestra) con el mismo espíritu: nunca correr con una clave que no
   * puede firmar por esa cuenta. Solo una respuesta DEFINITIVA de Horizon
   * impide arrancar. Si Horizon no contesta se arranca igual —un parpadeo suyo
   * no debe dejar a Fly en crash-loop— y el estado queda "no verificado"
   * (`signerAuthorized: null`) hasta que una lectura de /v1/health lo pueda
   * comprobar. */
  const keys = { signerAccount: config.signerAccount, signer: config.signerPublicKey };
  const authority = await verifySignerAuthority(clients.horizon, config, { logger });
  if (authority.status === "unauthorized") {
    logger.fatal(
      { ...keys, reason: authority.reason },
      `${authority.message} El relayer no arranca con una clave que no puede firmar por la cuenta firmante.`,
    );
    exitAfterFlush(logger, 1);
    return;
  }
  if (authority.status === "authorized") {
    logger.info(
      { ...keys, weight: authority.weight, required: authority.required },
      "firmante verificado: puede firmar por la cuenta firmante",
    );
  } else {
    logger.warn(keys, `${authority.message} Se arranca igualmente; /v1/health lo volverá a comprobar.`);
  }

  const service = createStellarService({
    config,
    signerKeypair,
    logger,
    clients,
    signerAuthorized: authority.status === "authorized" ? true : null,
    journal: state.journal,
  });
  const app = await buildApp({ config, service, logger, state, receiptKeypair });

  /* Purga de lo vencido cada hora, haya tráfico o no (ver src/maintenance.ts). */
  const maintenance = scheduleMaintenance(state, logger);

  /* Si quedó un sobre sin resultado, se le pregunta ya a la red. Ocupa el
   * primer turno de la cola, así que cualquier petición que llegue espera
   * detrás y no firma nada hasta que se sepa. No se espera aquí: si el RPC no
   * contesta, el relayer arranca igual y se vuelve a preguntar cada pocos
   * segundos y a la cabeza de cada tarea. */
  const pendingWatch = watchPending(service, logger, { settleNow: recovery.pending !== undefined });

  await app.listen({ port: config.port, host: config.host });
  logger.info({ config: redactConfig(config) }, `raiz-relayer ${config.version} escuchando en ${config.host}:${config.port}`);

  /* Índice de eventos. Arranca cuando el relayer ya atiende: si el RPC tarda o
   * no contesta, eso no retrasa nada. Solo lee, así que no pasa por la cola.
   * Las fuentes salen del archivo de despliegue (src/events/sources.ts): las de
   * v1 con el esquema 1, las de v2 con el 2. Si no hubiera ninguna, no se
   * programa nada, se dice una vez y `GET /v1/events` responde como un índice
   * vacío. */
  const eventSources = configuredEventSources(config);
  const eventIndex =
    config.eventIndex.enabled && eventSources.length > 0
      ? scheduleEventIndex(
          new EventIndexer({
            rpc: clients.rpc,
            store: state.events,
            sources: eventSources,
            startLedger: config.eventIndex.startLedger,
            logger,
          }),
          config.eventIndex.pollMs,
        )
      : undefined;
  if (!config.eventIndex.enabled) {
    logger.warn("índice de eventos apagado (EVENT_INDEX_ENABLED=false): GET /v1/events responde con lo que ya hubiera");
  } else if (eventIndex === undefined) {
    logger.warn({ deploymentsSchema: config.deploymentsSchema }, EVENT_INDEX_NO_SOURCES_WARNING);
  }

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "apagado ordenado: dejando de aceptar conexiones");
    maintenance.stop();
    pendingWatch.stop();
    eventIndex?.stop();

    /* El deadline se fija ANTES de app.close(): Fastify 5 espera a que
     * terminen las respuestas en vuelo, y esas respuestas esperan a la cola
     * (un job puede tardar hasta JOB_TIMEOUT_MS). Si el tope solo cubriera el
     * bucle de drenado, app.close() podría gastar él solo los 120 s de
     * kill_timeout y Fly nos mataría con un job a medias. */
    const deadline = Date.now() + DRAIN_MAX_MS;
    let httpClosed = false;
    try {
      await Promise.race([
        app.close().then(() => {
          httpClosed = true;
        }),
        sleep(DRAIN_MAX_MS),
      ]);
    } catch (e) {
      logger.error({ err: e }, "error cerrando el servidor HTTP");
    }

    /* Segunda fase con el MISMO deadline: solo lo que app.close() no gastó. */
    while (service.queuePending() > 0 && Date.now() < deadline) {
      logger.info({ pending: service.queuePending() }, "drenando la cola de transacciones");
      await sleep(DRAIN_POLL_MS);
    }
    const left = service.queuePending();
    if (left > 0) logger.warn({ pending: left }, "se agotó el tiempo de drenado; quedan jobs en cola");

    /* Si venció el tope con conexiones aún abiertas (respuestas colgadas de
     * jobs que no terminaron), se cortan a la fuerza: mejor un socket roto
     * en el cliente (reintenta con su idempotency-key) que un SIGKILL. */
    if (!httpClosed) {
      logger.warn("el servidor HTTP no cerró a tiempo; cortando las conexiones abiertas");
      app.server.closeAllConnections();
    }
    db.close();
    logger.info("apagado completo");
    exitAfterFlush(logger, 0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e: unknown) => {
  console.error("[raiz-relayer] error fatal en el arranque:", e);
  process.exit(1);
});
