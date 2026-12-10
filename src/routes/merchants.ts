/**
 * Baja de comercios del Pool de v2, firmada por el operador (R3).
 *
 *   POST /v1/operator/merchants/deregister   { merchant } → { ok, txHash, ledger, merchant: { address } }
 *
 * Solo existe con un despliegue de esquema 2 (src/app.ts). Con el esquema 1
 * responde 404, como cualquier ruta que no existe.
 *
 * La firma es la de las rutas del operador (src/routes/signed.ts), con una
 * llave de propósito `registry`, la misma del alta de territorios: una llave
 * de invitaciones no sirve aquí. El cuerpo es estricto: un campo de más o un
 * `merchant` que no sea una dirección G… o C… dan 400 antes de tocar la red.
 *
 * Después, como cualquier operación del relayer (src/stellar/service.ts): una
 * lectura previa fuera de la cola (`get_merchant`; si el comercio no está, 404
 * MERCHANT_NOT_FOUND sin firmar nada), la tarea en el diario y
 * `Pool.deregister_merchant(caller, merchant)` por la cola, con `caller` = la
 * cuenta firmante, que es la del operador.
 *
 * La baja que pide el propio comercio no pasa por aquí ni por el relayer: la
 * firma su billetera en la app, con el comercio como `caller`.
 *
 * Idempotencia: ninguna llave. La cabecera `idempotency-key` no se lee (la
 * firma no la cubre) y cada petición es su propia tarea. No hace falta más:
 * una baja no se aplica dos veces. La segunda ve, en la lectura previa o al
 * simular su sobre, que el comercio ya no está, y responde 404
 * MERCHANT_NOT_FOUND. Tras un corte, el operador vuelve a firmar el mismo
 * cuerpo, con otro nonce: mientras el sobre de la primera pueda aplicarse, la
 * respuesta es reintentable y no se firma otro (src/journal/resolve.ts);
 * después, 404 si se aplicó (la baja ya estaba hecha) o la baja si no. Una
 * llave natural, la del comercio, no serviría: tras darlo de alta otra vez,
 * el reenvío de una baja devolvería el 200 de la anterior sin hacer nada.
 *
 * Auditoría: un evento `merchant.deregistration_accepted` por cada baja
 * aceptada, escrito en la misma transacción que registra la tarea: la llave
 * que firmó, la petición, el comercio y la tarea.
 */
import type { FastifyInstance } from "fastify";
import type { RouteContext } from "../app.js";
import { OPERATOR_PURPOSE_REGISTRY } from "../operator/keys.js";
import { deregisterMerchantBody, parseBody } from "../schemas.js";
import type { DeregisterMerchantInput } from "../types.js";
import { OPERATOR_BODY_LIMIT_BYTES, mountSignedContext } from "./signed.js";

export const MERCHANTS_DEREGISTER_ROUTE = "/v1/operator/merchants/deregister";
/** Tipo de la tarea en el diario. */
export const DEREGISTER_MERCHANT_SCOPE = "deregister-merchant";

export function registerMerchantOperatorRoutes(scope: FastifyInstance, ctx: RouteContext): void {
  const { keyOf, jsonBody } = mountSignedContext(scope, ctx, OPERATOR_PURPOSE_REGISTRY);

  scope.post(MERCHANTS_DEREGISTER_ROUTE, { bodyLimit: OPERATOR_BODY_LIMIT_BYTES }, async (req) => {
    const keyId = keyOf(req);
    const input: DeregisterMerchantInput = parseBody(deregisterMerchantBody, jsonBody(req));
    const result = await ctx.relay(req, {
      scope: DEREGISTER_MERCHANT_SCOPE,
      idempotencyKey: null,
      payload: input,
      // Sin cupos: la ruta va firmada, y el cupo por IP y minuto ya lo cuenta la app.
      limits: [],
      onAccepted: (jobId) => {
        ctx.state.audit.append({
          kind: "merchant.deregistration_accepted",
          actor: `operator:${keyId}`,
          subject: `merchant:${input.merchant}`,
          requestId: req.id,
          detail: { jobId },
        });
      },
      run: (hooks) => ctx.service.deregisterMerchant(input, hooks),
    });
    return { ok: true, txHash: result.txHash, ledger: result.ledger, merchant: { address: input.merchant } };
  });
}
