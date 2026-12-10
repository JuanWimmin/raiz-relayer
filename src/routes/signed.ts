/**
 * Lo común de las rutas firmadas por el operador (src/operator/auth.ts): las
 * de invitaciones (src/routes/operator.ts), las de registro
 * (src/routes/territories.ts y src/routes/merchants.ts) y la de credenciales
 * (src/routes/credentials.ts). Cada módulo de rutas se registra en un contexto
 * propio de Fastify y lo monta con `mountSignedContext`, que deja en él:
 *
 *  - el cuerpo en bytes: aquí no se interpreta al llegar. La firma cubre los
 *    bytes EXACTOS del cuerpo, así que se conservan tal cual, se verifica la
 *    firma y solo después se leen como JSON (`jsonBody`). Y vale solo para
 *    ellos, en cualquier método: una consulta (GET) que llega con cuerpo, que
 *    Fastify no lee, se rechaza con el mismo 401;
 *  - la firma, verificada antes de cualquier handler para UN propósito de
 *    llave (`purpose`): una llave de otro propósito no sirve en ese contexto,
 *    ni una de este en otro;
 *  - el rechazo: siempre 401 `OPERATOR_UNAUTHORIZED` con el mismo mensaje. El
 *    motivo queda en el log y, si la petición nombra una llave que consta, en
 *    la auditoría, con un tope por llave y hora para que desde fuera no se
 *    pueda inflar.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { RouteContext } from "../app.js";
import { RelayerError } from "../errors.js";

/** Tope del cuerpo en las rutas del operador: un lote de 500 hashes ocupa unos 34 KB. */
export const OPERATOR_BODY_LIMIT_BYTES = 64 * 1024;
export const OPERATOR_UNAUTHORIZED_MESSAGE = "Petición de operador no autorizada.";

const NO_BODY = new Uint8Array();

/**
 * Los bytes del cuerpo que llegaron: los que la firma tiene que cubrir. Si la
 * petición anuncia un cuerpo (`Transfer-Encoding`, o un `Content-Length` que no
 * es cero) y Fastify no lo leyó —no lee el de un GET—, devuelve `null` y la
 * firma no vale: así una petición firmada para el cuerpo vacío no pasa con otro
 * cuerpo pegado. Es la misma condición con la que Fastify decide que un POST no
 * trae cuerpo.
 */
function receivedBody(req: FastifyRequest): Uint8Array | null {
  if (Buffer.isBuffer(req.body)) return req.body;
  const length = req.headers["content-length"];
  const announced = req.headers["transfer-encoding"] !== undefined || (length !== undefined && length !== "0");
  return announced ? null : NO_BODY;
}

/** El cuerpo ya autenticado, como JSON. */
export function jsonBody(req: FastifyRequest): unknown {
  const invalid = (): RelayerError => new RelayerError("VALIDATION_ERROR", "Body inválido: se esperaba JSON bien formado.");
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw invalid();
  try {
    return JSON.parse(req.body.toString("utf8")) as unknown;
  } catch {
    throw invalid();
  }
}

/** Lo que un módulo de rutas firmadas usa en sus handlers. */
export interface SignedContext {
  /** La llave que firmó la petición. Sin ella no se llega a ningún handler. */
  keyOf(req: FastifyRequest): string;
  /** El cuerpo ya autenticado, como JSON. */
  jsonBody(req: FastifyRequest): unknown;
}

/**
 * Monta en `scope` (un contexto propio de Fastify, el de un módulo de rutas)
 * el cuerpo en bytes y la verificación de la firma para las llaves de
 * propósito `purpose`. Lo que se registre después en `scope` queda detrás.
 */
export function mountSignedContext(scope: FastifyInstance, ctx: RouteContext, purpose: string): SignedContext {
  const { state, limits, operatorAuth } = ctx;
  const signedBy = new WeakMap<FastifyRequest, string>();

  /* Venga con el Content-Type que venga, el cuerpo se queda en bytes. */
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: OPERATOR_BODY_LIMIT_BYTES }, (_req, body, done) => {
    done(null, body);
  });

  scope.addHook("preHandler", async (req) => {
    const result = operatorAuth.verify({ method: req.method, path: req.url, headers: req.headers, body: receivedBody(req) }, purpose);
    if (result.ok) {
      signedBy.set(req, result.keyId);
      return;
    }
    /* `keyId` solo viene si es una llave que consta: lo que mandó el cliente no se copia al log. */
    req.log.warn({ reason: result.reason, keyId: result.keyId }, "petición de operador rechazada");
    const keyId = result.keyId;
    if (keyId !== null) {
      const audited = limits.operatorRejectionsAudited(keyId);
      state.atomic(() => {
        if (!audited.consume().allowed) return;
        state.audit.append({
          kind: "operator.rejected",
          actor: "client",
          subject: `key:${keyId}`,
          requestId: req.id,
          detail: { reason: result.reason, method: req.method, route: req.routeOptions.url ?? null },
        });
      });
    }
    throw new RelayerError("OPERATOR_UNAUTHORIZED", OPERATOR_UNAUTHORIZED_MESSAGE);
  });

  return {
    keyOf: (req) => {
      const keyId = signedBy.get(req);
      if (keyId === undefined) throw new RelayerError("OPERATOR_UNAUTHORIZED", OPERATOR_UNAUTHORIZED_MESSAGE);
      return keyId;
    },
    jsonBody,
  };
}
