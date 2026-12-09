/**
 * Limitador de cupos, sin timers y con reloj inyectable para que los tests no
 * duerman de verdad. Las ventanas viven en un almacén (src/quotaStore.ts): la
 * tabla `quota_windows` en el servidor, un mapa en memoria en los tests.
 *
 * Dos tipos de ventana, las dos FIJAS (no deslizantes):
 *  - `windowMs === DAY_MS` → ventana = día UTC. Todos los contadores "diarios"
 *    (los globales y los de cada IP) se reinician a las 00:00 UTC, que es lo
 *    que el runbook de docs/operations.md promete ("50 faucets al día").
 *  - cualquier otro `windowMs` → ventana fija que arranca en el PRIMER hit
 *    (p. ej. "1 faucet por address cada 10 minutos": el segundo intento
 *    espera hasta que pasen 10 min desde el primero).
 *
 * `check()` no consume (sirve para responder 429 temprano, antes de tocar la
 * red); `consume()` incrementa solo si hay cupo. La ruta consume DESPUÉS del
 * preflight y ANTES del submit (hook `afterPreflight`), así un 400/404/422 no
 * quema cupo pero un submit que sale sí.
 *
 * Con el almacén de SQLite un cupo consumido sigue consumido tras un reinicio.
 * El limitador por IP y minuto (`@fastify/rate-limit`, en app.ts) es otra cosa:
 * sigue en memoria, porque su ventana dura menos que un reinicio.
 */
import type { Config } from "./config.js";
import { MemoryQuotaStore, type QuotaStore, type QuotaWindow } from "./quotaStore.js";

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
/** Rechazos de autenticación del operador que se auditan por llave y hora. Los demás solo van al log. */
export const OPERATOR_REJECTIONS_AUDITED_PER_KEY_PER_HOUR = 20;

export interface LimitDecision {
  allowed: boolean;
  remaining: number;
  /** > 0 solo cuando `allowed === false`. */
  retryAfterMs: number;
}

export interface LimitSnapshot {
  used: number;
  remaining: number;
  /** ms hasta que la ventana vigente se reinicia (0 si no hay ventana abierta). */
  resetsInMs: number;
}

/* Cada cuántos consumos se borran las ventanas vencidas. Es un barrido de toda
 * la tabla, así que se hace de forma perezosa y espaciada. El servidor además
 * purga cada hora (src/maintenance.ts), haya tráfico o no. */
const SWEEP_EVERY = 256;

function windowFor(now: number, windowMs: number): { windowStart: number; windowEnd: number } {
  if (windowMs === DAY_MS) {
    const windowStart = Math.floor(now / DAY_MS) * DAY_MS;
    return { windowStart, windowEnd: windowStart + DAY_MS };
  }
  return { windowStart: now, windowEnd: now + windowMs };
}

export class RateLimiter {
  private readonly store: QuotaStore;
  private readonly now: () => number;
  private writes = 0;

  constructor(opts: { now?: (() => number) | undefined; store?: QuotaStore | undefined } = {}) {
    this.now = opts.now ?? Date.now;
    this.store = opts.store ?? new MemoryQuotaStore();
  }

  /** ¿Hay cupo? No incrementa nada. */
  check(bucket: string, key: string, max: number, windowMs: number): LimitDecision {
    const now = this.now();
    const entry = this.live(bucket, key, now);
    if (!entry) {
      return max > 0
        ? { allowed: true, remaining: max, retryAfterMs: 0 }
        : { allowed: false, remaining: 0, retryAfterMs: windowFor(now, windowMs).windowEnd - now };
    }
    const allowed = entry.count < max;
    return {
      allowed,
      remaining: Math.max(0, max - entry.count),
      retryAfterMs: allowed ? 0 : Math.max(1, entry.windowEnd - now),
    };
  }

  /**
   * Consume una unidad si hay cupo; si no lo hay, no toca el contador. Leer la
   * ventana y escribirla es una sola unidad (`atomic`): nadie escribe en medio.
   */
  consume(bucket: string, key: string, max: number, windowMs: number): LimitDecision {
    const now = this.now();
    return this.store.atomic(() => {
      this.maybeSweep(now);
      const entry = this.live(bucket, key, now);
      if (!entry && max <= 0) {
        return { allowed: false, remaining: 0, retryAfterMs: windowFor(now, windowMs).windowEnd - now };
      }
      const window = entry ?? { count: 0, ...windowFor(now, windowMs) };
      if (window.count >= max) {
        return { allowed: false, remaining: 0, retryAfterMs: Math.max(1, window.windowEnd - now) };
      }
      const count = window.count + 1;
      this.store.put(bucket, key, { ...window, count });
      return { allowed: true, remaining: max - count, retryAfterMs: 0 };
    });
  }

  /** Estado de la ventana vigente (para /v1/health). No modifica nada. */
  snapshot(bucket: string, key: string, max: number, windowMs: number): LimitSnapshot {
    const now = this.now();
    const entry = this.live(bucket, key, now);
    const used = entry?.count ?? 0;
    let resetsInMs = 0;
    if (entry) resetsInMs = entry.windowEnd - now;
    else if (windowMs === DAY_MS) resetsInMs = windowFor(now, windowMs).windowEnd - now;
    return { used, remaining: Math.max(0, max - used), resetsInMs };
  }

  /** Número de ventanas guardadas, vigentes o vencidas sin barrer (útil en tests de limpieza). */
  size(): number {
    return this.store.size();
  }

  /**
   * Corre `fn` como una unidad: si lanza, ningún consumo hecho dentro queda.
   * Es lo que usa la capa HTTP para consumir varios cupos "todos o ninguno".
   */
  atomic<T>(fn: () => T): T {
    return this.store.atomic(fn);
  }

  /** La ventana si sigue vigente. Una vencida cuenta como si no existiera; la borra el barrido. */
  private live(bucket: string, key: string, now: number): QuotaWindow | undefined {
    const window = this.store.get(bucket, key);
    return window !== undefined && now < window.windowEnd ? window : undefined;
  }

  private maybeSweep(now: number): void {
    this.writes += 1;
    if (this.writes % SWEEP_EVERY === 0) this.store.purgeExpired(now);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers atados a la configuración (los que usan las rutas y /v1/health)
// ─────────────────────────────────────────────────────────────────────────────

/** Un cupo concreto ya parametrizado (bucket, key, max, ventana). */
export interface LimitHandle {
  /** Nombre legible para el mensaje del 429 ("faucet por address", …). */
  readonly name: string;
  check(): LimitDecision;
  consume(): LimitDecision;
  snapshot(): LimitSnapshot;
}

export interface Limits {
  /** Corre `fn` como una unidad: o quedan todos los consumos hechos dentro, o ninguno. */
  atomic<T>(fn: () => T): T;
  /** 1 faucet por address por ventana (`RATE_FAUCET_PER_ADDRESS_MINUTES`). */
  faucetAddress(address: string): LimitHandle;
  /** Faucets al día, global (`RATE_FAUCET_DAILY`). */
  faucetDaily(): LimitHandle;
  /** Registros de comercio al día, global (`RATE_REGISTER_DAILY`). */
  registerDaily(): LimitHandle;
  /** Credenciales de residente al día, global (`RATE_MINT_DAILY`). Lo consume cada canje que llega a enviarse. */
  mintDaily(): LimitHandle;
  /** Operaciones de vault (deposit + redeem) al día, global (`RATE_VAULT_DAILY`). */
  vaultDaily(): LimitHandle;
  /* Cupos diarios POR IP (día UTC, como los globales): sin ellos una sola IP
   * podría agotar el cupo global del día. `ip` no es la IP: es su seudónimo del
   * día (`req.clientKey`, src/pseudonym.ts), que es lo único que se guarda. */
  /** Faucets al día por IP (`FAUCET_PER_IP_DAILY`). */
  faucetPerIpDaily(ip: string): LimitHandle;
  /** Registros de comercio al día por IP (`REGISTER_PER_IP_DAILY`). */
  registerPerIpDaily(ip: string): LimitHandle;
  /** Operaciones de vault (deposit + redeem) al día por IP (`VAULT_PER_IP_DAILY`). */
  vaultPerIpDaily(ip: string): LimitHandle;
  /**
   * Canjes de invitación RECHAZADOS por IP y hora (`REDEEM_FAILURES_PER_IP_PER_HOUR`).
   * La hora empieza con el primer rechazo. Un canje que sale bien no lo consume.
   */
  redeemFailuresPerIp(ip: string): LimitHandle;
  /**
   * Tope de rechazos de autenticación del operador que dejan evento de
   * auditoría, por llave y hora. No limita peticiones: limita cuánto puede
   * crecer la auditoría por intentos sin firma válida contra un id conocido.
   */
  operatorRejectionsAudited(keyId: string): LimitHandle;
}

export const GLOBAL_KEY = "global";

export function makeLimits(config: Pick<Config, "rates">, limiter: RateLimiter = new RateLimiter()): Limits {
  const { rates } = config;
  const handle = (name: string, bucket: string, key: string, max: number, windowMs: number): LimitHandle => ({
    name,
    check: () => limiter.check(bucket, key, max, windowMs),
    consume: () => limiter.consume(bucket, key, max, windowMs),
    snapshot: () => limiter.snapshot(bucket, key, max, windowMs),
  });
  /* El nombre sale en el mensaje del 429 (lo ve el usuario de la app): los
   * globales dicen "global" y los de IP "de esta red/IP", para que se sepa si
   * cambiar de red sirve de algo. */
  return {
    atomic: (fn) => limiter.atomic(fn),
    faucetAddress: (address) => handle("faucet por address", "faucet:addr", address, 1, rates.faucetPerAddressWindowMs),
    faucetDaily: () => handle("faucet diario global", "faucet:day", GLOBAL_KEY, rates.faucetDaily, DAY_MS),
    registerDaily: () => handle("registro de comercios diario global", "register:day", GLOBAL_KEY, rates.registerDaily, DAY_MS),
    mintDaily: () => handle("credenciales de residente diarias globales", "mint:day", GLOBAL_KEY, rates.mintDaily, DAY_MS),
    vaultDaily: () => handle("operaciones de vault diarias globales", "vault:day", GLOBAL_KEY, rates.vaultDaily, DAY_MS),
    faucetPerIpDaily: (ip) => handle("faucet diario de esta red/IP", "faucet:ip-day", ip, rates.faucetPerIpDaily, DAY_MS),
    registerPerIpDaily: (ip) =>
      handle("registro de comercios diario de esta red/IP", "register:ip-day", ip, rates.registerPerIpDaily, DAY_MS),
    vaultPerIpDaily: (ip) =>
      handle("operaciones de vault diarias de esta red/IP", "vault:ip-day", ip, rates.vaultPerIpDaily, DAY_MS),
    redeemFailuresPerIp: (ip) =>
      handle("canjes rechazados desde esta red/IP", "redeem:ip-fail", ip, rates.redeemFailuresPerIpPerHour, HOUR_MS),
    operatorRejectionsAudited: (keyId) =>
      handle("rechazos auditados de esta llave", "operator:rejected", keyId, OPERATOR_REJECTIONS_AUDITED_PER_KEY_PER_HOUR, HOUR_MS),
  };
}
