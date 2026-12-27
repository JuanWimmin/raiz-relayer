/**
 * Construcción de la app Fastify: plugins, hooks, rutas, manejo de errores.
 *
 * La capa HTTP solo conoce `StellarService` (src/types.ts); en tests se
 * inyecta un servicio falso. Todo error sale con el envelope
 * `{ ok:false, error:{ code, message, retryable, details? } }` — también los
 * que genera el propio Fastify (404, 413, JSON malformado, una URL que no se
 * puede decodificar) y el plugin de rate-limit por IP.
 *
 * El cupo por IP y minuto se cuenta una vez por petición y antes de que nada
 * pueda rechazarla (ver `countPerIp`): cuenta igual la que llega a una ruta
 * que la que se rechaza por su URL, su método o su cuerpo. Queda fuera lo que
 * no llega a esta app como una petición: lo que el servidor HTTP de Node
 * corta por no ser HTTP válido (la línea de petición o las cabeceras mal
 * formadas, más de 16 KiB de cabeceras, HTTP/1.1 sin `Host`, un `CONNECT`) y
 * lo que llega mientras el proceso se cierra (el 503 de Fastify). Eso no
 * lleva el envelope ni cuenta en el cupo, y la conexión se cierra. Si lo mal
 * formado es el cuerpo (un `chunked` roto), la petición ya contó, pero la
 * respuesta es ese mismo 400 sin envelope.
 *
 * Las rutas públicas no llevan autenticación: desde la 0.3.0 el relayer es un
 * servicio público de testnet y los POST no piden API key (la cabecera
 * `x-raiz-app-key` que aún envían los APK antiguos se ignora). Lo que acota el
 * abuso son los cupos: por IP y minuto (plugin), por IP y día, por address y
 * globales por día. Dos cosas ya no son públicas desde la 0.4.0: la credencial
 * de residente, que solo se emite al canjear un código de invitación
 * (src/routes/invites.ts), y las rutas del operador, que van firmadas
 * (src/routes/signed.ts): las de invitaciones (src/routes/operator.ts) y, con
 * un despliegue de esquema 2, el alta de territorios (src/routes/territories.ts)
 * y la revocación de credenciales (src/routes/credentials.ts).
 *
 * Los recibos del pago diferido (src/routes/pockets.ts) no siguen el flujo de
 * los demás POST: no mandan nada a la red, así que no son una tarea.
 *
 * La IP del cliente no se guarda ni se escribe en un log. De dónde sale lo
 * decide la configuración (src/clientIp.ts) y lo único que se usa de ella es su
 * seudónimo del día (`req.clientKey`, src/pseudonym.ts): es la clave de los
 * cupos por IP y lo que aparece en el log de cada petición.
 *
 * Flujo común de las rutas POST (`relay`):
 *   parseBody → [idempotencia] → check cupos (429 temprano, sin consumir)
 *   → service.X(input, { afterPreflight }) → 200 { ok:true, txHash, ledger, … }
 * `afterPreflight` corre tras las validaciones/lecturas del servicio y justo
 * antes de encolar el submit. En una sola unidad (una transacción de la base)
 * revisa todos los cupos, los consume y registra la tarea en el diario: o queda
 * todo, o nada. Así un 400/404/422 no quema cupo ni deja tarea, y un submit que
 * sale (aunque acabe en TX_TIMEOUT) sí.
 *
 * Idempotencia (cabecera `idempotency-key`). La llave, el cuerpo y el resultado
 * viven en el diario de tareas (src/journal/store.ts) y sobreviven a un
 * reinicio:
 *  - misma llave y mismo cuerpo, con la petición original todavía en curso en
 *    este proceso: se comparte su promesa y el servicio se invoca una vez;
 *  - la tarea terminó bien: se devuelve el resultado guardado;
 *  - la tarea quedó en vuelo (se agotó el tiempo, o el relayer se reinició con
 *    un sobre firmado): no se firma nada; se le pregunta a la red y se responde
 *    lo que pasó en la cadena;
 *  - misma llave con otro cuerpo: IDEMPOTENCY_MISMATCH;
 *  - la tarea falló de forma definitiva: la llave quedó libre y el reintento
 *    vuelve a ejecutar;
 *  - no se pudo determinar qué pasó (`needs_review`): TX_OUTCOME_UNKNOWN, y la
 *    llave no se libera hasta que la cierre quien opera.
 * En el canje de una invitación la llave no la manda el cliente: es el par
 * (invitación, dirección), y la pone la ruta (`RelayOptions.idempotencyKey`).
 * Tampoco en el alta de un territorio, que va firmada y cuya llave es el alta
 * misma (src/routes/territories.ts), ni en la revocación de una credencial, cuya
 * llave es la credencial que se revoca (src/routes/credentials.ts), ni en el
 * cobro de un sobre, cuya llave es su digest (src/routes/envelopes.ts). Y la baja
 * de un comercio no tiene llave (`null`): cada petición es su propia tarea
 * (src/routes/merchants.ts).
 */
import Fastify, {
  type FastifyBaseLogger,
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import rateLimit from "@fastify/rate-limit";
import type { Keypair } from "@stellar/stellar-sdk";
import type { VerifyOptions } from "./attest/verify.js";
import { createClientIpResolver } from "./clientIp.js";
import type { Config } from "./config.js";
import { addCorsHook } from "./cors.js";
import { RelayerError, isRelayerError } from "./errors.js";
import { InFlightRequests, hashBody, idempotencyMismatch } from "./idempotency.js";
import { type Job, type TaskJournal, encodePayload, fromStoredError, inFlightError } from "./journal/store.js";
import type { Logger } from "./logger.js";
import { ClientPseudonyms } from "./pseudonym.js";
import { OperatorAuth, operatorAudience } from "./operator/auth.js";
import { makeLimits, RateLimiter, type LimitHandle, type Limits } from "./rateLimit.js";
import { registerCredentialRoutes } from "./routes/credentials.js";
import { registerEnvelopeRoute } from "./routes/envelopes.js";
import { registerEventRoutes } from "./routes/events.js";
import { registerFaucetRoute } from "./routes/faucet.js";
import { registerHealthRoute } from "./routes/health.js";
import { registerInviteRoutes } from "./routes/invites.js";
import { registerMerchantOperatorRoutes } from "./routes/merchants.js";
import { registerMetricRoutes } from "./routes/metrics.js";
import { registerMintResidentRoute } from "./routes/mintResident.js";
import { registerOperatorRoutes } from "./routes/operator.js";
import { registerReceiptRoute } from "./routes/pockets.js";
import { registerRegisterMerchantRoute } from "./routes/registerMerchant.js";
import { registerTerritoryRoutes } from "./routes/territories.js";
import { registerVaultRoutes } from "./routes/vault.js";
import { memoryState, type RelayerState } from "./state.js";
import type { ServiceHooks, StellarService } from "./types.js";

declare module "fastify" {
  interface FastifyRequest {
    /**
     * Seudónimo del día de la IP del cliente. Es lo único de la IP que sale de
     * la capa HTTP: clave de los cupos por IP y campo `client` de los logs.
     */
    readonly clientKey: string;
  }
}

export const BODY_LIMIT_BYTES = 8192;
export const IDEMPOTENCY_HEADER = "idempotency-key";
export const IDEMPOTENCY_KEY_MAX_CHARS = 64;
/** Aviso (una vez por proceso) de que llegó la cabecera de IP desde un salto que no es de confianza. */
export const IGNORED_IP_HEADER_WARNING =
  "llegó la cabecera de IP del cliente desde una conexión que no está en TRUSTED_PROXY_CIDRS: se ignora y vale la dirección de la conexión. Si todas las peticiones pasan por tu proxy, revisa TRUSTED_PROXY_CIDRS: mientras esté mal, todos los clientes comparten cupo";

export interface AppDeps {
  config: Config;
  service: StellarService;
  logger: Logger;
  /**
   * Dónde se guardan los cupos y las sales del seudónimo. El servidor pasa el
   * de la base de datos (`sqliteState`). Sin él, todo vive en memoria y se
   * pierde con el proceso: es para tests.
   */
  state?: RelayerState | undefined;
  /** Reloj inyectable (milisegundos Unix) para los cupos y el seudónimo. */
  now?: (() => number) | undefined;
  /** La llave que firma los recibos del pago diferido (`RECEIPT_SIGNING_SECRET`). Sin ella, su ruta no existe. */
  receiptKeypair?: Keypair | undefined;
  /** De dónde sale la lista de revocación y en qué raíces se confía. Solo para los tests: por defecto, lo de Google. */
  attestation?: Pick<VerifyOptions, "fetch" | "roots"> | undefined;
}

export interface RelayOptions<T> {
  /** Ámbito de la idempotencia (= nombre de la ruta). También es el tipo de la tarea en el diario. */
  scope: string;
  /** La entrada ya validada: lo que se guarda de la tarea. Nunca un código ni un secreto. */
  payload: unknown;
  /**
   * Cupos que la request debe respetar; se consumen todos en `afterPreflight`,
   * en la misma unidad que registra la tarea.
   * Si hay varios agotados, el 429 nombra el primero de la lista: las rutas
   * ponen el diario global antes que el de la IP (si no queda cupo para nadie,
   * el mensaje no debe sugerir que cambiar de red lo arregla).
   */
  limits: LimitHandle[];
  /** Llamada al servicio con los hooks ya montados. */
  run: (hooks: ServiceHooks) => Promise<T>;
  /**
   * Llave de idempotencia que pone la propia ruta. Con ella la cabecera
   * `idempotency-key` no se lee, y la huella de la petición sale de `payload` y
   * no del cuerpo: es para una ruta cuyo cuerpo trae algo que no debe dejar
   * rastro (el canje, que recibe el código de invitación).
   *
   * `null`: la petición no tiene llave, aunque traiga la cabecera, que tampoco
   * se lee. Cada petición es su propia tarea, y la huella sale de `payload`.
   */
  idempotencyKey?: string | null | undefined;
  /**
   * Corre dentro de la unidad que consume los cupos y registra la tarea, justo
   * después de registrarla. Lo que escriba queda o no queda junto con ella, y
   * si lanza no queda nada: ni tarea ni cupo consumido.
   */
  onAccepted?: ((jobId: number) => void) | undefined;
}

/** Lo que cada módulo de rutas recibe por closure (sin decorar la instancia). */
export interface RouteContext {
  config: Config;
  service: StellarService;
  limits: Limits;
  /** Diario de tareas y resto del estado durable. */
  state: RelayerState;
  /** Quién puede firmar una petición de operador, para este despliegue. */
  operatorAuth: OperatorAuth;
  /** El reloj de la app (milisegundos Unix). */
  now: () => number;
  /** Flujo común de los POST (ver cabecera del archivo). */
  relay<T>(req: FastifyRequest, opts: RelayOptions<T>): Promise<T>;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, service } = deps;
  const now = deps.now ?? Date.now;
  const state = deps.state ?? memoryState({ now });

  const app: FastifyInstance = Fastify({
    /* Fastify 5: `loggerInstance` recibe un pino ya creado (con el redact
     * de logger.ts); `logger` solo acepta opciones. */
    loggerInstance: deps.logger as FastifyBaseLogger,
    bodyLimit: BODY_LIMIT_BYTES,
    /* Fastify añade sola una ruta HEAD por cada GET. Aquí nada las pide (los
     * health checks piden GET), y en las rutas del operador cada una sería una
     * operación firmada más que nadie documentó: se apagan. Un HEAD responde
     * 404, como cualquier ruta que no existe. La excepción son las lecturas
     * públicas con CORS del esquema 2, que la piden una a una (src/cors.ts). */
    exposeHeadRoutes: false,
    /* Lo que el router rechaza sin llegar a una ruta (una URL que no se puede
     * decodificar) no pasa por ningún hook ni por el setErrorHandler. Sin esto
     * lo contesta Fastify por su cuenta: con otro cuerpo, sin línea de log y
     * sin contar en el cupo por IP. */
    frameworkErrors: (error, req, reply) => {
      // Último recurso: una promesa rechazada sin dueño tumbaría el proceso.
      rejectUnrouted(error, req as unknown as FastifyRequest, reply as unknown as FastifyReply).catch(() => reply.raw.destroy());
    },
    /* Sin `trustProxy`: Fastify no interpreta `X-Forwarded-*`. La IP del
     * cliente la resuelve `createClientIpResolver` con la configuración
     * explícita de `config.clientIp`, y nada más lee `req.ip`. */
    /* El log de cada request queda ACTIVADO (es el default). No se pasa
     * `disableRequestLogging: false` porque Fastify 5.12 lo marca deprecado
     * (FSTDEP023) y ensucia los logs con un aviso por instancia. */
  });

  /* `req.clientKey`: el seudónimo del día de la IP del cliente. Se calcula la
   * primera vez que alguien lo pide (el log de la petición entrante, que va
   * antes que cualquier hook) y se guarda por petición. La IP en claro no sale
   * de esta función. */
  let warnedIgnoredHeader = false;
  const resolveIp = createClientIpResolver(config.clientIp, () => {
    if (warnedIgnoredHeader) return;
    warnedIgnoredHeader = true;
    deps.logger.warn({ header: config.clientIp.header }, IGNORED_IP_HEADER_WARNING);
  });
  const pseudonyms = new ClientPseudonyms(state.salts, now);
  const clientKeys = new WeakMap<object, string>();
  /* Aparte del decorador porque `rejectUnrouted` recibe la petición básica de
   * Fastify, que no lleva `clientKey`. */
  const clientKeyOf = (req: FastifyRequest): string => {
    let key = clientKeys.get(req.raw);
    if (key === undefined) {
      key = pseudonyms.of(resolveIp(req));
      clientKeys.set(req.raw, key);
    }
    return key;
  };
  app.decorateRequest("clientKey", {
    getter(this: FastifyRequest): string {
      return clientKeyOf(this);
    },
  });

  /* Capa por IP y minuto, con la misma clave. Se queda en memoria: su ventana
   * dura menos que un reinicio. El plugin LANZA lo que devuelva
   * errorResponseBuilder, así que devolvemos un RelayerError y el
   * setErrorHandler lo serializa como cualquier otro.
   *
   * `global: false`: el plugin no engancha nada por su cuenta. En modo global
   * pone el limitador en cada ruta, pero no en el handler del 404, y colgarlo
   * ahí como `preHandler` deja sin contar todo lo que Fastify rechaza antes de
   * llegar a él. Se cuenta en un solo sitio, `countPerIp`, aquí abajo. */
  await app.register(rateLimit, {
    global: false,
    max: config.rates.perIpPerMinute,
    timeWindow: "1 minute",
    keyGenerator: clientKeyOf,
    addHeaders: {
      "x-ratelimit-limit": true,
      "x-ratelimit-remaining": true,
      "x-ratelimit-reset": true,
      "retry-after": true,
    },
    errorResponseBuilder: (_req, ctx) =>
      new RelayerError("RATE_LIMITED", "Demasiadas requests desde esta IP. Reintenta en un momento.", {
        retryAfterSeconds: Math.max(1, Math.ceil(ctx.ttl / 1000)),
      }),
  });

  /* El cupo por IP y minuto se cuenta UNA vez por petición y antes de que nada
   * pueda rechazarla: en `onRequest` y a nivel de la instancia. Por ahí pasa
   * todo lo que el router despacha, tenga ruta o no (el contexto del 404
   * hereda los hooks de la instancia), y pasa antes de mirar el método y de
   * leer el cuerpo. Un JSON roto, un cuerpo demasiado grande o un `QUERY` sin
   * Content-Type hacia una ruta que no existe se rechazan con la petición ya
   * contada. Lo que ni siquiera se despacha lo cuenta `rejectUnrouted`.
   *
   * Antes va el de CORS (src/cors.ts): una lectura pública rechazada por el
   * limitador también sale con su `Access-Control-Allow-Origin`. */
  addCorsHook(app);
  const countPerIp = app.rateLimit();
  app.addHook("onRequest", countPerIp);

  /* Un `Expect` que no es `100-continue`: sin esto, Node lo contesta él solo
   * con un 417 vacío y no le entrega la petición a la app, así que no contaría
   * en el cupo ni dejaría línea de log, y por una misma conexión se podría
   * repetir sin límite. Se atiende como cualquier otra petición, sin esa
   * expectativa: el 417 es opcional (RFC 9110, 10.1.1). */
  app.server.on("checkExpectation", (req, res) => app.routing(req, res));

  /* Lo que el router rechaza sin llegar a una ruta: una URL que no se puede
   * decodificar (`FST_ERR_BAD_URL`) o un parámetro de ruta de más de 100
   * caracteres (`FST_ERR_MAX_PARAM_LENGTH`). Fastify manda aquí también una
   * restricción asíncrona que falla, pero ninguna ruta de esta app tiene
   * restricciones (saldría como INTERNAL). La petición que llega aquí es la
   * básica de Fastify, sin hooks y sin `clientKey`, y su "incoming request"
   * sale sin seudónimo. Se hace a mano lo que en las demás hace el ciclo de
   * vida: contar en el cupo por IP, responder con el envelope y dejar una
   * línea con el seudónimo y el resultado (con la misma forma de `req` y de
   * `res` que las demás líneas). Del error solo se escribe el código: su
   * mensaje repite la URL que mandó el cliente. */
  async function rejectUnrouted(error: FastifyError, req: FastifyRequest, reply: FastifyReply): Promise<void> {
    let client: string | undefined;
    let failure: RelayerError;
    try {
      client = clientKeyOf(req);
      await countPerIp.call(app, req, reply);
      const status = error.statusCode ?? 500;
      if (status < 400 || status > 499) throw new Error(`el router falló sin que la petición tenga la culpa (${error.code})`);
      const message = error.code === "FST_ERR_BAD_URL" ? "URL inválida: no se puede decodificar." : "URL inválida.";
      failure = new RelayerError("VALIDATION_ERROR", message, { fastifyCode: error.code });
    } catch (e) {
      if (isRelayerError(e)) {
        failure = e;
      } else {
        req.log.error({ err: e, fastifyCode: error.code }, "error no controlado en la request");
        failure = new RelayerError("INTERNAL", "Error interno del relayer.");
      }
    }
    sendRelayerError(reply, failure);
    /* `req` va como lo espera el serializador (src/logger.ts): el método y el
     * seudónimo; sin ruta, porque ninguna la atendió. */
    req.log.info(
      { req: { method: req.method, clientKey: client }, res: reply, fastifyCode: error.code },
      "petición rechazada sin llegar a una ruta",
    );
  }

  const limits = makeLimits(config, new RateLimiter({ store: state.quotas, now }));
  const relayDeps: RelayDeps = { state, service, inFlight: new InFlightRequests(), ttlMs: config.idempotencyTtlMs };
  /* La audiencia ata cada petición firmada del operador a este despliegue: su
   * red y la cuenta firmante (el admin en v1, el operador en v2). */
  const operatorAuth = new OperatorAuth({
    keys: state.operatorKeys,
    audience: operatorAudience(config.network, config.signerAccount),
    now,
  });
  const ctx: RouteContext = {
    config,
    service,
    limits,
    state,
    operatorAuth,
    now,
    relay: (req, opts) => relay(relayDeps, req, opts),
  };

  app.setErrorHandler((err: unknown, req, reply) => {
    if (isRelayerError(err)) return sendRelayerError(reply, err);

    const fe = err as { code?: unknown; statusCode?: unknown; message?: unknown } | null;
    const status = typeof fe?.statusCode === "number" ? fe.statusCode : 500;
    const fastifyCode = typeof fe?.code === "string" ? fe.code : "unknown";

    if (status === 413) {
      /* Cada ruta tiene su tope (las del operador, uno mayor). */
      const limit = req.routeOptions.bodyLimit ?? BODY_LIMIT_BYTES;
      return sendRelayerError(reply, new RelayerError("PAYLOAD_TOO_LARGE", `El body supera el máximo de ${limit} bytes.`));
    }
    if (status === 415) {
      return sendRelayerError(
        reply,
        new RelayerError("VALIDATION_ERROR", "Content-Type no soportado: envía application/json.", { fastifyCode }),
      );
    }
    if (status === 400) {
      /* FST_ERR_CTP_INVALID_JSON_BODY, FST_ERR_CTP_EMPTY_JSON_BODY, … */
      return sendRelayerError(
        reply,
        new RelayerError("VALIDATION_ERROR", "Body inválido: se esperaba JSON bien formado.", { fastifyCode }),
      );
    }
    if (status === 429) {
      return sendRelayerError(
        reply,
        new RelayerError("RATE_LIMITED", "Demasiadas requests. Reintenta en un momento.", { retryAfterSeconds: 60 }),
      );
    }
    /* Resto: 500 con mensaje genérico; el detalle (stack incluido) va al log. */
    req.log.error({ err, fastifyCode }, "error no controlado en la request");
    return sendRelayerError(reply, new RelayerError("INTERNAL", "Error interno del relayer."));
  });

  /* Cada 404 cuenta en el mismo cubo por IP que el resto de rutas: el hook
   * `onRequest` de la instancia (`countPerIp`) corre también en este handler. */
  app.setNotFoundHandler((req, reply) =>
    sendRelayerError(reply, new RelayerError("NOT_FOUND", "Ruta no encontrada.", { method: req.method })),
  );

  registerHealthRoute(app, ctx);
  registerEventRoutes(app, ctx);
  registerMetricRoutes(app, ctx);
  registerRegisterMerchantRoute(app, ctx);
  registerMintResidentRoute(app, ctx);
  registerInviteRoutes(app, ctx);
  registerFaucetRoute(app, ctx);
  registerVaultRoutes(app, ctx);
  await app.register(async (scope) => registerOperatorRoutes(scope, ctx));
  /* El Pool de v1 no tiene territorios: con el esquema 1 la ruta no existe y
   * responde el 404 de cualquier ruta que no existe, sin mirar la firma. */
  if (config.deploymentsSchema === 2) await app.register(async (scope) => registerTerritoryRoutes(scope, ctx));
  /* La baja de comercios que pide el operador (R3), con su propio contexto
   * firmado: tampoco existe con el esquema 1. */
  if (config.deploymentsSchema === 2) await app.register(async (scope) => registerMerchantOperatorRoutes(scope, ctx));
  /* Governance de v1 no puede retirar una credencial: lo mismo con la revocación. */
  if (config.deploymentsSchema === 2) await app.register(async (scope) => registerCredentialRoutes(scope, ctx));
  /* El pago diferido: con el contrato `pocket` se cobran sobres, y con una llave que los firme, además, se dan recibos. */
  if (config.pocket !== undefined) {
    const { contract, app: allowed } = config.pocket;
    registerEnvelopeRoute(app, ctx, contract);
    if (deps.receiptKeypair !== undefined) {
      registerReceiptRoute(app, ctx, { contract, app: allowed, signer: deps.receiptKeypair, attestation: deps.attestation });
    }
  }

  return app;
}

/** Serializa un RelayerError con su HTTP status (+ Retry-After en los 429). */
export function sendRelayerError(reply: FastifyReply, err: RelayerError): FastifyReply {
  if (err.code === "RATE_LIMITED") {
    const seconds = err.details?.retryAfterSeconds;
    if (typeof seconds === "number") reply.header("retry-after", String(seconds));
  }
  return reply.status(err.http).send(err.toBody());
}

export function rateLimited(handle: Pick<LimitHandle, "name">, retryAfterMs: number): RelayerError {
  const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return new RelayerError(
    "RATE_LIMITED",
    `Cupo agotado (${handle.name}). Reintenta en ${retryAfterSeconds} s.`,
    { limit: handle.name, retryAfterSeconds },
  );
}

/** Lee `idempotency-key`; undefined si no viene; 400 si excede el máximo. */
function idempotencyKeyOf(req: FastifyRequest): string | undefined {
  const raw = req.headers[IDEMPOTENCY_HEADER];
  const key = Array.isArray(raw) ? raw[0] : raw;
  if (key === undefined || key.length === 0) return undefined;
  if (key.length > IDEMPOTENCY_KEY_MAX_CHARS) {
    throw new RelayerError(
      "VALIDATION_ERROR",
      `La cabecera ${IDEMPOTENCY_HEADER} debe tener como máximo ${IDEMPOTENCY_KEY_MAX_CHARS} caracteres.`,
    );
  }
  return key;
}

interface RelayDeps {
  state: RelayerState;
  service: StellarService;
  /** Peticiones con llave que están en curso en este proceso. */
  inFlight: InFlightRequests;
  /** Cuánto responde una tarea terminada por su llave (`IDEMPOTENCY_TTL_MS`). */
  ttlMs: number;
}

/** El diario dice algo que no cuadra (una tarea cerrada sin su error, por ejemplo). No debería pasar. */
function stillOpen(): RelayerError {
  return new RelayerError(
    "TX_TIMEOUT",
    "La operación sigue en curso. Reintenta en unos segundos con la misma idempotency-key.",
    { txHash: null },
  );
}

/** La tarea quedó abierta sin nadie que la corra y sin ningún sobre pendiente: de ella no salió nada. */
function neverSent(): RelayerError {
  return new RelayerError(
    "TX_TIMEOUT",
    "La operación no llegó a completarse y no dejó ninguna transacción en vuelo. Puedes reintentar con la misma idempotency-key.",
    { txHash: null },
  );
}

async function relay<T>(deps: RelayDeps, req: FastifyRequest, opts: RelayOptions<T>): Promise<T> {
  const { state, service } = deps;
  /* Las líneas que nombran la tarea de una transacción que puede aplicarse van sin
   * el id de la petición, que lleva al seudónimo de quien la hizo. */
  const { log } = req.server;
  const journal = state.journal;
  const key = opts.idempotencyKey === null ? undefined : (opts.idempotencyKey ?? idempotencyKeyOf(req));
  const requestHash = hashBody(opts.idempotencyKey === undefined ? req.body : opts.payload);

  const execute = async (): Promise<T> => {
    /* 429 temprano: sin tocar la red y sin consumir. */
    for (const handle of opts.limits) {
      const decision = handle.check();
      if (!decision.allowed) throw rateLimited(handle, decision.retryAfterMs);
    }

    let jobId: number | undefined;
    let attempts: TaskJournal | undefined;
    let result: T;
    try {
      result = await opts.run({
        afterPreflight: (task) => {
          /* Todo o nada, en una sola unidad (una transacción, con la base): se
           * re-chequean todos los cupos antes de consumir ninguno, se consumen
           * y se registra la tarea. Si algo falla a medias no queda nada. */
          const id = state.atomic(() => {
            for (const handle of opts.limits) {
              const decision = handle.check();
              if (!decision.allowed) throw rateLimited(handle, decision.retryAfterMs);
            }
            for (const handle of opts.limits) {
              const decision = handle.consume();
              if (!decision.allowed) throw rateLimited(handle, decision.retryAfterMs);
            }
            const accepted = journal.accept({
              kind: opts.scope,
              scope: opts.scope,
              idempotencyKey: key,
              requestHash,
              payload: encodePayload(opts.payload, task?.resultExtras),
              ttlMs: deps.ttlMs,
            });
            opts.onAccepted?.(accepted);
            return accepted;
          });
          jobId = id;
          attempts = journal.forJob(id);
          return attempts;
        },
      });
    } catch (e) {
      /* La petición termina aquí, pero su trabajo puede seguir: si la cola la
       * dio por perdida (JOB_TIMEOUT_MS), continúa en segundo plano sin que
       * nadie lo espere. Desde ahora no puede firmar nada más por esta tarea,
       * y de lo que avise solo cuenta lo que es un hecho de la cadena. */
      attempts?.release();
      /* Sin tarea registrada (un 4xx de preflight, un 429, la cola llena) no
       * hay nada que cerrar. Con tarea: si falló de forma definitiva se cierra
       * y su llave queda libre; si dejó un sobre sin resultado sigue en vuelo,
       * y lo que se responde es eso, diga lo que diga el error original. */
      if (jobId === undefined || journal.fail(jobId, e)) throw e;
      const pending = journal.pendingAttempt();
      log.warn(
        { jobId, txHash: pending?.txHash, code: isRelayerError(e) ? e.code : "INTERNAL" },
        "la tarea sigue en vuelo: su sobre todavía puede aplicarse",
      );
      throw pending === undefined ? stillOpen() : inFlightError(pending.txHash);
    }
    if (jobId !== undefined) journal.succeed(jobId, result);
    return result;
  };

  /** Responde por una tarea que ya consta en el diario, sin ejecutar nada. */
  const replay = async (known: Job): Promise<T> => {
    let job = known;
    if (job.state === "accepted" || job.state === "in_flight") {
      /* Quedó abierta y en este proceso ya no la corre nadie: lo que pasó con
       * su sobre lo sabe la red. */
      try {
        await service.settlePending?.();
      } catch (e) {
        log.warn({ jobId: job.id, err: e }, "no se pudo resolver ahora el sobre pendiente");
      }
      job = journal.get(job.id) ?? job;
    }
    switch (job.state) {
      case "succeeded":
        return JSON.parse(job.result ?? "null") as T;
      case "failed":
      case "aborted":
      case "needs_review":
        throw job.error === null ? stillOpen() : fromStoredError(job.error);
      default: {
        const pending = journal.pendingAttempt();
        if (pending?.jobId === job.id) throw inFlightError(pending.txHash);
        /* Abierta, sin sobre pendiente y sin nadie que la corra en este proceso
         * (si alguien la corriera, esta petición estaría esperando su promesa):
         * su petición terminó y no se pudo cerrar la tarea, por ejemplo porque
         * otra conexión tenía la base ocupada. Nada suyo está en vuelo ni se
         * aplicó —un sobre aplicado cierra su tarea en la misma transacción—
         * y lo que quede corriendo de ella ya no puede firmar. Se cierra ahora
         * y su llave queda libre: si no, quedaría tomada hasta el reinicio. */
        const e = neverSent();
        journal.fail(job.id, e);
        req.log.warn({ jobId: job.id }, "la tarea había quedado abierta sin nada en vuelo: se cierra y su llave queda libre");
        throw e;
      }
    }
  };

  if (key === undefined) return execute();
  /* Lo que sigue corre de forma síncrona hasta el primer `await`: entre mirar
   * si la llave ya tiene tarea y empezar a ejecutar no se cuela otra petición. */
  return deps.inFlight.run(opts.scope, key, requestHash, async () => {
    const known = journal.findByKey(opts.scope, key);
    if (known === undefined) return execute();
    if (known.requestHash !== requestHash) throw idempotencyMismatch(key);
    return replay(known);
  });
}
