/**
 * CORS de las lecturas públicas (D-47 del plan del SOW 2; bloque R6).
 *
 * Solo con un despliegue de esquema 2, y solo en tres rutas: `GET /v1/events`,
 * `GET /v1/metrics/contribution` y `GET /v1/health`. Son datos que ya están en
 * la cadena o que el relayer publica para cualquiera, y el panel (D2) los lee
 * desde el navegador. Ninguna otra ruta lleva CORS: ni las que escriben ni las
 * del operador. Sin `Access-Control-Allow-Origin`, el navegador no deja que la
 * página de otra web lea la respuesta, y un POST con JSON ni siquiera sale sin
 * un preflight que esas rutas no contestan (docs/threat-model.md).
 *
 *  - GET y HEAD: `Access-Control-Allow-Origin: *`, también en los errores (un
 *    400, el 429 del limitador por IP, el 503 de /v1/health): la página que lee
 *    puede ver qué pasó.
 *  - OPTIONS (el preflight): 204, sin cuerpo, con `Access-Control-Allow-Origin: *`
 *    y `Access-Control-Allow-Methods: GET, HEAD`. Nada más: ni
 *    `Access-Control-Allow-Headers` (una lectura no necesita cabeceras propias),
 *    ni `Access-Control-Max-Age`.
 *  - Nunca `Access-Control-Allow-Credentials`: con `*` el navegador no manda
 *    cookies ni credenciales, y esta API no las usa.
 *
 * Con el esquema 1 la app es la de la 0.4.0: sin CORS, y sin HEAD ni OPTIONS en
 * ninguna ruta. Es un hook propio, sin dependencias.
 */
import type { FastifyInstance, RouteHandlerMethod } from "fastify";
import type { Config } from "./config.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** La ruta es una lectura pública con CORS (src/cors.ts). */
    cors?: boolean;
  }
}

/** Los métodos que anuncia el preflight. */
export const CORS_ALLOW_METHODS = "GET, HEAD";

/**
 * Pone `Access-Control-Allow-Origin: *` en las respuestas de las rutas que lo
 * llevan (GET, HEAD y su OPTIONS), acaben como acaben. Se registra antes que el
 * limitador por IP, para que también lo lleve su 429; el 404 de una ruta que no
 * existe no lo lleva.
 */
export function addCorsHook(app: FastifyInstance): void {
  app.addHook("onRequest", (req, reply, done) => {
    if (req.routeOptions.config.cors === true) reply.header("access-control-allow-origin", "*");
    done();
  });
}

/**
 * Registra una lectura pública. Con el esquema 2 lleva CORS y responde también
 * a HEAD (Fastify lo deriva del GET: la misma respuesta, sin cuerpo) y al
 * preflight. Con el esquema 1 es un GET como en la 0.4.0.
 */
export function publicRead(app: FastifyInstance, config: Pick<Config, "deploymentsSchema">, url: string, handler: RouteHandlerMethod): void {
  if (config.deploymentsSchema !== 2) {
    app.get(url, handler);
    return;
  }
  app.get(url, { exposeHeadRoute: true, config: { cors: true } }, handler);
  app.options(url, { config: { cors: true } }, async (_req, reply) => reply.code(204).header("access-control-allow-methods", CORS_ALLOW_METHODS).send());
}
