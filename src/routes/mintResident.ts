/**
 * POST /v1/mint-resident: retirado en la 0.4.0.
 *
 * Emitía una credencial de residente a cualquier dirección que la pidiera.
 * Desde la 0.4.0 una credencial solo se emite al canjear un código de
 * invitación (`POST /v1/invites/redeem`, src/routes/invites.ts), y este endpoint
 * responde siempre 403 `INVITE_REQUIRED`: con llaves de operador configuradas o
 * sin ellas, y diga lo que diga el cuerpo. No hay configuración que lo vuelva a
 * abrir.
 *
 * La ruta se conserva, en vez de dejar que dé 404, por la app 0.4.0 que ya está
 * instalada: sigue llamándola, y muestra tal cual el mensaje de un error que no
 * conoce.
 */
import type { FastifyInstance } from "fastify";
import type { RouteContext } from "../app.js";
import { RelayerError } from "../errors.js";

export const INVITE_REQUIRED_MESSAGE =
  "Para obtener tu credencial de residente ahora necesitas un código de invitación. Actualiza la app y pide tu código a quien coordina tu barrio.";

export function registerMintResidentRoute(app: FastifyInstance, _ctx: RouteContext): void {
  app.post("/v1/mint-resident", async () => {
    throw new RelayerError("INVITE_REQUIRED", INVITE_REQUIRED_MESSAGE);
  });
}
