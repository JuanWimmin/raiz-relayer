/**
 * GET /v1/live y GET /v1/health — públicos (solo bajo el limitador por IP).
 *
 * `/v1/live` = "el proceso está vivo": no toca la red, siempre 200. Es lo que
 * sondean el check de Fly y el HEALTHCHECK de Docker; si apuntaran a
 * `/v1/health` (503 cuando cae Stellar) el proxy sacaría al relayer justo
 * cuando la app necesita leer `ok:false` para apagar el flujo admin.
 *
 * `/v1/health` = feature-flag de la app (`ok` + `faucet.enabled` +
 * `vaultEndpoints`) con estado real de Stellar, y diagnóstico para quien opera
 * (`admin` = la cuenta, `signer` + `signerAuthorized` = con qué clave firma el
 * relayer y si esa clave puede firmar por la cuenta; `protocolVerified` = si
 * esta versión está verificada contra el protocolo de la red). La parte cara
 * (`service.health()`: RPC + Horizon) se cachea `healthCacheMs`; los campos
 * baratos (cupo restante, cola, diario de tareas, uptime) se calculan en cada
 * llamada. `jobs.needsReview` distinto de cero pide una persona: hay una tarea
 * de la que no se pudo saber si se aplicó (`raiz-relayer jobs list`).
 * `invites.audience` es lo que el operador firma en cada petición, y `audit` (el
 * número de eventos y el hash del último) es un punto de control: quien lo
 * guarde puede comprobar después con `raiz-relayer audit verify --checkpoint`
 * que la auditoría no se recortó ni se reescribió. `events` resume el índice
 * de eventos (el detalle está en `GET /v1/events`): si `throughLedger` deja de
 * subir, el índice no está leyendo. Un fallo
 * del servicio NO se cachea: el siguiente GET vuelve a probar. La ida al
 * upstream tiene un tope de `HEALTH_UPSTREAM_TIMEOUT_MS` para que el 503 con
 * envelope salga aunque RPC/Horizon se cuelguen sin cerrar el socket.
 */
import type { FastifyInstance } from "fastify";
import type { RouteContext } from "../app.js";
import { RelayerError, isRelayerError } from "../errors.js";
import { eventSourcesFor } from "../events/sources.js";
import { readThrough } from "../events/store.js";
import { operatorAudience } from "../operator/auth.js";
import { OPERATOR_PURPOSE_INVITES } from "../operator/keys.js";
import { VERIFIED_PROTOCOL } from "../stellar/reads.js";
import type { HealthSnapshot } from "../types.js";

/**
 * Tope de espera a RPC/Horizon en /v1/health. Debe quedar por debajo del
 * `timeout`/`interval` de cualquier sondeo externo y del timeout HTTP de la
 * app: si el upstream se cuelga, preferimos un 503 rápido y honesto a un
 * socket abierto indefinidamente (que además bloquearía `app.close()`).
 */
export const HEALTH_UPSTREAM_TIMEOUT_MS = 8_000;

/** Promise.race con temporizador; el timer se limpia siempre (sin fugas). */
function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function registerHealthRoute(app: FastifyInstance, ctx: RouteContext): void {
  const { config, service, limits, state } = ctx;
  let cached: { snapshot: HealthSnapshot; expiresAt: number } | undefined;
  let inflight: Promise<HealthSnapshot> | undefined;

  const eventSources = eventSourcesFor(config.deployments);

  const contracts = {
    pool: config.contracts.pool,
    governance: config.contracts.governance,
    treasury: config.contracts.treasury,
    rewards: config.contracts.rewards,
    yield_adapter: config.contracts.yield_adapter,
    usdc_sac: config.contracts.usdc_sac,
  };

  async function snapshot(): Promise<HealthSnapshot> {
    const now = Date.now();
    if (cached && cached.expiresAt > now) return cached.snapshot;
    /* Varias llamadas simultáneas sin cache comparten una sola ida al RPC. */
    if (inflight) return inflight;
    inflight = withTimeout(
      service.health(),
      HEALTH_UPSTREAM_TIMEOUT_MS,
      () => new RelayerError("RPC_UNREACHABLE", "Stellar RPC/Horizon no respondieron a tiempo."),
    )
      .then((snap) => {
        cached = { snapshot: snap, expiresAt: Date.now() + config.healthCacheMs };
        return snap;
      })
      .catch((e: unknown) => {
        /* Ni el timeout ni ningún otro error se cachean: el siguiente GET reintenta. */
        if (isRelayerError(e)) throw e;
        app.log.error({ err: e }, "health: fallo inesperado del servicio");
        throw new RelayerError("RPC_UNREACHABLE", "No se pudo consultar el RPC/Horizon de testnet.");
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  }

  /* Liveness: sin red, sin auth, sin caché. Solo el limitador por IP. */
  app.get("/v1/live", async () => ({
    ok: true,
    uptimeSeconds: Math.floor(process.uptime()),
  }));

  app.get("/v1/health", async () => {
    const snap = await snapshot();
    const adminUsdc = BigInt(snap.adminUsdcStroops);
    const jobCounts = state.journal.counts();
    return {
      ok: true,
      network: config.network,
      protocolVersion: snap.protocolVersion,
      /* ¿Esta versión está verificada contra el protocolo de la red? `false`
       * no apaga nada (`ok` sigue en true): avisa a quien opera de que toca
       * correr la sonda y, si falla, actualizar el SDK de Stellar. */
      protocolVerified: snap.protocolVersion <= VERIFIED_PROTOCOL,
      /* `admin` es la CUENTA (deployments.admin); `signer`, la clave pública
       * con la que firma el relayer (la maestra o un firmante de esa cuenta).
       * `signerAuthorized`: true/false según el ledger, null = sin verificar. */
      admin: config.adminPublicKey,
      signer: config.signerPublicKey,
      signerAuthorized: snap.signerAuthorized,
      contracts,
      faucet: {
        enabled: adminUsdc >= config.faucetAmountStroops,
        amountStroops: config.faucetAmountStroops.toString(),
        adminUsdcStroops: snap.adminUsdcStroops,
        remainingToday: limits.faucetDaily().snapshot().remaining,
      },
      /* Solo ENTEROS: la app publicada parsea `limits` como Map<String, Int>
       * (acepta claves nuevas, no otros tipos). Los *PerIpDaily son los cupos
       * diarios por IP de los POST (0.3.0). `mintPerIpDaily` salió en la 0.4.0:
       * el canje no tiene cupo diario por IP, sino un límite de rechazos por hora. */
      limits: {
        faucetPerAddressMinutes: Math.round(config.rates.faucetPerAddressWindowMs / 60_000),
        faucetDaily: config.rates.faucetDaily,
        registerDaily: config.rates.registerDaily,
        mintDaily: config.rates.mintDaily,
        vaultDaily: config.rates.vaultDaily,
        faucetPerIpDaily: config.rates.faucetPerIpDaily,
        registerPerIpDaily: config.rates.registerPerIpDaily,
        vaultPerIpDaily: config.rates.vaultPerIpDaily,
        redeemFailuresPerIpPerHour: config.rates.redeemFailuresPerIpPerHour,
      },
      vaultEndpoints: config.vaultEndpointsEnabled,
      queue: { pending: service.queuePending() },
      /* Tareas abiertas del diario. `inFlight`: con un sobre firmado del que
       * todavía no se sabe el resultado. `needsReview`: no se pudo determinar;
       * no se reintentan solas y las cierra quien opera. */
      jobs: { inFlight: jobCounts.inFlight, needsReview: jobCounts.needsReview },
      /* Invitaciones. `enabled`: hay una llave de operador activa, así que se
       * pueden emitir y canjear códigos. `audience`: lo que firma el operador.
       * `rejected`: canjes rechazados que no dejan evento de auditoría (código
       * mal formado, o que nadie emitió), contados desde que arrancó el proceso. */
      invites: {
        enabled: state.operatorKeys.hasActive(OPERATOR_PURPOSE_INVITES),
        audience: operatorAudience(config.network, config.adminPublicKey),
        rejected: { ...state.invites.unaudited },
      },
      /* Punto de control de la auditoría: cuántos eventos hay y el hash del último. */
      audit: state.audit.head(),
      /* Índice de eventos. `throughLedger`: hasta qué ledger están leídas todas
       * las fuentes (`null` si alguna no ha empezado). `gaps`: tramos en los que
       * puede faltar algo; el detalle va en `GET /v1/events`. */
      events: {
        enabled: config.eventIndex.enabled,
        throughLedger: readThrough(eventSources, state.events.sources()),
        gaps: state.events.gapCount(),
      },
      version: config.version,
      uptimeSeconds: Math.floor(process.uptime()),
    };
  });
}
