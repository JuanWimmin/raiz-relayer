/**
 * La clave de IP dentro de la app: quién comparte cupo con quién según de dónde
 * sale la IP (src/clientIp.ts) y cómo llega la petición.
 *
 * Las direcciones son de los bloques reservados para documentación.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { IGNORED_IP_HEADER_WARNING } from "../src/app.js";
import { ConfigError, loadConfig, redactConfig } from "../src/config.js";
import { captureLogs, freshAddr, fromIp, makeApp, post, testEnv } from "./helpers/app.js";

type ErrorBody = { error: { code: string; message: string; details?: { limit?: string } } };

/** Todas las cabeceras con las que un cliente suele intentar decir "mi IP es esta". */
const claiming = (ip: string): Record<string, string> => ({
  "fly-client-ip": ip,
  "x-forwarded-for": ip,
  "x-real-ip": ip,
  "cf-connecting-ip": ip,
  "true-client-ip": ip,
  forwarded: `for=${ip}`,
});

/** Modo socket, como viene por defecto: sin cabecera ni proxies. */
const SOCKET_MODE = { CLIENT_IP_SOURCE: "socket", CLIENT_IP_HEADER: "", TRUSTED_PROXY_CIDRS: "" };

const faucet = (app: Awaited<ReturnType<typeof makeApp>>, headers: Record<string, string>, remoteAddress?: string) =>
  post(app, "/v1/faucet", { address: freshAddr() }, headers, remoteAddress);

describe("la clave de IP en la app", () => {
  it("[TM-LIM-01] en modo socket, cambiar las cabeceras no estrena cupo: cuenta la dirección de la conexión", async () => {
    const app = await makeApp({ env: { ...SOCKET_MODE, FAUCET_PER_IP_DAILY: "1" } });

    expect((await faucet(app, claiming("203.0.113.10"), "198.51.100.7")).statusCode).toBe(200);
    // La misma conexión diciendo ser otra IP: ya gastó su cupo del día.
    const second = await faucet(app, claiming("203.0.113.11"), "198.51.100.7");
    expect(second.statusCode).toBe(429);
    expect((second.json() as ErrorBody).error.details?.limit).toBe("faucet diario de esta red/IP");
    // Otra conexión con las mismas cabeceras que la primera: es otro cliente.
    expect((await faucet(app, claiming("203.0.113.10"), "198.51.100.8")).statusCode).toBe(200);
  });

  it("[TM-LIM-01] en modo socket, el limitador por minuto tampoco se evade con cabeceras", async () => {
    const app = await makeApp({ env: { ...SOCKET_MODE, RATE_PER_IP_PER_MINUTE: "2" } });
    const live = (ip: string, remoteAddress: string) => app.inject({ method: "GET", url: "/v1/live", headers: claiming(ip), remoteAddress });

    expect((await live("203.0.113.10", "198.51.100.7")).statusCode).toBe(200);
    expect((await live("203.0.113.11", "198.51.100.7")).statusCode).toBe(200);
    const third = await live("203.0.113.12", "198.51.100.7");
    expect(third.statusCode).toBe(429);
    expect((third.json() as ErrorBody).error.message).toBe("Demasiadas requests desde esta IP. Reintenta en un momento.");
    expect((await live("203.0.113.10", "198.51.100.8")).statusCode).toBe(200);
  });

  it("[TM-LIM-01] en modo cabecera, quien llega sin pasar por el proxy no puede hacerse pasar por otro ni gastarle el cupo", async () => {
    const logs = captureLogs("warn");
    // El proxy de confianza de los tests es 127.0.0.1, y escribe `fly-client-ip`.
    const app = await makeApp({ env: { FAUCET_PER_IP_DAILY: "1" }, logger: logs.logger });

    // Llega directo desde 198.51.100.7 y dice ser 203.0.113.10: cuenta como 198.51.100.7.
    expect((await faucet(app, fromIp("203.0.113.10"), "198.51.100.7")).statusCode).toBe(200);
    // Cambia la cabecera: sigue siendo la misma conexión.
    expect((await faucet(app, fromIp("203.0.113.11"), "198.51.100.7")).statusCode).toBe(429);
    // El 203.0.113.10 de verdad, que sí llega por el proxy, conserva su cupo.
    expect((await faucet(app, fromIp("203.0.113.10"))).statusCode).toBe(200);
    expect((await faucet(app, fromIp("203.0.113.10"))).statusCode).toBe(429);
    // Y 198.51.100.7 es el mismo cliente llegue directo o por el proxy.
    expect((await faucet(app, fromIp("198.51.100.7"))).statusCode).toBe(429);

    // Quien opera se entera, una vez, de que llegó la cabecera por donde no debía.
    expect(logs.lines().map((line) => line["msg"])).toEqual([IGNORED_IP_HEADER_WARNING]);
  });

  it("[TM-LIM-01] en modo cabecera, lo que el cliente escriba delante en la cabecera no cuenta: vale lo último, que lo puso el proxy", async () => {
    const app = await makeApp({ env: { FAUCET_PER_IP_DAILY: "1" } });
    expect((await faucet(app, { "fly-client-ip": "198.51.100.1, 203.0.113.10" })).statusCode).toBe(200);
    expect((await faucet(app, { "fly-client-ip": "198.51.100.2, 203.0.113.10" })).statusCode).toBe(429);
    // Otras cabeceras no cuentan para nada.
    expect((await faucet(app, { "fly-client-ip": "203.0.113.10", "x-forwarded-for": "198.51.100.3" })).statusCode).toBe(429);
  });
});

describe("las variables del origen de la IP", () => {
  /** El entorno de los tests sin las tres variables: lo que hay si nadie configura nada. */
  const unset = (extra: Record<string, string> = {}): Record<string, string> => {
    const { CLIENT_IP_SOURCE: _s, CLIENT_IP_HEADER: _h, TRUSTED_PROXY_CIDRS: _t, ...rest } = testEnv();
    return { ...rest, ...extra };
  };

  it("sin configurar nada, la IP del cliente es la de la conexión", () => {
    const { config, warnings } = loadConfig(unset());
    expect(config.clientIp).toEqual({ source: "socket", header: null, trustedProxies: [] });
    expect(warnings).toEqual([]);
    // Y se ve en lo que el arranque escribe de la configuración.
    expect(redactConfig(config)["clientIp"]).toEqual({ source: "socket", header: null, trustedProxies: [] });
  });

  it("modo cabecera: hacen falta la cabecera y los proxies, y un valor mal escrito no deja arrancar", () => {
    const header = (extra: Record<string, string>) => loadConfig(unset({ CLIENT_IP_SOURCE: "header", ...extra }));

    expect(header({ CLIENT_IP_HEADER: "X-Client-IP", TRUSTED_PROXY_CIDRS: "10.0.0.0/8, fd00::/8" }).config.clientIp).toEqual({
      source: "header",
      header: "x-client-ip",
      trustedProxies: ["10.0.0.0/8", "fd00::/8"],
    });
    expect(() => header({})).toThrow(ConfigError);
    expect(() => header({})).toThrow(/CLIENT_IP_HEADER.*TRUSTED_PROXY_CIDRS/s);
    expect(() => header({ CLIENT_IP_HEADER: "x-client-ip" })).toThrow(/TRUSTED_PROXY_CIDRS/);
    expect(() => header({ CLIENT_IP_HEADER: "x-client-ip", TRUSTED_PROXY_CIDRS: "10.0.0.0/33" })).toThrow(/TRUSTED_PROXY_CIDRS: "10\.0\.0\.0\/33"/);
    expect(() => header({ CLIENT_IP_HEADER: "x client ip", TRUSTED_PROXY_CIDRS: "10.0.0.0/8" })).toThrow(/CLIENT_IP_HEADER/);
    expect(() => loadConfig(unset({ CLIENT_IP_SOURCE: "proxy" }))).toThrow(/CLIENT_IP_SOURCE debe ser 'socket' o 'header'/);
  });

  it("con origen socket, una cabecera configurada no se usa y el arranque lo avisa", () => {
    const { config, warnings } = loadConfig(unset({ CLIENT_IP_HEADER: "fly-client-ip" }));
    expect(config.clientIp.source).toBe("socket");
    expect(warnings).toEqual([expect.stringContaining("CLIENT_IP_SOURCE=socket")]);
  });

  it("[TM-LIM-01] el fly.toml del repo declara una configuración válida: la cabecera de Fly, solo desde su proxy", () => {
    const toml = readFileSync(new URL("../fly.toml", import.meta.url), "utf8");
    const envTable = /^\[env\]\r?\n([\s\S]*?)^\[/m.exec(toml)?.[1] ?? "";
    const declared = Object.fromEntries([...envTable.matchAll(/^\s*([A-Z_]+)\s*=\s*"([^"]*)"\s*$/gm)].map((m) => [m[1]!, m[2]!]));
    expect(declared).toMatchObject({ CLIENT_IP_SOURCE: "header", CLIENT_IP_HEADER: "fly-client-ip", TRUSTED_PROXY_CIDRS: "172.16.0.0/12" });

    const { config, warnings } = loadConfig(unset(declared));
    expect(config.clientIp).toEqual({ source: "header", header: "fly-client-ip", trustedProxies: ["172.16.0.0/12"] });
    expect(warnings).toEqual([]);
  });

  it("el fly.toml de la app de v1 declara la bóveda encendida: desde la 0.5.0 está apagada por defecto, y la pantalla de rendimiento de la app 0.4.0 la usa", () => {
    const toml = readFileSync(new URL("../fly.toml", import.meta.url), "utf8");
    const envTable = /^\[env\]\r?\n([\s\S]*?)^\[/m.exec(toml)?.[1] ?? "";
    const declared = Object.fromEntries([...envTable.matchAll(/^\s*([A-Z_]+)\s*=\s*"([^"]*)"\s*$/gm)].map((m) => [m[1]!, m[2]!]));
    expect(declared["VAULT_ENDPOINTS_ENABLED"]).toBe("true");
    expect(loadConfig(unset(declared)).config.vaultEndpointsEnabled).toBe(true);
  });
});
