/**
 * Rutas del operador: emitir, consultar y revocar invitaciones.
 *
 *   POST /v1/operator/invites          { territoryId, expiresAt, codeHashes[] } → { batchId, count }
 *   GET  /v1/operator/invites          ?batchId= &issuerKeyId= &status= &after= &limit=
 *   POST /v1/operator/invites/revoke   { ids[] } | { batchId } | { issuerKeyId } | { all: true }
 *
 * Todas van firmadas con una llave del operador (src/operator/auth.ts) y sin
 * firma válida responden 401 `OPERATOR_UNAUTHORIZED`, siempre con el mismo
 * mensaje. El motivo queda en el log. Si la petición nombra una llave que
 * consta, queda además en la auditoría, con un tope por llave y hora para que
 * desde fuera no se pueda inflar.
 *
 * La emisión no recibe ni devuelve códigos: el operador los genera en su
 * máquina y sube solo sus hashes. El cuerpo es estricto: un campo de más (un
 * `codes`, por ejemplo) se rechaza. La consulta devuelve metadatos; nunca un
 * código, que el relayer no tiene, ni su hash.
 *
 * Las fechas de esta API van en segundos Unix, como `x-raiz-timestamp`.
 *
 * Este módulo se registra en un contexto propio de Fastify: aquí el cuerpo no
 * se interpreta al llegar. La firma cubre los bytes EXACTOS del cuerpo, así que
 * se conservan tal cual, se verifica la firma y solo después se leen como JSON.
 * Y vale solo para ellos, en cualquier método: una consulta (GET) que llega con
 * cuerpo, que Fastify no lee, se rechaza con el mismo 401.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { RouteContext } from "../app.js";
import { RelayerError } from "../errors.js";
import type { Invite } from "../invites/store.js";
import { OPERATOR_PURPOSE_INVITES } from "../operator/keys.js";
import { issueInvitesBody, listInvitesQuery, parseBody, parseQuery, revokeInvitesBody } from "../schemas.js";

/** Tope del cuerpo en las rutas del operador: un lote de 500 hashes ocupa unos 34 KB. */
export const OPERATOR_BODY_LIMIT_BYTES = 64 * 1024;
export const OPERATOR_UNAUTHORIZED_MESSAGE = "Petición de operador no autorizada.";

const NO_BODY = new Uint8Array();
const seconds = (ms: number | null): number | null => (ms === null ? null : Math.floor(ms / 1000));

/** Lo que el operador ve de una invitación. */
function describe(invite: Invite, now: number) {
  return {
    id: invite.id,
    batchId: invite.batchId,
    territoryId: invite.territoryId,
    issuerKeyId: invite.issuerKeyId,
    issuerActive: invite.issuerActive,
    status: invite.status,
    /** Emitida y ya vencida: no se puede canjear. */
    expired: invite.status === "issued" && invite.expiresAt <= now,
    issuedAt: seconds(invite.issuedAt),
    expiresAt: seconds(invite.expiresAt),
    residentAddress: invite.residentAddress,
    redeemedAt: seconds(invite.redeemedAt),
    txHash: invite.txHash,
    ledger: invite.ledger,
    revokedAt: seconds(invite.revokedAt),
    revokedBy: invite.revokedBy,
  };
}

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
function jsonBody(req: FastifyRequest): unknown {
  const invalid = (): RelayerError => new RelayerError("VALIDATION_ERROR", "Body inválido: se esperaba JSON bien formado.");
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw invalid();
  try {
    return JSON.parse(req.body.toString("utf8")) as unknown;
  } catch {
    throw invalid();
  }
}

export function registerOperatorRoutes(scope: FastifyInstance, ctx: RouteContext): void {
  const { state, limits, operatorAuth, now } = ctx;
  const invites = state.invites;
  const signedBy = new WeakMap<FastifyRequest, string>();

  /* Venga con el Content-Type que venga, el cuerpo se queda en bytes. */
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: OPERATOR_BODY_LIMIT_BYTES }, (_req, body, done) => {
    done(null, body);
  });

  scope.addHook("preHandler", async (req) => {
    const result = operatorAuth.verify(
      { method: req.method, path: req.url, headers: req.headers, body: receivedBody(req) },
      OPERATOR_PURPOSE_INVITES,
    );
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

  /** La llave que firmó la petición. Sin ella no se llega a ningún handler. */
  const keyOf = (req: FastifyRequest): string => {
    const keyId = signedBy.get(req);
    if (keyId === undefined) throw new RelayerError("OPERATOR_UNAUTHORIZED", OPERATOR_UNAUTHORIZED_MESSAGE);
    return keyId;
  };

  scope.post("/v1/operator/invites", { bodyLimit: OPERATOR_BODY_LIMIT_BYTES }, async (req) => {
    const issuerKeyId = keyOf(req);
    const input = parseBody(issueInvitesBody, jsonBody(req));
    const result = invites.issue({
      issuerKeyId,
      territoryId: input.territoryId,
      expiresAt: input.expiresAt * 1000,
      codeHashes: input.codeHashes.map((hex) => Buffer.from(hex, "hex")),
      requestId: req.id,
    });
    return { ok: true, batchId: result.batchId, count: result.count };
  });

  scope.get("/v1/operator/invites", async (req) => {
    keyOf(req);
    const query = parseQuery(listInvitesQuery, req.query);
    const limit = query.limit ?? 100;
    const page = invites.list({ ...query, limit });
    const at = now();
    return {
      ok: true,
      invites: page.map((invite) => describe(invite, at)),
      /* De todo lo que cumple el filtro de lote y de llave, no solo de esta página. */
      counts: invites.counts({ batchId: query.batchId, issuerKeyId: query.issuerKeyId }),
      /* Para pedir la página siguiente con `after`; `null` si esta fue la última. */
      nextAfter: page.length === limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  });

  scope.post("/v1/operator/invites/revoke", { bodyLimit: OPERATOR_BODY_LIMIT_BYTES }, async (req) => {
    const keyId = keyOf(req);
    const selector = parseBody(revokeInvitesBody, jsonBody(req));
    const result = invites.revoke(selector, { keyId, requestId: req.id });
    return {
      ok: true,
      /* Estaban libres y quedaron revocadas. */
      revoked: result.revoked.length,
      /* Tenían un canje en curso: quedan revocadas si ese canje no llega a aplicarse. */
      inFlight: result.inFlight.length,
      /* Con `ids`: las que no cambiaron (no existen, ya canjeadas o ya revocadas). */
      ...("ids" in selector ? { unchanged: result.unchanged } : {}),
    };
  });
}
