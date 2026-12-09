/**
 * Origen y normalización de la IP del cliente (src/clientIp.ts).
 *
 * Las direcciones son de los bloques reservados para documentación
 * (203.0.113.0/24, 198.51.100.0/24, 2001:db8::/32): no son de nadie.
 */
import { describe, expect, it, vi } from "vitest";
import {
  type ClientIpConfig,
  UNKNOWN_IP,
  createClientIpResolver,
  normalizeIp,
  parseCidr,
  parseCidrList,
  parseClientIpConfig,
} from "../src/clientIp.js";

const req = (remoteAddress: string | undefined, headers: Record<string, string | string[]> = {}) => ({
  headers,
  socket: { remoteAddress },
});

const SOCKET: ClientIpConfig = { source: "socket", header: null, trustedProxies: [] };
/** Un proxy en 10.0.0.0/8 (y uno IPv6 en fd00::/8) que escribe `x-client-ip`. */
const BEHIND_PROXY: ClientIpConfig = { source: "header", header: "x-client-ip", trustedProxies: ["10.0.0.0/8", "fd00::/8"] };

const CLIENT = "203.0.113.10";
const OTHER = "198.51.100.77";
const PROXY = "10.1.2.3";

describe("origen de la IP del cliente", () => {
  it("[TM-LIM-01] en modo socket las cabeceras se ignoran: la clave es la dirección de la conexión", () => {
    const resolve = createClientIpResolver(SOCKET);
    const spoofed = {
      "x-client-ip": OTHER,
      "x-forwarded-for": OTHER,
      "x-real-ip": OTHER,
      "fly-client-ip": OTHER,
      "cf-connecting-ip": OTHER,
      forwarded: `for=${OTHER}`,
    };
    expect(resolve(req(CLIENT))).toBe(CLIENT);
    expect(resolve(req(CLIENT, spoofed))).toBe(CLIENT);
    // Ni siquiera desde loopback o desde una red privada: en este modo no hay proxy de confianza.
    expect(resolve(req("127.0.0.1", spoofed))).toBe("127.0.0.1");
    expect(resolve(req(PROXY, spoofed))).toBe(PROXY);
  });

  it("[TM-LIM-01] en modo cabecera, la cabecera solo vale si la conexión viene de un proxy de confianza", () => {
    const ignored = vi.fn();
    const resolve = createClientIpResolver(BEHIND_PROXY, ignored);

    // Desde el proxy: vale lo que el proxy escribió.
    expect(resolve(req(PROXY, { "x-client-ip": CLIENT }))).toBe(CLIENT);
    expect(resolve(req("fd12:3456::1", { "x-client-ip": CLIENT }))).toBe(CLIENT);
    // El proxy visto como IPv4 dentro de IPv6 sigue siendo el proxy.
    expect(resolve(req(`::ffff:${PROXY}`, { "x-client-ip": CLIENT }))).toBe(CLIENT);
    expect(ignored).not.toHaveBeenCalled();

    // Un cliente que llega directo y escribe la cabecera él mismo: se ignora, vale su conexión.
    expect(resolve(req(OTHER, { "x-client-ip": CLIENT }))).toBe(OTHER);
    expect(resolve(req("2001:db8:9::1", { "x-client-ip": CLIENT }))).toBe("2001:db8:9:0::/64");
    expect(resolve(req("127.0.0.1", { "x-client-ip": CLIENT }))).toBe("127.0.0.1");
    expect(ignored).toHaveBeenCalledTimes(3);

    // Otras cabeceras no cuentan aunque vengan del proxy: solo la configurada.
    expect(resolve(req(PROXY, { "x-forwarded-for": CLIENT, "x-real-ip": CLIENT }))).toBe(PROXY);
  });

  it("[TM-LIM-01] con varios valores vale el último, que es el que añadió el proxy", () => {
    const resolve = createClientIpResolver({ ...BEHIND_PROXY, header: "x-forwarded-for" });
    // El cliente mandó su propio X-Forwarded-For y el proxy añadió la IP real al final.
    expect(resolve(req(PROXY, { "x-forwarded-for": `${OTHER}, ${CLIENT}` }))).toBe(CLIENT);
    expect(resolve(req(PROXY, { "x-forwarded-for": `1.1.1.1,2.2.2.2 , ${CLIENT} ` }))).toBe(CLIENT);
    // Cabecera repetida (Node la entrega como lista en algunos casos).
    expect(resolve(req(PROXY, { "x-forwarded-for": [OTHER, CLIENT] }))).toBe(CLIENT);
  });

  it("[TM-LIM-01] sin cabecera, o con un valor que no es una IP, no se estrena clave: vale la del proxy", () => {
    const ignored = vi.fn();
    const resolve = createClientIpResolver(BEHIND_PROXY, ignored);
    expect(resolve(req(PROXY))).toBe(PROXY);
    for (const garbage of ["", "   ", "no-soy-una-ip", "203.0.113.999", "203.0.113.10:4444", "[2001:db8::1]", `${CLIENT},`]) {
      expect(resolve(req(PROXY, { "x-client-ip": garbage })), JSON.stringify(garbage)).toBe(PROXY);
    }
    expect(ignored).not.toHaveBeenCalled();
  });

  it("una conexión sin dirección cae siempre en la misma clave", () => {
    for (const config of [SOCKET, BEHIND_PROXY]) {
      const resolve = createClientIpResolver(config);
      expect(resolve(req(undefined))).toBe(UNKNOWN_IP);
      expect(resolve(req(undefined, { "x-client-ip": CLIENT }))).toBe(UNKNOWN_IP);
    }
  });
});

describe("normalizeIp", () => {
  it("IPv4: tal cual, sin espacios; lo que no es una IP es 'unknown'", () => {
    expect(normalizeIp("203.0.113.10")).toBe("203.0.113.10");
    expect(normalizeIp("  203.0.113.10 ")).toBe("203.0.113.10");
    for (const bad of [undefined, "", "hola", "1.2.3", "1.2.3.4.5", "256.1.1.1", "010.0.0.1", "1.2.3.4/24", "::g"]) {
      expect(normalizeIp(bad), String(bad)).toBe(UNKNOWN_IP);
    }
  });

  it("una IPv4 dentro de IPv6 es la misma clave que la IPv4", () => {
    expect(normalizeIp("::ffff:203.0.113.10")).toBe("203.0.113.10");
    expect(normalizeIp("::FFFF:203.0.113.10")).toBe("203.0.113.10");
    expect(normalizeIp("::ffff:cb00:710a")).toBe("203.0.113.10");
    expect(normalizeIp("0:0:0:0:0:ffff:cb00:710a")).toBe("203.0.113.10");
  });

  it("IPv6: se agrupa por /64, con una sola forma escrita", () => {
    const a = normalizeIp("2001:db8:1:2:aaaa::1");
    expect(a).toBe("2001:db8:1:2::/64");
    // Mismo /64 escrito de otras maneras, y otra dirección de la misma red.
    expect(normalizeIp("2001:0DB8:0001:0002:bbbb:cccc:dddd:eeee")).toBe(a);
    expect(normalizeIp("2001:db8:1:2::")).toBe(a);
    expect(normalizeIp("2001:db8:1:2::9%eth0")).toBe(a);
    // Otro /64 es otra clave.
    expect(normalizeIp("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
    expect(normalizeIp("::1")).toBe("0:0:0:0::/64");
    expect(normalizeIp("::")).toBe("0:0:0:0::/64");
    expect(normalizeIp("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(normalizeIp("2001:db8::")).toBe("2001:db8:0:0::/64");
    expect(normalizeIp("1:2:3:4:5:6:7:8")).toBe("1:2:3:4::/64");
    // Los últimos 32 bits en notación IPv4, sin ser una IPv4 mapeada.
    expect(normalizeIp("64:ff9b::203.0.113.10")).toBe("64:ff9b:0:0::/64");
  });
});

describe("configuración del origen de la IP", () => {
  it("parseCidr: bloques y direcciones sueltas, IPv4 e IPv6", () => {
    expect(parseCidr("10.0.0.0/8")).toEqual({ address: "10.0.0.0", prefix: 8, family: "ipv4" });
    expect(parseCidr("203.0.113.7")).toEqual({ address: "203.0.113.7", prefix: 32, family: "ipv4" });
    expect(parseCidr("fd00::/8")).toEqual({ address: "fd00::", prefix: 8, family: "ipv6" });
    expect(parseCidr("::1")).toEqual({ address: "::1", prefix: 128, family: "ipv6" });
    expect(parseCidr("0.0.0.0/0").prefix).toBe(0);
    for (const bad of ["", "hola", "10.0.0.0/33", "10.0.0.0/-1", "10.0.0.0/8/8", "fd00::/129", "10.0.0.0/x", "10.0.0/8", "10.0.0.0/"]) {
      expect(() => parseCidr(bad), bad).toThrow();
    }
  });

  it("parseCidrList: separa por comas o espacios y dice cuál entrada no vale", () => {
    expect(parseCidrList(" 10.0.0.0/8, fd00::/8\t127.0.0.1 ,")).toHaveLength(3);
    expect(parseCidrList("")).toEqual([]);
    expect(() => parseCidrList("10.0.0.0/8, proxy.interno")).toThrow('"proxy.interno"');
  });

  it("por defecto el origen es el socket, sin cabecera ni proxies", () => {
    expect(parseClientIpConfig({ source: "socket", header: undefined, trustedProxies: undefined })).toEqual({
      config: { source: "socket", header: null, trustedProxies: [] },
      warnings: [],
    });
  });

  it("con origen socket, una cabecera o unos proxies configurados se ignoran, y se avisa", () => {
    const { config, warnings } = parseClientIpConfig({ source: "socket", header: "Fly-Client-IP", trustedProxies: "10.0.0.0/8" });
    expect(config).toEqual({ source: "socket", header: null, trustedProxies: [] });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("CLIENT_IP_SOURCE=socket");
  });

  it("con origen cabecera hacen falta la cabecera y los proxies; la cabecera se guarda en minúsculas", () => {
    const { config, warnings } = parseClientIpConfig({
      source: "header",
      header: " Fly-Client-IP ",
      trustedProxies: "172.16.0.0/12, fdaa::/16 127.0.0.1",
    });
    expect(config).toEqual({
      source: "header",
      header: "fly-client-ip",
      trustedProxies: ["172.16.0.0/12", "fdaa::/16", "127.0.0.1/32"],
    });
    expect(warnings).toEqual([]);

    for (const [header, trustedProxies] of [
      [undefined, "10.0.0.0/8"],
      ["x-client-ip", undefined],
      ["", "10.0.0.0/8"],
      ["x-client-ip", "  "],
    ] as const) {
      expect(() => parseClientIpConfig({ source: "header", header, trustedProxies })).toThrow("hacen falta CLIENT_IP_HEADER");
    }
    expect(() => parseClientIpConfig({ source: "header", header: "x client ip", trustedProxies: "10.0.0.0/8" })).toThrow(
      "no es un nombre de cabecera válido",
    );
    expect(() => parseClientIpConfig({ source: "header", header: "x-client-ip", trustedProxies: "10.0.0.0/40" })).toThrow(
      "TRUSTED_PROXY_CIDRS",
    );
  });

  it("confiar en todo el mundo (/0) se permite, pero se avisa de lo que significa", () => {
    const { config, warnings } = parseClientIpConfig({ source: "header", header: "x-client-ip", trustedProxies: "0.0.0.0/0" });
    expect(config.trustedProxies).toEqual(["0.0.0.0/0"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("/0");
    // …y entonces, en efecto, cualquiera elige su clave.
    const resolve = createClientIpResolver(config);
    expect(resolve(req(OTHER, { "x-client-ip": CLIENT }))).toBe(CLIENT);
  });
});
