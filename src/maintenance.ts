/**
 * Mantenimiento periódico del estado: borra lo que ya venció.
 *
 * Corre al arrancar y después cada hora (`MAINTENANCE_INTERVAL_MS`), haya
 * tráfico o no. Si dependiera de las peticiones, un relayer sin visitas
 * guardaría la sal de un día mucho más de lo que promete. Con el relayer
 * apagado no se purga nada: lo primero que hace al arrancar es ponerse al día.
 *
 *  - Ventanas de cupo vencidas: ya no cuentan para nada, se borran.
 *  - Sales diarias: se conservan la de hoy y la de ayer (`SALT_RETENTION_DAYS`).
 *    Borrada la sal de un día, sus seudónimos ya no se pueden ligar a una IP.
 *  - Se deja creada la sal de hoy y la de mañana, para que la primera petición
 *    después de medianoche solo tenga que leerla.
 *  - Tareas del diario: las terminadas cuyo plazo de idempotencia ya venció
 *    (`IDEMPOTENCY_TTL_MS`) se borran con sus sobres. Las que siguen abiertas o
 *    en revisión no se borran nunca solas.
 *  - Nonces de las peticiones del operador: pasados diez minutos su petición ya
 *    no puede repetirse (la rechaza su fecha) y el nonce sobra.
 *
 * Lo que NO se purga: las invitaciones y la auditoría, que son el registro de
 * a quién se le emitió una credencial y con qué código; y el índice de eventos,
 * porque lo que se borrara de ahí ya no se podría volver a pedir al RPC.
 *
 * Borrar una fila no basta para que el dato deje de estar en disco. La base
 * corre con `secure_delete=ON` (SQLite sobrescribe con ceros lo que borra), y
 * aquí se vacía el WAL, donde todavía estaría la página de antes. Lo que no se
 * controla desde aquí: los bloques que el sistema de archivos ya liberó y las
 * instantáneas (`backup`), que conservan lo que había cuando se sacaron.
 */
import { isBusyError } from "./db/errors.js";
import type { Logger } from "./logger.js";
import { OPERATOR_NONCE_RETENTION_MS } from "./operator/auth.js";
import { SALT_RETENTION_DAYS, utcDay } from "./pseudonym.js";
import type { RelayerState } from "./state.js";

export const MAINTENANCE_INTERVAL_MS = 60 * 60_000;

export interface MaintenanceResult {
  /** Ventanas de cupo vencidas que se borraron. */
  windowsPurged: number;
  /** Sales de más de dos días que se borraron. */
  saltsPurged: number;
  /** Tareas terminadas y vencidas que se borraron del diario. */
  jobsPurged: number;
  /** Nonces de peticiones del operador que ya no pueden repetirse. */
  noncesPurged: number;
  /** `true`: el WAL quedó vacío. `false`: otra conexión lo impidió, se reintenta en la próxima pasada. `null`: no hay base. */
  walTruncated: boolean | null;
}

export function runMaintenance(state: RelayerState, now: number): MaintenanceResult {
  const today = utcDay(now);
  state.salts.saltFor(today);
  state.salts.saltFor(today + 1);
  const windowsPurged = state.quotas.purgeExpired(now);
  const saltsPurged = state.salts.purgeBefore(today - SALT_RETENTION_DAYS + 1);
  const jobsPurged = state.journal.purgeExpired(now);
  const noncesPurged = state.operatorKeys.purgeNonces(now - OPERATOR_NONCE_RETENTION_MS);

  let walTruncated: boolean | null = null;
  if (state.db !== null) {
    try {
      state.db.checkpoint();
      walTruncated = true;
    } catch (e) {
      // Un respaldo en curso, por ejemplo, lee del WAL y no deja vaciarlo.
      if (!isBusyError(e)) throw e;
      walTruncated = false;
    }
  }
  return { windowsPurged, saltsPurged, jobsPurged, noncesPurged, walTruncated };
}

export interface MaintenanceLoop {
  stop(): void;
}

/**
 * Repite `runMaintenance` cada hora. El temporizador no mantiene vivo el proceso.
 *
 * Si la base está ocupada (otra conexión escribiendo más tiempo del que se
 * espera) la pasada se salta con un aviso y se reintenta en la siguiente: no es
 * motivo para caer. Cualquier otro fallo sí se deja subir: es un fallo de la
 * base y, como todo error no capturado del relayer, reinicia el proceso.
 */
export function scheduleMaintenance(state: RelayerState, logger: Pick<Logger, "info" | "warn">): MaintenanceLoop {
  const timer = setInterval(() => {
    let result: MaintenanceResult;
    try {
      result = runMaintenance(state, Date.now());
    } catch (e) {
      if (!isBusyError(e)) throw e;
      logger.warn("mantenimiento: la base está ocupada; la purga se reintenta en la próxima pasada");
      return;
    }
    const purged = result.windowsPurged + result.saltsPurged + result.jobsPurged + result.noncesPurged;
    if (purged > 0 || result.walTruncated === false) {
      logger.info(result, "mantenimiento: purga de cupos, sales, tareas y nonces vencidos");
    }
  }, MAINTENANCE_INTERVAL_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
