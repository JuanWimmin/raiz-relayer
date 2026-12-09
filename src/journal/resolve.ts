/**
 * Recuperación: qué pasó con el sobre que quedó sin resultado.
 *
 * Un sobre queda así cuando el proceso murió después de firmarlo, o cuando al
 * relayer se le acabó el tiempo con la transacción en vuelo. Mientras no se
 * sepa qué pasó con él no se firma ningún otro, así que esto corre al arrancar
 * y a la cabeza de cada tarea de la cola, antes de pedir la secuencia.
 *
 * Reglas, en orden. "No se aplicó" solo se declara con prueba:
 *
 *  1. `getTransaction` dice SUCCESS o FAILED: es definitivo.
 *  2. Dice NOT_FOUND y el último ledger cerró antes del `maxTime` del sobre:
 *     todavía puede aplicarse. Se reenvía EL MISMO sobre (la red lo aplica como
 *     mucho una vez) y se sigue preguntando. No se reenvía si quien depende de
 *     la tarea lo veta (`Journal.guardResend`): es el sobre de un canje cuya
 *     invitación ya no se puede canjear, porque la revocaron o se retiró su
 *     llave. Entonces solo se pregunta, hasta que la regla 3 pruebe que caducó.
 *     Que no se reenvíe no dice que no se aplique: pudo salir a la red antes.
 *  3. Dice NOT_FOUND, el último ledger cerró después de `maxTime` y la historia
 *     de ese RPC empieza antes de que el sobre existiera: caducó sin aplicarse.
 *  4. Dice NOT_FOUND pero su historia no llega tan atrás (el relayer estuvo
 *     caído más que la ventana de retención, o el RPC acaba de arrancar): se lee
 *     la secuencia de la cuenta en el RPC. Si es menor que la del sobre, esa
 *     secuencia nunca se consumió, y con `maxTime` vencido ya no se consumirá
 *     con él. La lectura solo vale si es de un ledger igual o posterior al que
 *     probó el vencimiento: una réplica atrasada mostraría la secuencia de
 *     antes aunque el sobre se hubiera aplicado. Si la secuencia sí se
 *     consumió, se pregunta a Horizon por el hash.
 *  5. Si Horizon tampoco lo conoce, no hay forma de saberlo: el intento queda
 *     `unknown` y la tarea en `needs_review`. No se reintenta sola; la cierra
 *     una persona con `raiz-relayer jobs settle`.
 *
 * La hora del último ledger sale de la propia respuesta de `getTransaction` y,
 * si falta, de `getHealth`: las dos son JSON plano. Nunca de `getLatestLedger`.
 * Cuando sale de `getHealth` se vuelve a preguntar por el hash DESPUÉS: un
 * NOT_FOUND anterior a esa hora no prueba nada, porque el sobre pudo aplicarse
 * entre las dos llamadas. Y ese segundo NOT_FOUND solo vale si viene de un nodo
 * que ya vio el ledger de `getHealth` (su `latestLedger` es igual o mayor):
 * detrás de un balanceador, una réplica atrasada todavía no sabe si el sobre
 * se aplicó.
 *
 * Nada de esto firma. Reenviar el mismo sobre y escribir en el diario lo que la
 * red ya decidió es seguro aunque corra dos veces.
 */
import { type Transaction, TransactionBuilder, rpc as sdkRpc } from "@stellar/stellar-sdk";
import type { Config } from "../config.js";
import { txResultCodeName } from "../errors.js";
import type { Logger } from "../logger.js";
import type { RpcLike } from "../stellar/submit.js";
import { type Attempt, type Journal, type Resolution, signingBlocked } from "./store.js";

/** Lo que el resolvedor necesita del RPC: preguntar por un hash y reenviar un sobre. */
export interface ResolverRpc extends Pick<RpcLike, "getTransaction" | "sendTransaction"> {
  getHealth(): Promise<{ status: string; latestLedger?: number; latestLedgerCloseTime?: string | number }>;
}

/** Lecturas para cuando la historia del RPC no alcanza. Los dos métodos lanzan si no se pudo preguntar. */
export interface ChainHistory {
  /**
   * Secuencia actual de la cuenta según el RPC y el ledger en que se leyó.
   * `sequence: undefined` si la cuenta no existe.
   */
  accountSequence(account: string): Promise<{ sequence: string | undefined; ledger: number }>;
  /** La transacción con ese hash según Horizon; `undefined` si no la conoce. */
  transaction(hash: string): Promise<{ successful: boolean; ledger: number } | undefined>;
}

export interface ResolverDeps {
  journal: Journal;
  rpc: ResolverRpc;
  history: ChainHistory;
  config: Pick<Config, "networkPassphrase" | "adminPublicKey" | "jobDeadlineMs" | "rpcRequestTimeoutMs" | "submitAttempts" | "submitBackoffMs">;
  logger: Logger;
  /** Reloj inyectable (ms). */
  now?: (() => number) | undefined;
  /** Sleep inyectable: en tests avanza el reloj falso sin dormir. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

export interface Resolver {
  /**
   * Cabeza de cada tarea, justo antes de firmar. Sin sobre pendiente no toca la
   * red. Si lo hay, hace UNA consulta; si con ella no basta para asentarlo,
   * lanza y la tarea no firma nada.
   */
  clearBeforeSigning(): Promise<void>;
  /**
   * Insiste hasta asentar el sobre pendiente o agotar el presupuesto de tiempo
   * de una tarea. `pending: true` si no se pudo: se reintenta más tarde.
   */
  settle(): Promise<{ pending: boolean }>;
}

/** Intervalo entre consultas mientras el sobre todavía puede aplicarse (un ledger ≈ 5 s). */
const POLL_INTERVAL_MS = 3_000;

/**
 * Margen de la regla 3. Se compara la historia del RPC (reloj de la red) con el
 * momento en que se firmó el sobre (reloj de esta máquina), y si esta máquina
 * iba adelantada el sobre nació antes de lo que dice el diario. Una hora cubre
 * cualquier desfase razonable y no cuesta nada: la retención del RPC se mide en
 * días, y cuando el margen no alcanza decide la regla 4, que no depende de
 * ningún reloj local.
 */
export const RETENTION_MARGIN_SECONDS = 3_600;

const GetTxStatus = sdkRpc.Api.GetTransactionStatus;

/** Un ledger que la red ya cerró: su hora y, si se sabe, su número. */
interface Closed {
  closeTime: number;
  ledger: number | undefined;
}

type Seen =
  | { kind: "final"; resolution: Resolution }
  | {
      kind: "not_found";
      /** El último ledger del nodo que contestó, con su hora. `undefined` si la respuesta no trae la hora. */
      latest: Closed | undefined;
      /** El número de ese ledger, aunque falte la hora. */
      latestLedger: number | undefined;
      oldestClose: number | undefined;
    }
  | { kind: "unreachable" };

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Texto de un rechazo para el LOG. El SDK rechaza los errores JSON-RPC con el
 * objeto plano `{ code, message }` de la respuesta, no con un Error: `String(e)`
 * lo dejaría en "[object Object]".
 */
function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null) {
    const { message } = e as { message?: unknown };
    if (typeof message === "string") return message;
  }
  return String(e);
}

/** Segundos Unix de un campo que el RPC manda como texto o número; `undefined` si no vale. */
function seconds(value: unknown): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function ledgerNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function closed(closeTime: unknown, ledger: unknown): Closed | undefined {
  const t = seconds(closeTime);
  return t === undefined ? undefined : { closeTime: t, ledger: ledgerNumber(ledger) };
}

/** ¿La historia del RPC empieza antes de que el sobre existiera? Sin ese dato, no. */
export function historyCovers(oldestClose: number | undefined, attempt: Pick<Attempt, "createdAt">): boolean {
  if (oldestClose === undefined) return false;
  return oldestClose + RETENTION_MARGIN_SECONDS <= Math.floor(attempt.createdAt / 1000);
}

export function createResolver(deps: ResolverDeps): Resolver {
  const { journal, rpc, history, config, logger } = deps;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;

  /** Regla 1, y los datos para las demás: una consulta a `getTransaction`. */
  async function look(a: Attempt): Promise<Seen> {
    let got: sdkRpc.Api.GetTransactionResponse;
    try {
      got = await rpc.getTransaction(a.txHash);
    } catch (e) {
      logger.warn({ txHash: a.txHash, err: errorMessage(e) }, "recuperación: no se pudo consultar el sobre pendiente");
      return { kind: "unreachable" };
    }
    switch (got.status) {
      case GetTxStatus.SUCCESS: {
        const ledger = ledgerNumber(got.ledger);
        if (ledger === undefined) {
          // Se aplicó, pero sin el ledger no se puede devolver el resultado: no se anota todavía.
          logger.warn({ txHash: a.txHash }, "recuperación: la red dice que el sobre se aplicó pero no dice en qué ledger");
          return { kind: "unreachable" };
        }
        return { kind: "final", resolution: { state: "success", ledger } };
      }
      case GetTxStatus.FAILED:
        return {
          kind: "final",
          resolution: { state: "failed", ledger: ledgerNumber(got.ledger), txResult: txResultCodeName(got.resultXdr) },
        };
      case GetTxStatus.NOT_FOUND:
        return {
          kind: "not_found",
          latest: closed(got.latestLedgerCloseTime, got.latestLedger),
          latestLedger: ledgerNumber(got.latestLedger),
          // Solo de esta respuesta: es la historia del mismo nodo que dijo NOT_FOUND.
          oldestClose: seconds(got.oldestLedgerCloseTime),
        };
    }
    // Estado fuera del enum (RPC más nuevo que el SDK): no prueba nada.
    logger.warn({ txHash: a.txHash, status: (got as { status: string }).status }, "recuperación: estado desconocido");
    return { kind: "unreachable" };
  }

  function record(a: Attempt, resolution: Resolution, proof: string): void {
    const job = journal.resolve(a.txHash, resolution);
    const fields = { jobId: a.jobId, txHash: a.txHash, attempt: resolution.state, job: job?.state, proof };
    if (resolution.state === "unknown") {
      logger.error(
        fields,
        "recuperación: no se pudo determinar si la transacción se aplicó. La tarea queda en revisión: compruébala en un explorador y ciérrala con `raiz-relayer jobs settle`",
      );
    } else {
      logger.info(fields, "recuperación: sobre pendiente asentado");
    }
  }

  /** El sobre guardado, si se puede leer y es de esta red (su hash coincide). */
  function parse(a: Attempt): Transaction | undefined {
    try {
      const tx = TransactionBuilder.fromXDR(a.envelopeXdr, config.networkPassphrase);
      // El relayer no firma fee bumps: un sobre así no es suyo.
      if (!("innerTransaction" in tx) && Buffer.from(tx.hash()).toString("hex") === a.txHash) return tx;
    } catch {
      /* se trata igual que un hash que no coincide */
    }
    logger.error(
      { jobId: a.jobId, txHash: a.txHash },
      "recuperación: el sobre guardado no corresponde a su hash en esta red; no se reenvía",
    );
    return undefined;
  }

  /**
   * Regla 2: el mismo sobre, otra vez. Lo que conteste la red no prueba nada;
   * solo se anota. Devuelve `false` si el sobre no llegó (corte de red, o el
   * RPC pide reintentar más tarde): vale la pena volver a mandarlo.
   */
  async function resend(a: Attempt): Promise<boolean> {
    const tx = parse(a);
    if (tx === undefined) return true;
    try {
      const sent = await rpc.sendTransaction(tx);
      logger.info({ jobId: a.jobId, txHash: a.txHash, status: sent.status }, "recuperación: sobre reenviado");
      return sent.status !== "TRY_AGAIN_LATER";
    } catch (e) {
      logger.warn({ jobId: a.jobId, txHash: a.txHash, err: errorMessage(e) }, "recuperación: no se pudo reenviar el sobre");
      return false;
    }
  }

  /** Sobre del que ya se dijo en el log que no se reenvía: se avisa una vez, no en cada consulta. */
  let vetoedHash: string | undefined;

  /**
   * ¿Se puede reenviar? No, si quien depende de la tarea lo veta: lo que iba a
   * hacer ya no debe hacerse. El sobre sigue pendiente y se sigue preguntando
   * por él.
   */
  function mayResend(a: Attempt): boolean {
    if (journal.mayResend(a)) return true;
    if (vetoedHash !== a.txHash) {
      vetoedHash = a.txHash;
      logger.warn(
        { jobId: a.jobId, txHash: a.txHash },
        "recuperación: el sobre pendiente no se reenvía, porque su tarea ya no debe aplicarse; se sigue comprobando si se aplicó hasta que caduque",
      );
    }
    return false;
  }

  /**
   * Reglas 4 y 5. `expiredAt` es el ledger que probó que `maxTime` ya pasó.
   * `undefined`: no se pudo decidir ahora; se reintenta más tarde.
   */
  async function beyondRetention(a: Attempt, expiredAt: Closed): Promise<{ resolution: Resolution; proof: string } | undefined> {
    const source = parse(a)?.source ?? config.adminPublicKey;
    try {
      const account = await history.accountSequence(source);
      const unused = account.sequence !== undefined && BigInt(account.sequence) < BigInt(a.sourceSequence);
      // Sin los dos números de ledger no se puede saber de cuándo es la lectura: decide Horizon.
      if (unused && expiredAt.ledger !== undefined && Number.isSafeInteger(account.ledger)) {
        if (account.ledger >= expiredAt.ledger) {
          return { resolution: { state: "expired" }, proof: "la secuencia del sobre nunca se consumió" };
        }
        // La lectura es de un ledger anterior al vencimiento (réplica atrasada): todavía no prueba nada.
        logger.warn(
          { jobId: a.jobId, txHash: a.txHash, readAtLedger: account.ledger, expiredAtLedger: expiredAt.ledger },
          "recuperación: la secuencia de la cuenta se leyó en un ledger anterior al vencimiento del sobre; se reintenta",
        );
        return undefined;
      }
      const found = await history.transaction(a.txHash);
      if (found === undefined) return { resolution: { state: "unknown" }, proof: "ni el RPC ni Horizon conocen el hash" };
      return found.successful
        ? { resolution: { state: "success", ledger: found.ledger }, proof: "Horizon" }
        : { resolution: { state: "failed", ledger: found.ledger, txResult: "txFailed" }, proof: "Horizon" };
    } catch (e) {
      logger.warn(
        { jobId: a.jobId, txHash: a.txHash, err: errorMessage(e) },
        "recuperación: no se pudo leer la cuenta en el RPC o la transacción en Horizon",
      );
      return undefined;
    }
  }

  return {
    async clearBeforeSigning(): Promise<void> {
      const a = journal.pendingAttempt();
      if (a === undefined) return;
      const seen = await look(a);
      if (seen.kind === "final") {
        record(a, seen.resolution, "getTransaction");
      } else if (
        seen.kind === "not_found" &&
        seen.latest !== undefined &&
        seen.latest.closeTime > a.maxTime &&
        historyCovers(seen.oldestClose, a)
      ) {
        record(a, { state: "expired" }, "un ledger cerró después de maxTime");
      }
      if (journal.pendingAttempt() !== undefined) {
        logger.warn(
          { jobId: a.jobId, txHash: a.txHash },
          "hay un sobre anterior sin resultado y todavía no se puede asentar: no se firma nada nuevo",
        );
        throw signingBlocked();
      }
    },

    async settle(): Promise<{ pending: boolean }> {
      const deadlineAt = now() + config.jobDeadlineMs;
      /** Una llamada de red solo arranca si le cabe entera, igual que en submit.ts. */
      const hasBudget = (): boolean => deadlineAt - now() > config.rpcRequestTimeoutMs;
      let failures = 0;
      /** Sobre que la red ya recibió en esta pasada: no hace falta mandarlo más. */
      let deliveredHash: string | undefined;

      for (;;) {
        const a = journal.pendingAttempt();
        if (a === undefined) return { pending: false };
        if (!hasBudget()) return { pending: true };

        let seen = await look(a);
        if (seen.kind === "not_found" && seen.latest === undefined && hasBudget()) {
          // La respuesta no trae la hora de la red: se pide a `getHealth` y se
          // pregunta OTRA VEZ por el hash. El primer NOT_FOUND es de antes de
          // esa hora; el sobre pudo aplicarse entre las dos llamadas.
          let health: Closed | undefined;
          try {
            const got = await rpc.getHealth();
            health = closed(got.latestLedgerCloseTime, got.latestLedger);
          } catch (e) {
            logger.warn({ txHash: a.txHash, err: errorMessage(e) }, "recuperación: getHealth falló");
          }
          if (health !== undefined && hasBudget()) {
            const again = await look(a);
            // La hora de `getHealth` solo vale si quien ahora dice NOT_FOUND ya
            // había visto ese ledger.
            const caughtUp =
              again.kind === "not_found" &&
              again.latest === undefined &&
              again.latestLedger !== undefined &&
              health.ledger !== undefined &&
              again.latestLedger >= health.ledger;
            seen = caughtUp ? { ...again, latest: health } : again;
          }
        }
        if (seen.kind === "final") {
          record(a, seen.resolution, "getTransaction");
          continue;
        }

        const latest = seen.kind === "not_found" ? seen.latest : undefined;
        if (seen.kind !== "not_found" || latest === undefined) {
          // No se pudo preguntar, o ninguna respuesta trae la hora de la red.
          failures += 1;
          if (failures >= config.submitAttempts || deadlineAt - now() <= config.submitBackoffMs) return { pending: true };
          await sleep(config.submitBackoffMs);
          continue;
        }
        failures = 0;

        if (latest.closeTime <= a.maxTime) {
          // Regla 2: todavía puede aplicarse.
          if (deliveredHash !== a.txHash && hasBudget() && mayResend(a) && (await resend(a))) deliveredHash = a.txHash;
          const remaining = deadlineAt - now();
          if (remaining <= 0) return { pending: true };
          await sleep(Math.min(POLL_INTERVAL_MS, remaining));
          continue;
        }

        if (historyCovers(seen.oldestClose, a)) {
          // Regla 3.
          record(a, { state: "expired" }, "un ledger cerró después de maxTime");
          continue;
        }

        // Reglas 4 y 5.
        if (!hasBudget()) return { pending: true };
        const verdict = await beyondRetention(a, latest);
        if (verdict === undefined) return { pending: true };
        record(a, verdict.resolution, verdict.proof);
      }
    },
  };
}
