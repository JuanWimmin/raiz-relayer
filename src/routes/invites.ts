/**
 * POST /v1/invites/redeem → una credencial de residente a cambio de un código
 * de invitación. Cuerpo: `{ code, address }`. El territorio sale de la
 * invitación, no de la petición.
 *
 * El código es al portador: quien lo tiene elige la dirección que recibe la
 * credencial. Aquí no se comprueba que quien llama controle esa dirección.
 *
 * Pasos, en este orden:
 *  1. Forma y símbolo de control. Si falla, 400 `INVITE_MALFORMED` sin tocar la
 *     base: un error de tecleo no gasta nada.
 *  2. Límite de canjes rechazados por IP y hora. Los que salen bien no cuentan.
 *  3. Se busca por su hash. Según cómo esté: 404 `INVITE_NOT_FOUND`, 410
 *     `INVITE_REVOKED`, 410 `INVITE_EXPIRED`, 410 `INVITE_ISSUER_RETIRED`, 409
 *     `INVITE_ALREADY_REDEEMED` (lo canjeó otra dirección) o 409
 *     `INVITE_IN_USE` (otra dirección lo está canjeando; reintentable).
 *  4. El mismo código con la misma dirección de un canje en curso o terminado
 *     recibe el resultado de ese canje: el par (código, dirección) es su propia
 *     llave de idempotencia, y la cabecera `idempotency-key` no se lee.
 *  5. Lectura previa (en el servicio): si la dirección ya es residente, 409
 *     `ALREADY_RESIDENT` y el código no se gasta.
 *  6. En una sola transacción: cupo global del día, reserva del código con una
 *     sentencia condicional y registro de la tarea. Después, `mint_resident`
 *     por la cola.
 *  7. Si se aplica, el código queda canjeado con su transacción. Si falla de
 *     forma definitiva, vuelve a quedar libre. Si no se pudo saber, sigue
 *     reservado hasta que quien opera cierre la tarea. Lo anota el almacén de
 *     invitaciones, suscrito al diario (src/invites/store.ts).
 *
 * Qué cuenta como canje rechazado (paso 2): todo rechazo del paso 3, es decir,
 * todo lo que se rechaza por el estado del CÓDIGO. No cuentan un código mal
 * formado (no dice nada de ningún código real), `ALREADY_RESIDENT` (el problema
 * es la dirección), ni un fallo de la red o de un cupo.
 *
 * El código no se guarda, no se escribe en ningún log y no sale de este
 * archivo: de aquí en adelante solo viaja su hash, y de la tarea se guardan el
 * id de la invitación y la dirección.
 *
 * Si este relayer no ha tenido nunca una llave de operador para invitaciones,
 * la ruta responde 404, como si no existiera.
 */
import type { FastifyInstance } from "fastify";
import { type RouteContext, rateLimited } from "../app.js";
import { RelayerError } from "../errors.js";
import { hashInviteCode, normalizeInviteCode } from "../invites/code.js";
import { InviteRejected, REDEEM_JOB_KIND } from "../invites/store.js";
import { OPERATOR_PURPOSE_INVITES } from "../operator/keys.js";
import { parseBody, redeemInviteBody } from "../schemas.js";

export const INVITE_MALFORMED_MESSAGE =
  "El código de invitación no tiene la forma esperada: son 20 letras y números, en cuatro grupos de cinco. Revisa que esté completo y bien escrito.";

export function registerInviteRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { state, limits, service } = ctx;
  const invites = state.invites;

  app.post("/v1/invites/redeem", async (req) => {
    if (!state.operatorKeys.hasAny(OPERATOR_PURPOSE_INVITES)) {
      throw new RelayerError("NOT_FOUND", "Ruta no encontrada.", { method: req.method });
    }
    const input = parseBody(redeemInviteBody, req.body);
    const { address } = input;

    const code = normalizeInviteCode(input.code);
    if (code === undefined) {
      invites.unaudited.malformed += 1;
      throw new RelayerError("INVITE_MALFORMED", INVITE_MALFORMED_MESSAGE);
    }

    const failures = limits.redeemFailuresPerIp(req.clientKey);
    const budget = failures.check();
    if (!budget.allowed) throw rateLimited(failures, budget.retryAfterMs);

    try {
      const invite = invites.findByHash(hashInviteCode(code));
      if (invite === undefined) throw new InviteRejected("INVITE_NOT_FOUND", null);
      const why = invites.rejection(invite, address);
      if (why !== undefined) throw why;

      /* Ya la canjeó esta misma dirección: la invitación guarda el resultado, y
       * responde por él aunque su tarea ya se haya borrado del diario. */
      if (invite.status === "redeemed") {
        return { ok: true, txHash: invite.txHash, ledger: invite.ledger, territoryId: invite.territoryId };
      }

      /* Libre, o reservada por esta misma dirección. En el segundo caso `relay`
       * encuentra la tarea por su llave y responde por ella sin ejecutar nada. */
      const result = await ctx.relay(req, {
        scope: REDEEM_JOB_KIND,
        idempotencyKey: `${invite.id}:${address}`,
        payload: { inviteId: invite.id, address },
        limits: [limits.mintDaily()],
        onAccepted: (jobId) => invites.reserve(invite.id, jobId, address, req.id),
        run: (hooks) => service.mintResident({ address, barrioId: invite.territoryId }, hooks),
      });
      return { ok: true, txHash: result.txHash, ledger: result.ledger, territoryId: invite.territoryId };
    } catch (e) {
      if (e instanceof InviteRejected) {
        /* Fuera de la unidad que se deshizo al rechazar: esto sí queda. */
        state.atomic(() => {
          failures.consume();
          invites.noteRejection(e, req.id);
        });
      }
      throw e;
    }
  });
}
