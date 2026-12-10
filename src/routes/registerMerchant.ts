/**
 * POST /v1/register-merchant: el registro de un comercio en el Pool.
 *
 * Con el esquema 1 (la 0.4.0) → Pool.register_merchant(MerchantData)
 *
 * `verified=true` lo fija el servicio (como hoy hace la app). El preflight
 * `get_merchant` del servicio responde 409 MERCHANT_EXISTS si ya existe:
 * el contrato sobrescribiría sin avisar y eso es intervención manual.
 * Cupos: `registerDaily` (20/día global por defecto) + `registerPerIpDaily`
 * (10/día por IP).
 *
 * Con el esquema 2 (R3) → Pool.register_merchant(merchant, territory_id, name,
 * category, lat_e3, lng_e3, consent), firmado por la cuenta del operador.
 *
 *  - El cuerpo es estricto (src/schemas.ts): `{ address, territoryId, name?,
 *    category, latE3, lngE3, consent }`. Sin `name`, al contrato va la cadena
 *    vacía. Las coordenadas van en milésimas de grado: un `latE6` o un `lngE6`
 *    (las de v1, en millonésimas) es 400 con un mensaje que lo dice
 *    (TM-V2-01).
 *  - El consentimiento tiene que estar en `CONSENT_HASHES`: si no, 422
 *    CONSENT_NOT_ALLOWED (TM-V2-03). Con la lista vacía la ruta está apagada y
 *    responde 404 NOT_FOUND con su propio mensaje, antes de mirar el cuerpo.
 *  - Lecturas previas del servicio, fuera de la cola: si el territorio no
 *    existe, 404 TERRITORY_NOT_FOUND; si el comercio ya existe, 409
 *    MERCHANT_EXISTS. Ninguna gasta cupo ni deja tarea.
 *  - Los cupos son los de v1.
 *  - El nombre y las coordenadas no quedan en el relayer (TM-V2-02). La tarea
 *    guarda la dirección, el territorio, la categoría y el consentimiento, y la
 *    huella de la petición (un hash del cuerpo entero, para la idempotencia).
 *    El evento de auditoría lleva la tarea, el territorio y el consentimiento.
 *    En el log no entra ningún cuerpo. Lo único que los lleva es el sobre
 *    firmado, que son los argumentos de la llamada (ver docs/threat-model.md,
 *    TM-V2-02).
 */
import type { FastifyInstance } from "fastify";
import type { RouteContext } from "../app.js";
import { RelayerError } from "../errors.js";
import { parseBody, registerMerchantBody, registerMerchantV2Body } from "../schemas.js";
import type { RegisterMerchantV2Input } from "../types.js";

export function registerRegisterMerchantRoute(app: FastifyInstance, ctx: RouteContext): void {
  if (ctx.config.deploymentsSchema === 2) {
    registerMerchantV2Route(app, ctx);
    return;
  }
  app.post("/v1/register-merchant", async (req) => {
    const input = parseBody(registerMerchantBody, req.body);
    const result = await ctx.relay(req, {
      scope: "register-merchant",
      payload: input,
      limits: [ctx.limits.registerDaily(), ctx.limits.registerPerIpDaily(req.clientKey)],
      run: (hooks) => ctx.service.registerMerchant(input, hooks),
    });
    return {
      ok: true,
      txHash: result.txHash,
      ledger: result.ledger,
      merchant: { address: input.address, barrioId: input.barrioId },
    };
  });
}

// ─── Esquema 2 (R3) ───────────────────────────────────────────────────────────

/** El 404 de la ruta con `CONSENT_HASHES` vacía: no se puede registrar ningún comercio. */
export const MERCHANT_REGISTRATION_OFF_MESSAGE =
  "El registro de comercios está apagado: este relayer no tiene ningún consentimiento permitido (CONSENT_HASHES).";
/** El 422 de un consentimiento que no está en `CONSENT_HASHES` (TM-V2-03). */
export const CONSENT_NOT_ALLOWED_MESSAGE =
  "Este relayer no acepta ese consentimiento: tiene que ser el SHA-256 de un manifiesto de consentimiento publicado (CONSENT_HASHES).";

function registerMerchantV2Route(app: FastifyInstance, ctx: RouteContext): void {
  const allowed = new Set(ctx.config.consentHashes);
  app.post("/v1/register-merchant", async (req) => {
    if (allowed.size === 0) throw new RelayerError("NOT_FOUND", MERCHANT_REGISTRATION_OFF_MESSAGE);
    const body = parseBody(registerMerchantV2Body, req.body);
    if (!allowed.has(body.consent)) throw new RelayerError("CONSENT_NOT_ALLOWED", CONSENT_NOT_ALLOWED_MESSAGE, { consent: body.consent });
    const input: RegisterMerchantV2Input = { ...body, name: body.name ?? "" };
    const { address, territoryId, category, consent } = input;
    const result = await ctx.relay(req, {
      scope: "register-merchant",
      // La entrada sin el nombre ni las coordenadas (TM-V2-02): el servicio los
      // recibe aparte, en `input`, y solo van en el sobre.
      payload: { address, territoryId, category, consent },
      limits: [ctx.limits.registerDaily(), ctx.limits.registerPerIpDaily(req.clientKey)],
      onAccepted: (jobId) => {
        ctx.state.audit.append({
          kind: "merchant.registration_accepted",
          actor: "client",
          subject: `merchant:${address}`,
          requestId: req.id,
          detail: { jobId, territoryId, consent },
        });
      },
      run: (hooks) => ctx.service.registerMerchantV2(input, hooks),
    });
    return { ok: true, txHash: result.txHash, ledger: result.ledger, merchant: { address, territoryId } };
  });
}
