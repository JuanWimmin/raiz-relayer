/**
 * CORS (src/cors.ts): solo con un despliegue de esquema 2, y solo en las tres
 * lecturas públicas (`/v1/events`, `/v1/metrics/contribution` y `/v1/health`).
 *
 *  - TM-V2-12  ninguna otra ruta lleva cabeceras CORS, y ninguna lleva
 *              `Access-Control-Allow-Credentials`.
 *
 * Con el esquema 1 la app es la de la 0.4.0: sin CORS, sin HEAD y sin OPTIONS
 * (también lo fijan test/events/routes.test.ts y test/routes.test.ts).
 */
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { RelayerError } from "../src/errors.js";
import { fakeService, fromIp, makeApp } from "./helpers/app.js";
import { deploymentV2, writeDeployments } from "./helpers/deployments.js";

const ORIGIN = { origin: "https://panel.example" };
/** Las tres lecturas públicas, y la URL con la que se piden. */
const READS: Record<string, string> = {
  "/v1/events": "/v1/events",
  "/v1/health": "/v1/health",
  "/v1/metrics/contribution": "/v1/metrics/contribution?fromLedger=1&toLedger=2",
};

const v2Env = (extra: Record<string, string> = {}): Record<string, string> => ({ DEPLOYMENTS_FILE: writeDeployments(deploymentV2().json), ...extra });

/** Las rutas de `app.printRoutes()` con todos sus métodos, HEAD y OPTIONS incluidos. */
function routesOf(app: FastifyInstance): Array<[string, string]> {
  const path: string[] = [];
  const routes: Array<[string, string]> = [];
  for (const line of app.printRoutes({ commonPrefix: false }).split("\n")) {
    const node = /^((?:[│ ] {3})*)[├└]── (\S+)(?: \(([A-Z, ]+)\))?$/.exec(line);
    if (node === null) continue;
    path.length = (node[1] as string).length / 4;
    path.push(node[2] as string);
    for (const method of (node[3] ?? "").split(", ")) if (method !== "") routes.push([method, path.join("")]);
  }
  return routes;
}

/** Las cabeceras CORS de una respuesta, ordenadas. */
const corsHeaders = (res: LightMyRequestResponse): string[] =>
  Object.keys(res.headers)
    .filter((name) => name.startsWith("access-control-"))
    .sort();

/** Una petición de navegador desde otra web: con su origen y, si es un preflight, con lo que pide. */
function fromBrowser(app: FastifyInstance, method: string, url: string, extra: Record<string, string> = {}) {
  const preflight = method === "OPTIONS" ? { "access-control-request-method": "GET" } : {};
  return app.inject({
    method: method as "GET",
    url: READS[url] ?? url,
    headers: { ...ORIGIN, ...preflight, ...extra },
    ...(method === "POST" ? { payload: {} } : {}),
  });
}

describe("CORS con el esquema 2", () => {
  it("[TM-V2-12] las tres lecturas públicas llevan `Access-Control-Allow-Origin: *` en GET y en HEAD, con origen o sin él, y nada más", async () => {
    const app = await makeApp({ env: v2Env() });
    for (const url of Object.values(READS)) {
      for (const headers of [ORIGIN, {}]) {
        const get = await app.inject({ method: "GET", url, headers });
        expect(get.statusCode, url).toBe(200);
        expect(get.headers["access-control-allow-origin"], url).toBe("*");
        expect(corsHeaders(get), url).toEqual(["access-control-allow-origin"]);

        const head = await app.inject({ method: "HEAD", url, headers });
        expect(head.statusCode, `HEAD ${url}`).toBe(200);
        expect(head.headers["access-control-allow-origin"], `HEAD ${url}`).toBe("*");
        expect(corsHeaders(head), `HEAD ${url}`).toEqual(["access-control-allow-origin"]);
        expect(head.body, `HEAD ${url}`).toBe("");
        expect(head.headers["content-type"], `HEAD ${url}`).toBe(get.headers["content-type"]);
      }
    }
  });

  it("[TM-V2-12] los errores de esas rutas también lo llevan, para que la página vea qué pasó: un 400, un 503 y un 429 del limitador", async () => {
    const service = fakeService({ health: vi.fn(async () => Promise.reject(new RelayerError("RPC_UNREACHABLE", "El RPC no contesta."))) });
    const app = await makeApp({ env: v2Env({ RATE_PER_IP_PER_MINUTE: "2" }), service });

    const invalid = await app.inject({ method: "GET", url: "/v1/events?kind=otro", headers: { ...ORIGIN, ...fromIp("203.0.113.1") } });
    expect(invalid.statusCode).toBe(400);
    expect(corsHeaders(invalid)).toEqual(["access-control-allow-origin"]);
    const badRange = await app.inject({ method: "GET", url: "/v1/metrics/contribution?fromLedger=9&toLedger=1", headers: { ...ORIGIN, ...fromIp("203.0.113.2") } });
    expect(badRange.statusCode).toBe(400);
    expect(badRange.headers["access-control-allow-origin"]).toBe("*");

    const down = await app.inject({ method: "GET", url: "/v1/health", headers: { ...ORIGIN, ...fromIp("203.0.113.3") } });
    expect(down.statusCode).toBe(503);
    expect(down.headers["access-control-allow-origin"]).toBe("*");

    const client = { ...ORIGIN, ...fromIp("203.0.113.4") };
    await app.inject({ method: "GET", url: "/v1/events", headers: client });
    await app.inject({ method: "OPTIONS", url: "/v1/events", headers: { ...client, "access-control-request-method": "GET" } });
    const limited = await app.inject({ method: "GET", url: "/v1/events", headers: client });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["access-control-allow-origin"]).toBe("*");
    expect(corsHeaders(limited)).toEqual(["access-control-allow-origin"]);
  });

  it("[TM-V2-12] el preflight: 204 con `Access-Control-Allow-Methods: GET, HEAD`, sin cuerpo, sin cabeceras permitidas y sin credenciales", async () => {
    const app = await makeApp({ env: v2Env() });
    for (const url of Object.keys(READS)) {
      const preflight = await app.inject({ method: "OPTIONS", url, headers: { ...ORIGIN, "access-control-request-method": "GET" } });
      expect(preflight.statusCode, url).toBe(204);
      expect(preflight.body, url).toBe("");
      expect(preflight.headers["access-control-allow-origin"], url).toBe("*");
      expect(preflight.headers["access-control-allow-methods"], url).toBe("GET, HEAD");
      expect(corsHeaders(preflight), url).toEqual(["access-control-allow-methods", "access-control-allow-origin"]);

      // Pida lo que pida, la respuesta es la misma: un POST o una cabecera propia no se permiten, y el navegador no los manda.
      const asking = await app.inject({
        method: "OPTIONS",
        url,
        headers: { ...ORIGIN, "access-control-request-method": "POST", "access-control-request-headers": "content-type, authorization" },
      });
      expect(asking.statusCode, url).toBe(204);
      expect(corsHeaders(asking), url).toEqual(["access-control-allow-methods", "access-control-allow-origin"]);
      expect(asking.headers["access-control-allow-methods"], url).toBe("GET, HEAD");
    }
  });

  it("[TM-V2-12] ninguna otra ruta lleva CORS: ni las que escriben, ni las del operador, ni /v1/live, ni un 404", async () => {
    const app = await makeApp({ env: v2Env() });
    const routes = routesOf(app);
    // HEAD y OPTIONS existen solo en las tres lecturas públicas.
    const extra = routes.filter(([method]) => method === "HEAD" || method === "OPTIONS");
    expect(extra.map(([method, url]) => `${method} ${url}`).sort()).toEqual(
      Object.keys(READS)
        .flatMap((url) => [`HEAD ${url}`, `OPTIONS ${url}`])
        .sort(),
    );
    // Se recorren todas: lo que escribe, lo del operador y lo demás. Que la lista no venga vacía por un cambio en `printRoutes`.
    const others = routes.filter(([, url]) => !(url in READS));
    expect(others.map(([method, url]) => `${method} ${url}`)).toEqual(
      expect.arrayContaining(["GET /v1/live", "POST /v1/faucet", "POST /v1/invites/redeem", "GET /v1/operator/invites", "POST /v1/operator/invites/revoke"]),
    );
    for (const [method, url] of routes) {
      const res = await fromBrowser(app, method, url);
      if (url in READS) {
        expect(res.headers["access-control-allow-origin"], `${method} ${url}`).toBe("*");
        expect(res.headers["access-control-allow-credentials"], `${method} ${url}`).toBeUndefined();
      } else {
        expect(corsHeaders(res), `${method} ${url}`).toEqual([]);
      }
    }
    // Ninguna otra contesta un preflight ni un HEAD: 404, sin cabeceras CORS.
    for (const url of new Set(others.map(([, path]) => path))) {
      for (const method of ["OPTIONS", "HEAD"]) {
        const res = await fromBrowser(app, method, url, { "access-control-request-method": "POST" });
        expect(res.statusCode, `${method} ${url}`).toBe(404);
        expect(corsHeaders(res), `${method} ${url}`).toEqual([]);
      }
    }
    for (const url of ["/v1/nada", "/v1/events/", "/v1/metrics", "/v1/metrics/otra"]) {
      for (const method of ["GET", "OPTIONS"]) {
        const res = await fromBrowser(app, method, url);
        expect(res.statusCode, `${method} ${url}`).toBe(404);
        expect(corsHeaders(res), `${method} ${url}`).toEqual([]);
      }
    }
  });
});

describe("CORS con el esquema 1", () => {
  it("como en la 0.4.0: ninguna ruta lleva CORS, y no hay HEAD ni OPTIONS", async () => {
    const app = await makeApp();
    const routes = routesOf(app);
    expect(routes.filter(([method]) => method === "HEAD" || method === "OPTIONS")).toEqual([]);
    expect(routes.length).toBeGreaterThan(5);
    for (const [method, url] of routes) {
      expect(corsHeaders(await fromBrowser(app, method, url)), `${method} ${url}`).toEqual([]);
    }
    for (const url of Object.keys(READS)) {
      const preflight = await fromBrowser(app, "OPTIONS", url);
      expect(preflight.statusCode, url).toBe(404);
      expect(corsHeaders(preflight), url).toEqual([]);
    }
  });
});
