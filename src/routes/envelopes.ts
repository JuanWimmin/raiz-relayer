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
 * Si está pagado, si la llave pagó otro o si venció lo dice siempre el bolsillo,
 * nunca un error del envío. Otra cuenta puede cobrar la llave mientras el envío
 * de aquí va de camino: el de aquí falla, cuesta una comisión y su fallo queda
 * en el diario, pero lo que se responde sale de leer el bolsillo otra vez. Si el
 * sobre que se pagó es este, la respuesta es que está pagado, con `txHash` y
 * `ledger` a `null`: la transacción es de otro.
 *
 * El bolsillo, el digest y el comercio no se escriben en el log, que lleva el
 * seudónimo de quien pide. Queda el hash de la transacción, sin decir de qué
 * petición es: en un explorador lleva a los tres.
 */
import type { FastifyInstance } from "fastify";
import { type RouteContext, rateLimited } from "../app.js";
import { type ErrorCode, RelayerError, isRelayerError } from "../errors.js";
import { assertPayable, envelopeDigest, envelopeRejected, isPaid } from "../pockets/envelope.js";
import { REDEEM_JOB_KIND } from "../pockets/settlements.js";
import { envelopeBody, parseBody } from "../schemas.js";
import type { AttemptJournal, SubmitResult, TaskDetails } from "../types.js";

export const ENVELOPES_ROUTE = "/v1/envelopes";

/** Lo que se sabe de un pago que envió otra cuenta: que está hecho. */
const PAID_ELSEWHERE = { txHash: null, ledger: null };

/** Transacciones de una llave que pueden fallar en la cadena antes de dejar de mandarlas, en lo que recuerda el diario (`IDEMPOTENCY_TTL_MS`). */
const MAX_FAILURES = 3;

/** La lectura es de antes de la última transacción que mandó este relayer para esa llave. */
const behind = (): RelayerError =>
  new RelayerError("RPC_UNREACHABLE", "El RPC de Stellar todavía no muestra cómo quedó el bolsillo. Reintenta en unos segundos.");

/** Los errores tras los que hay que volver a leer el bolsillo: otra cuenta pudo cobrar la llave antes. */
const MAY_BE_SETTLED: ReadonlySet<ErrorCode> = new Set<ErrorCode>(["ENVELOPE_CONFLICT", "ENVELOPE_EXPIRED", "TX_FAILED", "TX_OUTCOME_UNKNOWN"]);

export function registerEnvelopeRoute(app: FastifyInstance, ctx: RouteContext, contract: string): void {
  app.post(ENVELOPES_ROUTE, async (req) => {
    const { contract: signedFor, pocketId, ...envelope } = parseBody(envelopeBody, req.body);
    const { keyIndex } = envelope;
    // No es ENVELOPE_REJECTED, que es definitivo: este sobre lo puede cobrar otro.
    if (signedFor !== contract) throw new RelayerError("POCKET_NOT_FOUND", `El sobre es de otro contrato: este relayer cobra los de ${contract}.`);
    const ref = { networkPassphrase: ctx.config.networkPassphrase, contract, pocketId: Buffer.from(pocketId, "hex") };
    const digest = envelopeDigest(ref, envelope);
    const settled = ctx.state.settlements.find(digest);
    if (settled !== undefined) return { ok: true, digest, ...settled };

    const target = { contract, pocketId, keyIndex };
    const before = await ctx.service.pocketStatus(pocketId);
    const assertCanSend = (): void => {
      const { lastLedger, failures, forgottenAt } = ctx.state.settlements.historyOf(target);
      if (before.ledger < lastLedger) throw behind();
      if (failures >= MAX_FAILURES) throw rateLimited({ name: "cobros fallidos de esa llave" }, forgottenAt - ctx.now());
    };
    // Antes de `relay`: dentro, las peticiones a la vez por un mismo sobre comparten
    // lo que le pase a la primera, y una con la firma mala haría fallar a las demás.
    assertPayable(ref, before.pocket, envelope);
    try {
      const result = await ctx.relay<SubmitResult | typeof PAID_ELSEWHERE>(req, {
        scope: REDEEM_JOB_KIND,
        idempotencyKey: digest,
        payload: target,
        limits: [],
        run: async (hooks) => {
          if (isPaid(before, keyIndex, digest)) return PAID_ELSEWHERE;
          assertCanSend();
          // Y otra vez con la transacción firmada, antes de que salga: mientras esta
          // esperaba su turno pudo entrar en un ledger la de otro sobre de la llave.
          const afterPreflight = (task?: TaskDetails): AttemptJournal | void => {
            const attempts = hooks.afterPreflight?.(task);
            if (typeof attempts !== "object") return attempts;
            const signed: AttemptJournal["signed"] = (a) => {
              assertCanSend();
              attempts.signed(a);
            };
            return { ...attempts, signed };
          };
          return ctx.service.redeemEnvelope({ pocketId, ...envelope }, { afterPreflight });
        },
      });
      return { ok: true, digest, ...result };
    } catch (e) {
      if (!isRelayerError(e) || !MAY_BE_SETTLED.has(e.code)) throw e;
      const after = await ctx.service.pocketStatus(pocketId);
      if (isPaid(after, keyIndex, digest)) return { ok: true, digest, ...PAID_ELSEWHERE };
      // Todavía se puede cobrar, según esta lectura. Si el error viene de un ledger
      // posterior, contestó un nodo del RPC que va por detrás.
      const failedIn = Number(e.details?.["ledger"] ?? 0);
      if (e.code === "ENVELOPE_CONFLICT" || e.code === "ENVELOPE_EXPIRED" || failedIn > after.ledger) throw behind();
      throw e;
    }
  });
}
