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
 * (`deploymentsSchema` y `release` = qué despliegue lee; `signerAccount` = la
 * cuenta por la que firma, el admin en v1 y el operador en v2; `admin` = la
 * cuenta admin, que en v2 solo se informa; `signer` + `signerAuthorized` = con
 * qué clave firma el relayer y si esa clave puede firmar por la cuenta
 * firmante; `protocolVerified` = si esta versión está verificada contra el
 * protocolo de la red). La parte cara
 * (`service.health()`: RPC + Horizon) se cachea `healthCacheMs`; los campos
 * baratos (cupo restante, cola, diario de tareas, uptime) se calculan en cada
 * llamada. `jobs.needsReview` distinto de cero pide una persona: hay una tarea
 * de la que no se pudo saber si se aplicó (`raiz-relayer jobs list`).
 * `invites.audience` es lo que el operador firma en cada petición, y `audit` (el
 * número de eventos y el hash del último) es un punto de control: quien lo
 * guarde puede comprobar después con `raiz-relayer audit verify --checkpoint`
 * que la auditoría no se recortó ni se reescribió. `events` resume el índice
 * de eventos (el detalle está en `GET /v1/events`): si `throughLedger` deja de
 * subir, el índice no está leyendo. `pocket`, con el esquema 2, dice con qué
 * contrato trabaja el pago diferido y con qué clave se firman sus recibos: la app
 * lo mira antes de abrir un bolsillo. Un fallo
 * del servicio NO se cachea: el siguiente GET vuelve a probar. La ida al
 * upstream tiene un tope de `HEALTH_UPSTREAM_TIMEOUT_MS` para que el 503 con
 * envelope salga aunque RPC/Horizon se cuelguen sin cerrar el socket.
 */
import type { FastifyInstance } from "fastify";
import type { RouteContext } from "../app.js";
import { publicRead } from "../cors.js";
import { RelayerError, isRelayerError } from "../errors.js";
import { configuredEventSources } from "../events/sources.js";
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

  const eventSources = configuredEventSources(config);

  /* Los cinco contratos de RAÍZ. Con el esquema 1 va también el del activo
   * (`usdc_sac`), como en la 0.4.0: la app publicada lee `contracts` como un
   * mapa y no se le quita nada. Con el 2 el activo va solo en `asset`. */
  const five = {
    pool: config.contracts.pool,
    governance: config.contracts.governance,
    treasury: config.contracts.treasury,
    rewards: config.contracts.rewards,
    yield_adapter: config.contracts.yield_adapter,
  };
  const contracts = config.deploymentsSchema === 1 ? { ...five, usdc_sac: config.contracts.usdc_sac } : five;
  const asset = { contract: config.asset.contract, code: config.asset.code, issuer: config.asset.issuer };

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

  /* Con el esquema 2 lleva CORS, como `/v1/events` y la métrica (src/cors.ts); `/v1/live`, no. */
  publicRead(app, config, "/v1/health", async () => {
    const snap = await snapshot();
    const signerAsset = BigInt(snap.signerAssetStroops);
    const jobCounts = state.journal.counts();
    return {
      ok: true,
      network: config.network,
      /* El archivo de despliegue: su esquema (1 = v1, 2 = v2) y, con el 2, su tag. */
      deploymentsSchema: config.deploymentsSchema,
      ...(config.release === undefined ? {} : { release: config.release }),
      protocolVersion: snap.protocolVersion,
      /* ¿Esta versión está verificada contra el protocolo de la red? `false`
       * no apaga nada (`ok` sigue en true): avisa a quien opera de que toca
       * correr la sonda y, si falla, actualizar el SDK de Stellar. */
      protocolVerified: snap.protocolVersion <= VERIFIED_PROTOCOL,
      /* `admin` es la cuenta admin del despliegue: en v1 es también la cuenta
       * firmante; en v2 solo se informa. `signerAccount`, la cuenta por la que
       * firma el relayer (el admin en v1, el operador en v2). `signer`, la
       * clave pública con la que firma (la maestra o un firmante de esa
       * cuenta). `signerAuthorized`: si el ledger la autoriza sobre
       * `signerAccount`; true/false, null = sin verificar. */
      admin: config.adminAccount,
      signerAccount: config.signerAccount,
      signer: config.signerPublicKey,
      signerAuthorized: snap.signerAuthorized,
      contracts,
      asset,
      blendPool: config.blendPool ?? null,
      /* `null`: el pago diferido está apagado. `receiptKey: null`: este relayer no firma recibos. */
      ...(config.deploymentsSchema === 1
        ? {}
        : { pocket: config.pocket === undefined ? null : { contract: config.pocket.contract, receiptKey: config.pocket.receiptKey ?? null } }),
      /* `signerAssetStroops`: saldo del activo en la cuenta firmante. Con el
       * esquema 1 sale además con su nombre de la 0.4.0, `adminUsdcStroops`
       * (el mismo valor: ahí la cuenta firmante es el admin), porque la app
       * publicada lo exige; con el 2 ese nombre ya no sería cierto. */
      faucet: {
        enabled: signerAsset >= config.faucetAmountStroops,
        amountStroops: config.faucetAmountStroops.toString(),
        signerAssetStroops: snap.signerAssetStroops,
        ...(config.deploymentsSchema === 1 ? { adminUsdcStroops: snap.signerAssetStroops } : {}),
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
        audience: operatorAudience(config.network, config.signerAccount),
        rejected: { ...state.invites.unaudited },
      },
      /* Punto de control de la auditoría: cuántos eventos hay y el hash del último. */
      audit: state.audit.head(),
      /* Índice de eventos. `throughLedger`: hasta qué ledger están leídas todas
       * las fuentes (`null` si alguna no ha empezado). `gaps`: tramos en los que
       * puede faltar algo; el detalle va en `GET /v1/events`. Con el esquema 2
       * cuentan también las fuentes de credenciales, que `GET /v1/events` no
       * sirve: si alguna deja de leer, `throughLedger` deja de subir. */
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
