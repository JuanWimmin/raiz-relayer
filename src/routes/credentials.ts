/**
 * Revocación de credenciales de residente de v2, firmada por el operador.
 *
 *   POST /v1/operator/credentials/revoke   { resident } → { ok, txHash, ledger, credential: { resident, territoryId, issuedAt } }
 *
 * Solo existe con un despliegue de esquema 2 (src/app.ts): Governance de v1 no
 * tiene forma de retirar una credencial. Con el esquema 1 responde 404, como
 * cualquier ruta que no existe.
 *
 * La firma es la de las rutas del operador (src/routes/signed.ts), con una
 * llave de propósito `credentials`: una de invitaciones o de registro no sirve
 * aquí, ni una de credenciales en sus rutas. El cuerpo es estricto: un campo de
 * más, o un `resident` que no sea una cuenta G… o un contrato C…, dan 400 antes
 * de tocar la red.
 *
 * Después, lecturas previas fuera de la cola, que rechazan sin firmar nada:
 *  1. `get_credential(resident)`: si no tiene credencial, 404 NOT_A_RESIDENT.
 *     De aquí salen el territorio y la fecha de emisión que se revocan y que
 *     devuelve la respuesta.
 *  2. La misma llamada que firmará la cola, `revoke_credential(cuenta del
 *     operador, resident)`: si el territorio de la credencial tiene admin
 *     propio, o si el operador de Governance ya no es la cuenta del relayer,
 *     403 NOT_ISSUING_AUTHORITY (src/stellar/reads.ts).
 * Y, como cualquier operación del relayer, la tarea en el diario y
 * `Governance.revoke_credential` por la cola.
 *
 * Idempotencia. La cabecera `idempotency-key` no se lee: la firma no la cubre.
 * La llave de la tarea es la credencial misma, `<resident>:<territoryId>:
 * <issuedAt>` (src/credentials/revocations.ts). El nonce de la firma es de un
 * solo uso: un reenvío idéntico, byte a byte, es un 401 (`replayed_nonce`).
 * Firmado otra vez (otro nonce), y mientras la credencial siga existiendo, el
 * diario responde por la tarea que ya consta: lo que diga la red si quedó en
 * vuelo, y si falló sin aplicarse su llave quedó libre y se vuelve a intentar.
 * Dos envíos a la vez por la misma credencial comparten una sola tarea. Una vez
 * aplicada, la credencial ya no existe y el reenvío responde 404
 * NOT_A_RESIDENT: la revocación está hecha y consta en la auditoría. Si a esa
 * dirección se le emite después otra credencial, revocarla es otra tarea.
 *
 * Lo que no se cubre: si entre la lectura de la credencial y el envío alguien
 * la revocara y la volviera a emitir (con otro código, o el admin de un
 * territorio), el sobre revocaría la nueva; la respuesta y la auditoría
 * dirían la que se leyó. Con el operador como única autoridad de los
 * territorios del relayer, eso pasa solo si el operador lo hace a la vez.
 *
 * Revocar no toca la invitación cuyo canje emitió la credencial: sigue
 * canjeada, con la transacción de su canje, y su código no vuelve a servir.
 * Para volver a emitir hace falta otro canje, con otro código.
 *
 * Auditoría (src/credentials/revocations.ts): `credential.revocation_accepted`
 * por cada revocación aceptada, en la misma transacción que registra la tarea
 * (la llave que firmó, la petición, el residente, el territorio y la tarea), y
 * `credential.revoked` cuando se aplica, con la transacción.
 */
import type { FastifyInstance } from "fastify";
import type { RouteContext } from "../app.js";
import { REVOKE_CREDENTIAL_JOB_KIND, credentialSubject, revocationKey } from "../credentials/revocations.js";
import { RelayerError } from "../errors.js";
import { OPERATOR_PURPOSE_CREDENTIALS } from "../operator/keys.js";
import { parseBody, revokeCredentialBody } from "../schemas.js";
import { OPERATOR_BODY_LIMIT_BYTES, mountSignedContext } from "./signed.js";

export const REVOKE_CREDENTIAL_ROUTE = "/v1/operator/credentials/revoke";

export function registerCredentialRoutes(scope: FastifyInstance, ctx: RouteContext): void {
  const { keyOf, jsonBody } = mountSignedContext(scope, ctx, OPERATOR_PURPOSE_CREDENTIALS);

  scope.post(REVOKE_CREDENTIAL_ROUTE, { bodyLimit: OPERATOR_BODY_LIMIT_BYTES }, async (req) => {
    const keyId = keyOf(req);
    const { resident } = parseBody(revokeCredentialBody, jsonBody(req));

    const credential = await ctx.service.credentialOf(resident);
    if (credential === undefined) {
      throw new RelayerError("NOT_A_RESIDENT", "Esta dirección no tiene credencial de residente: no hay nada que revocar.", { resident });
    }

    const result = await ctx.relay(req, {
      scope: REVOKE_CREDENTIAL_JOB_KIND,
      idempotencyKey: revocationKey(credential),
      // Con el Governance contra el que se revoca: la revocación lo anota al aplicarse,
      // y `audit reconcile` solo cuenta las de su Governance.
      payload: { ...credential, contract: ctx.config.contracts.governance },
      // Sin cupos: la ruta va firmada, y el cupo por IP y minuto ya lo cuenta la app.
      limits: [],
      onAccepted: (jobId) => {
        ctx.state.audit.append({
          kind: "credential.revocation_accepted",
          actor: `operator:${keyId}`,
          subject: credentialSubject(resident),
          requestId: req.id,
          detail: { jobId, territoryId: credential.territoryId },
        });
      },
      run: (hooks) => ctx.service.revokeCredential(credential, hooks),
    });
    return { ok: true, txHash: result.txHash, ledger: result.ledger, credential };
  });
}
