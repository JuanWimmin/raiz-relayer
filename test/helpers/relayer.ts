/**
 * Un "proceso" del relayer para los tests del diario: la app y el servicio
 * REALES sobre una base en disco y una red de mentira (helpers/chain.ts),
 * arrancados con los mismos pasos que src/index.ts.
 *
 * `kill()` lo deja como un SIGKILL: no se apaga nada con orden. Se le corta la
 * red (lo que el proceso "muerto" intente después no llega a ninguna parte), se
 * le quita la base (lo que intente escribir falla) y se para su vigilante. Lo
 * que quedó en disco es lo que había confirmado hasta ese instante; lo que tenía
 * en memoria no lo ve nadie más. Para matarlo a mitad de una tarea,
 * `chain.freezeAt` deja colgada la llamada de red elegida.
 *
 * El reloj es el de `vi.useFakeTimers` (ver `fakeTime`): relayer y red lo
 * comparten, y `drive` lo adelanta hasta que una petición termina.
 */
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { onTestFinished, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import type { Config } from "../../src/config.js";
import { ensureSchemaReady } from "../../src/db/migrate.js";
import { type Db, openDatabase } from "../../src/db/open.js";
import { recoverAtStartup, watchPending } from "../../src/journal/startup.js";
import type { Job, Journal, RecoveryReport } from "../../src/journal/store.js";
import { type Logger, createLogger } from "../../src/logger.js";
import { runMaintenance } from "../../src/maintenance.js";
import { type RelayerState, sqliteState } from "../../src/state.js";
import type { StellarService } from "../../src/types.js";
import { BARRIO, fromIp, testConfig } from "./app.js";
import { FakeChain, type FakeChainOptions } from "./chain.js";
import { realService } from "./stellar.js";

/** Instante fijo en el que empieza cada test con reloj de mentira. */
export const TEST_T0 = Date.UTC(2026, 11, 9, 15, 0, 0);

/**
 * Reloj de mentira para todo lo que mide tiempo aquí: `Date`, `setTimeout` y
 * `setInterval`. `setImmediate` se deja real: lo usa `inject` por dentro.
 */
export function fakeTime(start: number = TEST_T0): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(start);
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

/** Adelanta el reloj `ms`, dejando correr todo lo que venza por el camino. */
export async function advance(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1_000) {
    await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Adelanta el reloj, de segundo en segundo, hasta que `pending` termina. */
export async function drive<T>(pending: Promise<T>, maxMs = 300_000): Promise<T> {
  let done = false;
  const tracked = pending.finally(() => {
    done = true;
  });
  tracked.catch(() => undefined);
  await new Promise((resolve) => setImmediate(resolve));
  for (let elapsed = 0; !done; elapsed += 1_000) {
    if (elapsed >= maxMs) throw new Error(`la petición no terminó en ${maxMs} ms de reloj`);
    await vi.advanceTimersByTimeAsync(1_000);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return tracked;
}

/** Deja correr lo que esté listo sin adelantar el reloj (hasta que una llamada de red se cuelga, por ejemplo). */
export async function flush(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export interface Relayer {
  app: FastifyInstance;
  db: Db;
  state: RelayerState;
  journal: Journal;
  service: StellarService;
  /** Lo que encontró el arranque en el diario. */
  recovery: RecoveryReport;
  /** Todas las tareas del diario, de la más antigua a la más nueva. */
  jobs(): Job[];
  kill(): void;
}

/** Reloj de mentira y una red nueva que cierra ledgers con él; la red se para al terminar el test. */
export function fakeNetwork(opts: FakeChainOptions = {}): FakeChain {
  fakeTime();
  const chain = new FakeChain(opts);
  onTestFinished(() => chain.stop());
  return chain;
}

export interface BootOptions {
  config?: Config;
  logger?: Logger;
  /** Cuánto espera la base ante un bloqueo de otra conexión. Por defecto, lo que el servidor (5 s). */
  busyTimeoutMs?: number;
}

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

/**
 * Los clientes de red de UN proceso: el RPC y el Horizon de la red de mentira.
 * Después de `cut()`, cualquier llamada se queda sin respuesta para siempre.
 */
function connect(chain: FakeChain): { rpc: object; horizon: object; cut(): void } {
  let dead = false;
  const rpc = new Proxy(chain, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown => (dead ? never() : (value as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
  const horizon = {
    loadAccount: (account: string) => (dead ? never() : chain.horizon.loadAccount(account)),
    transactions: () => ({
      transaction: (hash: string) => ({
        call: () => (dead ? never() : chain.horizon.transactions().transaction(hash).call()),
      }),
    }),
  };
  return {
    rpc,
    horizon,
    cut: () => {
      dead = true;
    },
  };
}

/** Arranca un relayer sobre `file` con los pasos de src/index.ts (sin escuchar en ningún puerto). */
export async function bootRelayer(file: string, chain: FakeChain, opts: BootOptions = {}): Promise<Relayer> {
  const config = opts.config ?? testConfig();
  const logger = opts.logger ?? createLogger("silent");
  const db = openDatabase(file, opts.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: opts.busyTimeoutMs });
  ensureSchemaReady(db, { migrateOnStart: true });
  const state = sqliteState(db);
  runMaintenance(state, Date.now());
  state.operatorKeys.sync(config.operatorKeys);
  const recovery = recoverAtStartup(state.journal, logger);
  const network = connect(chain);
  const service = realService(config, logger, network.rpc, { journal: state.journal, horizon: network.horizon });
  const app = await buildApp({ config, service, logger, state });
  const watch = watchPending(service, logger, { settleNow: recovery.pending !== undefined });

  let dead = false;
  const kill = (): void => {
    if (dead) return;
    dead = true;
    network.cut();
    watch.stop();
    db.close();
  };
  onTestFinished(kill);
  return {
    app,
    db,
    state,
    journal: state.journal,
    service,
    recovery,
    jobs: () => state.journal.list({ limit: 500 }).reverse(),
    kill,
  };
}

export const CLIENT = fromIp("203.0.113.10");

let amounts = 1_000_000;
/** Un monto distinto cada vez, como texto decimal: dos depósitos con montos distintos son dos cuerpos distintos. */
export const freshAmount = (): string => String((amounts += 1));

/**
 * POST /v1/vault/deposit con llave de idempotencia. No espera: devuelve la
 * promesa. Es la operación de ejemplo de los tests del diario: una llamada a un
 * contrato (simular, firmar, enviar) sin lecturas previas, así que cada vez que
 * la red ve pedir la cuenta es porque se va a construir un sobre.
 */
export function deposit(relayer: Relayer, key: string | undefined, amountStroops: string): Promise<LightMyRequestResponse> {
  return relayer.app.inject({
    method: "POST",
    url: "/v1/vault/deposit",
    headers: key === undefined ? CLIENT : { ...CLIENT, "idempotency-key": key },
    payload: { barrioId: BARRIO, amountStroops },
  });
}

/** POST /v1/invites/redeem. No espera: devuelve la promesa. */
export function redeem(
  relayer: Relayer,
  code: string,
  address: string,
  headers: Record<string, string> = CLIENT,
): Promise<LightMyRequestResponse> {
  return relayer.app.inject({ method: "POST", url: "/v1/invites/redeem", headers, payload: { code, address } });
}

/** POST /v1/faucet con llave de idempotencia. */
export function faucet(relayer: Relayer, key: string | undefined, address: string): Promise<LightMyRequestResponse> {
  return relayer.app.inject({
    method: "POST",
    url: "/v1/faucet",
    headers: key === undefined ? CLIENT : { ...CLIENT, "idempotency-key": key },
    payload: { address },
  });
}

/** Cuerpo de error de la API: `{ ok: false, error: { code, retryable, details } }`. */
export interface ErrorBody {
  ok: false;
  error: { code: string; message: string; retryable: boolean; details?: Record<string, unknown> };
}
