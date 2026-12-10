/**
 * Rutas del operador: emitir, consultar y revocar invitaciones.
 *
 *   POST /v1/operator/invites          { territoryId, expiresAt, codeHashes[] } → { batchId, count }
 *   GET  /v1/operator/invites          ?batchId= &issuerKeyId= &status= &after= &limit=
 *   POST /v1/operator/invites/revoke   { ids[] } | { batchId } | { issuerKeyId } | { all: true }
 *
 * Todas van firmadas con una llave del operador de propósito `invites`
 * (src/operator/auth.ts) y sin firma válida responden 401
 * `OPERATOR_UNAUTHORIZED`, siempre con el mismo mensaje. El motivo queda en el
 * log. Si la petición nombra una llave que consta, queda además en la
 * auditoría, con un tope por llave y hora para que desde fuera no se pueda
 * inflar. Todo eso lo monta src/routes/signed.ts, común a las rutas firmadas.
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
import type { FastifyInstance } from "fastify";
import type { RouteContext } from "../app.js";
import type { Invite } from "../invites/store.js";
import { OPERATOR_PURPOSE_INVITES } from "../operator/keys.js";
import { issueInvitesBody, listInvitesQuery, parseBody, parseQuery, revokeInvitesBody } from "../schemas.js";
import { OPERATOR_BODY_LIMIT_BYTES, mountSignedContext } from "./signed.js";

export { OPERATOR_BODY_LIMIT_BYTES, OPERATOR_UNAUTHORIZED_MESSAGE } from "./signed.js";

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

export function registerOperatorRoutes(scope: FastifyInstance, ctx: RouteContext): void {
  const { state, now } = ctx;
  const invites = state.invites;
  const { keyOf, jsonBody } = mountSignedContext(scope, ctx, OPERATOR_PURPOSE_INVITES);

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
