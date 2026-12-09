/**
 * De dónde sale la IP del cliente, y cómo se normaliza.
 *
 * El cliente no elige su clave de IP. Hay dos orígenes, y el que vale es
 * configuración explícita (`CLIENT_IP_SOURCE`):
 *
 *  - `socket` (por defecto): la dirección de la conexión TCP. Las cabeceras se
 *    ignoran todas. Es lo correcto cuando el relayer recibe a los clientes
 *    directamente.
 *  - `header`: una cabecera concreta (`CLIENT_IP_HEADER`) que escribe el proxy
 *    que está delante. Solo se acepta si la conexión viene de un proxy de
 *    confianza (`TRUSTED_PROXY_CIDRS`); desde cualquier otro sitio se ignora y
 *    vale la dirección de la conexión.
 *
 * Si la cabecera trae varios valores vale el ÚLTIMO, que es el que añadió el
 * proxy más cercano: los anteriores los pudo escribir el cliente. Se acepta un
 * solo salto. Con varios proxies encadenados, el más cercano al relayer debe
 * escribir una cabecera de un solo valor con la IP del cliente.
 *
 * La IP normalizada solo vive en memoria, el tiempo de calcular su seudónimo
 * (src/pseudonym.ts). Nada de este archivo se guarda ni se escribe en un log.
 */
import { BlockList, isIP } from "node:net";

export type ClientIpSource = "socket" | "header";

export interface ClientIpConfig {
  source: ClientIpSource;
  /** Nombre de la cabecera, en minúsculas. `null` con `source: "socket"`. */
  header: string | null;
  /** Bloques CIDR de los proxies de confianza. Vacío con `source: "socket"`. */
  trustedProxies: readonly string[];
}

/** Clave fija de las peticiones sin IP reconocible: comparten cupo, nunca estrenan uno. */
export const UNKNOWN_IP = "unknown";

export interface Cidr {
  address: string;
  prefix: number;
  family: "ipv4" | "ipv6";
}

/** Lo mínimo que hace falta de una petición (la de Fastify lo cumple). */
export interface IpRequestLike {
  headers: Record<string, string | string[] | undefined>;
  socket: { remoteAddress?: string | undefined };
}

const HEADER_NAME_RE = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;

/** Quita la zona de una IPv6 de enlace local (`fe80::1%eth0`). */
function stripZone(address: string): string {
  const at = address.indexOf("%");
  return at === -1 ? address : address.slice(0, at);
}

/** Los ocho grupos de 16 bits de una IPv6 que `isIP` ya dio por válida. */
function ipv6Groups(address: string): number[] {
  let text = address;
  // Los últimos 32 bits pueden venir en notación IPv4 (`::ffff:203.0.113.7`).
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const [a, b, c, d] = tail.split(".").map(Number) as [number, number, number, number];
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, rest] = text.split("::") as [string, string | undefined];
  const left = head === "" ? [] : head.split(":");
  const right = rest === undefined || rest === "" ? [] : rest.split(":");
  const zeros = rest === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array.from({ length: zeros }, () => "0"), ...right].map((group) => Number.parseInt(group, 16));
}

/**
 * Forma única de una IP, para que la misma dirección dé siempre la misma clave:
 *  - IPv4: tal cual (`isIP` no admite ceros a la izquierda ni formas abreviadas).
 *  - IPv4 dentro de IPv6 (`::ffff:a.b.c.d`): la IPv4. Es el mismo cliente.
 *  - IPv6: su prefijo /64. Una red doméstica recibe un /64 entero; sin agrupar,
 *    un solo cliente tendría 2^64 claves distintas.
 *  - Lo que no es una IP: `UNKNOWN_IP`.
 */
export function normalizeIp(raw: string | undefined): string {
  if (raw === undefined) return UNKNOWN_IP;
  const address = stripZone(raw.trim());
  const family = isIP(address);
  if (family === 4) return address;
  if (family !== 6) return UNKNOWN_IP;
  const g = ipv6Groups(address) as [number, number, number, number, number, number, number, number];
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
  }
  return `${g
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::/64`;
}

/** `203.0.113.0/24`, `fd00::/8` o una dirección suelta (que vale por su /32 o /128). */
export function parseCidr(entry: string): Cidr {
  const [address = "", bits, ...extra] = entry.split("/");
  const version = isIP(address);
  if (version === 0 || extra.length > 0) {
    throw new Error(`"${entry}" no es una dirección IP ni un bloque CIDR (ejemplos: 10.0.0.0/8, fd00::/8).`);
  }
  const max = version === 4 ? 32 : 128;
  if (bits !== undefined && (!/^\d{1,3}$/.test(bits) || Number(bits) > max)) {
    throw new Error(`"${entry}": el prefijo debe ser un entero entre 0 y ${max}.`);
  }
  return { address, prefix: bits === undefined ? max : Number(bits), family: version === 4 ? "ipv4" : "ipv6" };
}

/** Lista separada por comas o espacios. Lanza `Error` con la entrada que no vale. */
export function parseCidrList(value: string): Cidr[] {
  return value
    .split(/[\s,]+/)
    .filter((entry) => entry !== "")
    .map(parseCidr);
}

/**
 * Valida las tres variables y devuelve la configuración. Lanza `Error` con un
 * mensaje para quien opera; `warnings` son avisos que no impiden arrancar.
 */
export function parseClientIpConfig(input: {
  source: ClientIpSource;
  header: string | undefined;
  trustedProxies: string | undefined;
}): { config: ClientIpConfig; warnings: string[] } {
  const header = input.header?.trim().toLowerCase() ?? "";
  const proxies = input.trustedProxies?.trim() ?? "";

  if (input.source === "socket") {
    const warnings =
      header !== "" || proxies !== ""
        ? [
            "CLIENT_IP_HEADER y TRUSTED_PROXY_CIDRS no se usan con CLIENT_IP_SOURCE=socket: la IP del cliente es la de la conexión y las cabeceras se ignoran",
          ]
        : [];
    return { config: { source: "socket", header: null, trustedProxies: [] }, warnings };
  }

  if (header === "" || proxies === "") {
    throw new Error(
      "Con CLIENT_IP_SOURCE=header hacen falta CLIENT_IP_HEADER (la cabecera que escribe el proxy) y TRUSTED_PROXY_CIDRS (desde dónde se acepta).",
    );
  }
  if (!HEADER_NAME_RE.test(header)) throw new Error(`CLIENT_IP_HEADER="${header}" no es un nombre de cabecera válido.`);
  let cidrs: Cidr[];
  try {
    cidrs = parseCidrList(proxies);
  } catch (e) {
    throw new Error(`TRUSTED_PROXY_CIDRS: ${(e as Error).message}`);
  }
  const warnings = cidrs.some((cidr) => cidr.prefix === 0)
    ? [
        "TRUSTED_PROXY_CIDRS incluye un bloque /0: cualquiera que llegue directo al relayer puede escribir la cabecera y elegir su clave de IP",
      ]
    : [];
  return {
    config: { source: "header", header, trustedProxies: cidrs.map((cidr) => `${cidr.address}/${cidr.prefix}`) },
    warnings,
  };
}

/** Último valor de una cabecera: el que añadió el proxy más cercano. */
function lastValue(raw: string | string[] | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const parts = (Array.isArray(raw) ? raw.join(",") : raw).split(",");
  const last = parts[parts.length - 1]!.trim();
  return last === "" ? undefined : last;
}

export interface ClientIpResolver {
  /** IP normalizada del cliente (ver `normalizeIp`). */
  (req: IpRequestLike): string;
}

/**
 * Construye la función que resuelve la IP del cliente de una petición.
 *
 * `onIgnoredHeader` se llama cuando, en modo `header`, llega la cabecera desde
 * una conexión que no es de un proxy de confianza. Sirve para avisar a quien
 * opera: si TRUSTED_PROXY_CIDRS está mal, todas las peticiones caen en la clave
 * del proxy y comparten cupo.
 */
export function createClientIpResolver(config: ClientIpConfig, onIgnoredHeader?: () => void): ClientIpResolver {
  if (config.source === "socket" || config.header === null) {
    return (req) => normalizeIp(req.socket.remoteAddress);
  }
  const header = config.header;
  const trusted = new BlockList();
  for (const cidr of config.trustedProxies.map(parseCidr)) trusted.addSubnet(cidr.address, cidr.prefix, cidr.family);

  return (req) => {
    const peer = stripZone(req.socket.remoteAddress ?? "");
    const version = isIP(peer);
    const claimed = lastValue(req.headers[header]);
    if (claimed !== undefined) {
      if (version !== 0 && trusted.check(peer, version === 4 ? "ipv4" : "ipv6")) {
        const ip = normalizeIp(claimed);
        // Un valor que no es una IP no estrena clave: cae en la del proxy.
        if (ip !== UNKNOWN_IP) return ip;
      } else {
        onIgnoredHeader?.();
      }
    }
    return normalizeIp(peer);
  };
}
