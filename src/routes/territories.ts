/**
 * Alta de territorios en el Pool de v2, firmada por el operador.
 *
 *   POST /v1/operator/territories   { territoryId, name } → { ok, txHash, ledger, territory: { id, name } }
 *
 * Solo existe con un despliegue de esquema 2 (src/app.ts): el Pool de v1 no
 * tiene territorios. Con el esquema 1 responde 404, como cualquier ruta que no
 * existe.
 *
 * La firma es la de las rutas del operador (src/routes/signed.ts), con una
 * llave de propósito `registry`: una llave de invitaciones no sirve aquí, ni
 * una de registro en las rutas de invitaciones. El cuerpo es estricto: un campo
 * de más, un `territoryId` que no sea hex de 64 caracteres en minúsculas o un
 * `name` que el Pool rechazaría dan 400 antes de tocar la red.
 *
 * Después, como cualquier operación del relayer (src/stellar/service.ts): una
 * lectura previa fuera de la cola (`get_territory`; si ya existe, 409
 * TERRITORY_EXISTS sin firmar nada), la tarea en el diario y
 * `Pool.register_territory(id, name)` por la cola, firmada por la cuenta del
 * operador, que es la que el contrato exige.
 *
 * Idempotencia. La cabecera `idempotency-key` no se lee: la firma no la cubre.
 * La llave de la tarea la pone la ruta y es el alta misma, `<territoryId>:
 * <SHA-256 del nombre>`. El nonce de la firma es de un solo uso, así que un
 * reenvío idéntico, byte a byte, se rechaza con 401 (`replayed_nonce`). Tras un
 * corte, el operador vuelve a firmar el MISMO cuerpo, con otro nonce, y el
 * diario responde por la tarea que ya consta: el mismo 200 si terminó bien;
 * lo que diga la red si quedó en vuelo (y un 503 reintentable mientras no se
 * sepa); y si falló sin aplicarse, su llave quedó libre y el alta se vuelve a
 * intentar. Dos envíos a la vez del mismo alta comparten una sola tarea. Pasado
 * IDEMPOTENCY_TTL_MS el diario ya no la recuerda, y el reenvío responde 409
 * TERRITORY_EXISTS: la lectura previa ve el territorio que registró la primera.
 * Y si todo eso fallara, el contrato no registra dos veces el mismo territorio.
 * El mismo territorio con otro nombre es otra alta, y responde 409.
 *
 * Auditoría: un evento `territory.registration_accepted` por cada alta
 * aceptada, escrito en la misma transacción que registra la tarea: la llave
 * que firmó, la petición, el territorio y la tarea. No copia el nombre: está
 * en la tarea y, una vez registrado, en la cadena.
 */
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { RouteContext } from "../app.js";
import { OPERATOR_PURPOSE_REGISTRY } from "../operator/keys.js";
import { parseBody, registerTerritoryBody } from "../schemas.js";
import type { RegisterTerritoryInput } from "../types.js";
import { OPERATOR_BODY_LIMIT_BYTES, mountSignedContext } from "./signed.js";

export const TERRITORIES_ROUTE = "/v1/operator/territories";
/** Ámbito de la idempotencia y tipo de la tarea en el diario. */
export const REGISTER_TERRITORY_SCOPE = "register-territory";

/** La llave de la tarea: el territorio y el hash de su nombre. */
export function territoryRegistrationKey(input: RegisterTerritoryInput): string {
  return `${input.territoryId}:${createHash("sha256").update(input.name, "utf8").digest("hex")}`;
}

export function registerTerritoryRoutes(scope: FastifyInstance, ctx: RouteContext): void {
  const { keyOf, jsonBody } = mountSignedContext(scope, ctx, OPERATOR_PURPOSE_REGISTRY);

  scope.post(TERRITORIES_ROUTE, { bodyLimit: OPERATOR_BODY_LIMIT_BYTES }, async (req) => {
    const keyId = keyOf(req);
    const input: RegisterTerritoryInput = parseBody(registerTerritoryBody, jsonBody(req));
    const result = await ctx.relay(req, {
      scope: REGISTER_TERRITORY_SCOPE,
      idempotencyKey: territoryRegistrationKey(input),
      payload: input,
      // Sin cupos: la ruta va firmada, y el cupo por IP y minuto ya lo cuenta la app.
      limits: [],
      onAccepted: (jobId) => {
        ctx.state.audit.append({
          kind: "territory.registration_accepted",
          actor: `operator:${keyId}`,
          subject: `territory:${input.territoryId}`,
          requestId: req.id,
          detail: { jobId },
        });
      },
      run: (hooks) => ctx.service.registerTerritory(input, hooks),
    });
    return { ok: true, txHash: result.txHash, ledger: result.ledger, territory: { id: input.territoryId, name: input.name } };
  });
}
