/**
 * La pasarela del pago diferido: cobra el sobre que le manda un comercio.
 *
 *   POST /v1/envelopes   { contract, pocketId, keyIndex, merchant, amount, contribute, signature }
 *     → { ok, digest, txHash, ledger }
 *
 * Recibe los campos del sobre, nunca una transacción armada por el cliente. La
 * transacción la arma el relayer y la paga su cuenta firmante. Cobrar no pide
 * permiso a nadie: vale la firma del sobre, y a quién se paga va dentro de lo
 * firmado. Así que la ruta no lleva autenticación ni más cupo que el de por IP y
 * minuto. Lo que acota el gasto es que cada llave paga una vez, y que a la
 * tercera transacción que falla en la cadena por una llave no se manda otra
 * (`MAX_FAILURES`): el comercio puede hacerla fallar sin gastar la llave, si deja
 * de poder recibir con la transacción de camino.
 *
 * Antes de enviar nada se comprueba que el sobre sea de este contrato, que el
 * bolsillo lo pueda pagar, que la firma sea de su llave y que el plazo siga
 * abierto (src/pockets/envelope.ts).
 *
 * Un sobre es su digest, y esa es la llave de su tarea en el diario: la cabecera
 * `idempotency-key` no se lee. El mismo sobre devuelve el resultado que ya
 * tenga, también cuando el diario olvidó la tarea (src/pockets/settlements.ts).
 *
 * Si está pagado, si la llave pagó otro o si venció lo dice siempre el bolsillo
 * (src/pockets/settle.ts). Si lo cobró otra cuenta, `txHash` y `ledger` van a
 * `null`: la transacción es de otro. Si lo cobró mientras la de aquí iba de
 * camino, el fallo de la de aquí queda en el diario.
 *
 * El bolsillo, el digest y el comercio no se escriben en el log, que lleva el
 * seudónimo de quien pide. Queda el hash de la transacción, sin decir de qué
 * petición es: en un explorador lleva a los tres.
 */
import type { FastifyInstance } from "fastify";
import { type RouteContext, rateLimited } from "../app.js";
import { RelayerError } from "../errors.js";
import { envelopeDigest } from "../pockets/envelope.js";
import { PAID_ELSEWHERE, type Settlement, behind, settle } from "../pockets/settle.js";
import { REDEEM_JOB_KIND } from "../pockets/settlements.js";
import { envelopeBody, parseBody } from "../schemas.js";
import type { AttemptJournal, TaskDetails } from "../types.js";

export const ENVELOPES_ROUTE = "/v1/envelopes";

/** Transacciones de una llave que pueden fallar en la cadena antes de dejar de mandarlas, en lo que recuerda el diario (`IDEMPOTENCY_TTL_MS`). */
const MAX_FAILURES = 3;

export function registerEnvelopeRoute(app: FastifyInstance, ctx: RouteContext, contract: string): void {
  app.post(ENVELOPES_ROUTE, async (req) => {
    const { contract: signedFor, pocketId, ...envelope } = parseBody(envelopeBody, req.body);
    // No es ENVELOPE_REJECTED, que es definitivo: este sobre lo puede cobrar otro.
    if (signedFor !== contract) throw new RelayerError("POCKET_NOT_FOUND", `El sobre es de otro contrato: este relayer cobra los de ${contract}.`);
    const ref = { networkPassphrase: ctx.config.networkPassphrase, contract, pocketId: Buffer.from(pocketId, "hex") };
    const digest = envelopeDigest(ref, envelope);
    const settled = ctx.state.settlements.find(digest);
    if (settled !== undefined) return { ok: true, digest, ...settled };

    const target = { contract, pocketId, keyIndex: envelope.keyIndex };
    /** Lanza si de esa llave no se puede mandar otra transacción con lo que se leyó del bolsillo en el ledger `readAt`. */
    const assertCanSend = (readAt: number): void => {
      const { lastLedger, failures, forgottenAt } = ctx.state.settlements.historyOf(target);
      if (readAt < lastLedger) throw behind();
      if (failures >= MAX_FAILURES) throw rateLimited({ name: "cobros fallidos de esa llave" }, forgottenAt - ctx.now());
    };
    const paid = await settle({
      ref,
      envelope,
      digest,
      read: () => ctx.service.pocketStatus(pocketId),
      pay: (isPaid, readAt) =>
        ctx.relay<Settlement>(req, {
          scope: REDEEM_JOB_KIND,
          idempotencyKey: digest,
          payload: target,
          limits: [],
          run: async (hooks) => {
            if (isPaid()) return PAID_ELSEWHERE;
            assertCanSend(readAt);
            // Y otra vez con la transacción firmada, antes de que salga: mientras esta
            // esperaba su turno pudo entrar en un ledger la de otro sobre de la llave.
            const afterPreflight = (task?: TaskDetails): AttemptJournal | void => {
              const attempts = hooks.afterPreflight?.(task);
              if (typeof attempts !== "object") return attempts;
              const signed: AttemptJournal["signed"] = (a) => {
                assertCanSend(readAt);
                attempts.signed(a);
              };
              return { ...attempts, signed };
            };
            return ctx.service.redeemEnvelope({ pocketId, ...envelope }, { afterPreflight });
          },
        }),
    });
    return { ok: true, digest, ...paid };
  });
}
