/**
 * Lo que hace el proceso con el diario de tareas al arrancar y mientras corre.
 *
 * Al arrancar (`recoverAtStartup`), antes de atender a nadie: las tareas que el
 * proceso anterior dejó abiertas ya no tienen quien las corra. Las que no
 * llegaron a firmar nada se abortan; la que tenga un sobre sin resultado se
 * queda como está hasta que la red diga qué pasó.
 *
 * Con el servicio ya creado (`watchPending`): se pregunta por ese sobre sin
 * esperar a que llegue una petición, y se repite cada `PENDING_RECHECK_MS`. Sin
 * eso, si el RPC no contestaba al arrancar y después no llega nadie, la tarea
 * se quedaría en vuelo sin fecha y `/v1/health` la seguiría contando. Sin sobre
 * pendiente no toca la red ni la cola.
 */
import type { Logger } from "../logger.js";
import type { StellarService } from "../types.js";
import type { Journal, RecoveryReport } from "./store.js";

export const PENDING_RECHECK_MS = 15_000;

export interface PendingWatch {
  stop(): void;
}

/** Cierra en el diario lo que el proceso anterior dejó a medias y lo deja dicho en el log. */
export function recoverAtStartup(journal: Journal, logger: Pick<Logger, "warn">): RecoveryReport {
  const recovery = journal.recover();
  const open = journal.counts();
  if (recovery.aborted > 0 || recovery.completed > 0 || recovery.pending !== undefined || open.needsReview > 0) {
    logger.warn(
      {
        aborted: recovery.aborted,
        completed: recovery.completed,
        pendingTxHash: recovery.pending?.txHash ?? null,
        needsReview: open.needsReview,
      },
      "diario de tareas: el proceso anterior dejó tareas abiertas",
    );
  }
  return recovery;
}

/**
 * Vuelve a preguntar por el sobre pendiente cada `PENDING_RECHECK_MS`, y una
 * primera vez ahora mismo si `settleNow` (lo que pasa al arrancar con un sobre
 * heredado: ocupa el primer turno de la cola, así que cualquier petición espera
 * detrás y no firma nada hasta que se sepa). Nunca lanza: si el RPC no
 * contesta, se anota y se reintenta en la siguiente pasada. El temporizador no
 * mantiene vivo el proceso.
 */
export function watchPending(
  service: Pick<StellarService, "settlePending">,
  logger: Pick<Logger, "warn">,
  opts: { settleNow?: boolean } = {},
): PendingWatch {
  const check = (): void => {
    // `async` para que un fallo síncrono también acabe en el `catch`.
    (async () => service.settlePending?.())().catch((e: unknown) => {
      logger.warn({ err: e }, "no se pudo resolver el sobre pendiente; se reintenta en la próxima pasada");
    });
  };
  if (opts.settleNow === true) check();
  const timer = setInterval(check, PENDING_RECHECK_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
