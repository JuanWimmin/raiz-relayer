/**
 * Suite adversarial de la clave de IP, de lo que llega a los logs y a la base,
 * y del índice de eventos. Salió de la revisión de la entrega E1 (antes de
 * etiquetar la 0.4.0) y se queda como suite permanente: cada test es un intento
 * concreto de romper una afirmación del modelo de amenazas (TM-LIM-01,
 * TM-LOG-01, TM-DB-01, TM-EVT-01, TM-EVT-02 y TM-EVT-03, en
 * docs/threat-model.claims.json) o una frase de la documentación que la rodea.
 *
 * Cómo leerlo:
 *  - Un test con el identificador entre corchetes en su nombre respalda esa
 *    afirmación y cuenta en el informe (scripts/claims-report.mjs). Son los que
 *    fijan lo que la revisión encontró y se corrigió, y los que cubren lo que al
 *    respaldo de esa afirmación le faltaba (una conexión real, un 429).
 *  - «sonda» en el nombre, con el identificador sin corchetes: un ataque que se
 *    intentó y no entró, o un comportamiento que es así por diseño. No cuenta
 *    en el informe: esa afirmación ya tiene quien la respalde.
 *  - «Al margen» en el nombre: lo que se pone a prueba no es una de las seis
 *    afirmaciones, sino otra frase de la documentación, que el test cita. Si la
 *    frase declara un límite, el test afirma ese límite tal como está escrito.
 *  - «Control» en un comentario: comprueba que el montaje hace lo que el test
 *    supone (que la petición llegó, que el ataque se ejecutó de verdad).
 *
 * test/claims/model.test.ts lee este archivo entero: una etiqueta entre
 * corchetes cuenta como cita esté donde esté, también en un comentario.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { Address, StrKey, nativeToScVal, type rpc as sdkRpc, xdr } from "@stellar/stellar-sdk";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { createBackup } from "../../src/db/backup.js";
import { decodeEvent } from "../../src/events/decode.js";
import { EventIndexer, type SourceReport } from "../../src/events/indexer.js";
import { eventSourcesFor } from "../../src/events/sources.js";
import { EventStore } from "../../src/events/store.js";
import { formatInviteCode, generateInviteCode } from "../../src/invites/code.js";
import { ClientPseudonyms } from "../../src/pseudonym.js";
import { memoryState, sqliteState } from "../../src/state.js";
import { MERCHANT_NAME, captureLogs, freshAddr, fromIp, makeApp, merchantBody, testEnv } from "../helpers/app.js";
import { fakeClock, freshDatabase } from "../helpers/db.js";
import {
  FakeEventsRpc,
  type FakeRpcOptions,
  MERCHANT,
  POOL,
  TERRITORY_A,
  TREASURY,
  VISITOR,
  endOfLedger,
  eventId,
  executionEvent,
  paymentEvent,
  recordingLogger,
} from "../helpers/events.js";
import { operatorKey } from "../helpers/operator.js";
import { tmpDir } from "../helpers/tmp.js";

type Line = Record<string, unknown>;
type RawEvent = sdkRpc.Api.RawEventResponse;

/* ------------------------------------------------------------------ */
/* Conexiones reales: lo que `inject` no ejercita.                    */
/* ------------------------------------------------------------------ */

/** Modo socket, como viene por defecto: sin cabecera ni proxies. */
const SOCKET_MODE = { CLIENT_IP_SOURCE: "socket", CLIENT_IP_HEADER: "", TRUSTED_PROXY_CIDRS: "" };
/** El proxy de confianza de los tests (TRUSTED_PROXY_CIDRS=127.0.0.1/32). */
const PROXY = "127.0.0.1";
/** Un cliente que llega directo, sin pasar por el proxy: otra dirección de loopback. */
const DIRECT = "127.0.0.2";
const CLIENT_IP = "203.0.113.10";
const CLIENT_IP_V6 = "2001:db8:1:2:aaaa::1";

async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ port: 0, host: "127.0.0.1" });
  return (app.server.address() as net.AddressInfo).port;
}

/** Una petición HTTP/1.1 escrita a mano, byte a byte. */
function http(requestLine: string, headers: string[] = [], body = "", opts: { keepAlive?: boolean } = {}): string {
  const lines = [`${requestLine} HTTP/1.1`, "Host: relayer.example.test", ...(opts.keepAlive === true ? [] : ["Connection: close"]), ...headers];
  return `${lines.join("\r\n")}\r\n\r\n${body}`;
}

/** Abre una conexión de verdad, escribe esos bytes y devuelve lo que contestó el servidor hasta que se cerró. */
function exchange(port: number, request: string, opts: { from?: string; abortAfterMs?: number } = {}): Promise<string> {
  return new Promise((resolve) => {
    let reply = "";
    const socket = net.connect({ port, host: "127.0.0.1", ...(opts.from === undefined ? {} : { localAddress: opts.from }) }, () => {
      socket.write(request, "latin1");
      if (opts.abortAfterMs !== undefined) setTimeout(() => socket.destroy(), opts.abortAfterMs);
    });
    socket.setTimeout(3_000, () => socket.destroy());
    socket.on("data", (chunk) => {
      reply += chunk.toString("latin1");
    });
    // Una petición rota puede acabar en ECONNRESET: lo que cuenta es lo que se llegó a leer.
    socket.on("error", () => undefined);
    socket.on("close", () => resolve(reply));
  });
}

const statusOf = (reply: string): number => Number(/^HTTP\/1\.[01] (\d{3})/.exec(reply)?.[1] ?? 0);
const incoming = (lines: Line[]): Line[] => lines.filter((line) => line["msg"] === "incoming request");
const clientOf = (line: Line): unknown => (line["req"] as { client?: unknown } | undefined)?.client;

describe("TM-LIM-01: el cliente no elige su clave de IP", () => {
  it(
    "[TM-LIM-01] en modo socket y por una conexión real, ninguna cabecera cambia la clave (repetida, con otras mayúsculas, con varios valores)",
    async () => {
      const logs = captureLogs();
      const state = memoryState();
      const app = await makeApp({ env: SOCKET_MODE, logger: logs.logger, state });
      const port = await listen(app);

      const spoofs: string[][] = [
        [],
        ["X-Forwarded-For: 203.0.113.10"],
        ["Fly-Client-IP: 203.0.113.10", "FLY-CLIENT-IP: 203.0.113.11"],
        ["X-Forwarded-For: 203.0.113.10", "X-Forwarded-For: 203.0.113.11", "X-Real-IP: 203.0.113.12"],
        ["Forwarded: for=203.0.113.10;proto=https", "True-Client-IP: 203.0.113.10", "CF-Connecting-IP: 203.0.113.10", "X-Client-IP: 203.0.113.10", "X-Cluster-Client-IP: 203.0.113.10"],
      ];
      for (const headers of spoofs) {
        const reply = await exchange(port, http("GET /v1/live", headers), { from: DIRECT });
        expect(statusOf(reply), "¿se pudo abrir la conexión desde 127.0.0.2?").toBe(200);
      }
      // Una sola clave para las cinco: la de la dirección de la conexión.
      const expected = new ClientPseudonyms(state.salts).of(DIRECT);
      expect(incoming(logs.lines()).map(clientOf)).toEqual(spoofs.map(() => expected));
    },
    30_000,
  );

  it(
    "[TM-LIM-01] en modo cabecera y por una conexión real desde el proxy, la clave es la del último valor válido o la del proxy; nunca una nueva",
    async () => {
      const logs = captureLogs();
      const state = memoryState();
      const app = await makeApp({ logger: logs.logger, state });
      const port = await listen(app);

      /** Cabeceras tal como llegan por el cable, y la IP normalizada de la que debe salir la clave. */
      const cases: [string[], string][] = [
        [["Fly-Client-IP: 203.0.113.10"], "203.0.113.10"],
        // La misma cabecera en dos líneas: vale la última, que es la que añade el proxy.
        [["Fly-Client-IP: 198.51.100.1", "Fly-Client-IP: 203.0.113.10"], "203.0.113.10"],
        [["fly-client-ip: 198.51.100.1", "FLY-CLIENT-IP: 203.0.113.10"], "203.0.113.10"],
        [["Fly-Client-IP: 198.51.100.1,198.51.100.2 ,\t203.0.113.10 "], "203.0.113.10"],
        // La misma IP escrita de otras formas no es otra clave.
        [["Fly-Client-IP: ::ffff:203.0.113.10"], "203.0.113.10"],
        [["Fly-Client-IP: ::FFFF:CB00:710A"], "203.0.113.10"],
        [["Fly-Client-IP: 203.0.113.10%eth0"], "203.0.113.10"],
        [["Fly-Client-IP: 2001:db8:1:2::1"], "2001:db8:1:2::/64"],
        [["Fly-Client-IP: 2001:0DB8:0001:0002:FFFF:FFFF:FFFF:FFFF"], "2001:db8:1:2::/64"],
        [["Fly-Client-IP: 2001:db8:1:2::9%25eth0"], "2001:db8:1:2::/64"],
        // Lo que no es una IP no estrena clave: cae en la del proxy.
        [["Fly-Client-IP: 203.0.113.10:4444"], PROXY],
        [["Fly-Client-IP: [2001:db8:1:2::1]"], PROXY],
        [["Fly-Client-IP: [2001:db8:1:2::1]:4444"], PROXY],
        [["Fly-Client-IP: 203.0.113.10,"], PROXY],
        [["Fly-Client-IP: 203.0.113.10 198.51.100.1"], PROXY],
        [["Fly-Client-IP: 0xCB.0.113.10"], PROXY],
        [["Fly-Client-IP: 3405803786"], PROXY],
        [["Fly-Client-IP: 203.0.113.010"], PROXY],
        [["Fly-Client-IP: 203.0.113.10/32"], PROXY],
        [["Fly-Client-IP: unknown"], PROXY],
        // Otras cabeceras, o la misma con otro nombre, no cuentan.
        [["Fly_Client_IP: 198.51.100.9"], PROXY],
        [["X-Forwarded-For: 198.51.100.9", "X-Real-IP: 198.51.100.9", "Forwarded: for=198.51.100.9"], PROXY],
        [[], PROXY],
      ];
      for (const [headers] of cases) {
        expect(statusOf(await exchange(port, http("GET /v1/live", headers))), headers.join(" | ")).toBe(200);
      }
      const pseudonyms = new ClientPseudonyms(state.salts);
      const seen = incoming(logs.lines()).map(clientOf);
      expect(seen).toHaveLength(cases.length);
      cases.forEach(([headers, ip], i) => expect(seen[i], headers.join(" | ")).toBe(pseudonyms.of(ip)));

      // Y quien llega directo (no es el proxy) con la cabecera escrita: vale su conexión.
      expect(statusOf(await exchange(port, http("GET /v1/live", ["Fly-Client-IP: 203.0.113.10"]), { from: DIRECT }))).toBe(200);
      expect(clientOf(incoming(logs.lines()).at(-1) as Line)).toBe(pseudonyms.of(DIRECT));
    },
    30_000,
  );

  it(
    "[TM-LIM-01] por una misma conexión del proxy (keep-alive), cada petición lleva la clave de su propia cabecera y no hereda la de la anterior",
    async () => {
      const logs = captureLogs();
      const state = memoryState();
      const app = await makeApp({ logger: logs.logger, state });
      const port = await listen(app);

      // Un proxy reutiliza sus conexiones: por la misma pasan peticiones de clientes distintos.
      const sequence: [string[], string][] = [
        [["Fly-Client-IP: 203.0.113.10"], "203.0.113.10"],
        [["Fly-Client-IP: 198.51.100.7"], "198.51.100.7"],
        [[], PROXY],
        [["Fly-Client-IP: 203.0.113.10"], "203.0.113.10"],
        [["Fly-Client-IP: no-es-una-ip"], PROXY],
        [["Fly-Client-IP: 2001:db8:1:2::1"], "2001:db8:1:2::/64"],
      ];
      const pipelined = sequence.map(([headers], i) => http("GET /v1/live", headers, "", { keepAlive: i < sequence.length - 1 })).join("");
      const reply = await exchange(port, pipelined);
      expect(reply.match(/HTTP\/1\.1 200 OK/g)).toHaveLength(sequence.length);

      const pseudonyms = new ClientPseudonyms(state.salts);
      expect(incoming(logs.lines()).map(clientOf)).toEqual(sequence.map(([, ip]) => pseudonyms.of(ip)));
    },
    30_000,
  );

  it("[TM-LIM-01] un cliente no multiplica su cupo escribiendo su IP de otra forma (IPv4 dentro de IPv6, otra dirección de su /64, zona, mayúsculas)", async () => {
    const app = await makeApp({ env: { FAUCET_PER_IP_DAILY: "1" } });
    const faucet = async (ip: string): Promise<number> =>
      (await app.inject({ method: "POST", url: "/v1/faucet", headers: fromIp(ip), payload: { address: freshAddr() } })).statusCode;

    expect(await faucet("203.0.113.10")).toBe(200);
    for (const same of ["::ffff:203.0.113.10", "::FFFF:cb00:710a", "0:0:0:0:0:ffff:203.0.113.10", " 203.0.113.10 ", "203.0.113.10%7"]) {
      expect(await faucet(same), same).toBe(429);
    }
    expect(await faucet("2001:db8:1:2::1")).toBe(200);
    for (const same of ["2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:0DB8:1:2::", "2001:db8:1:2:0:0:203.0.113.10", "2001:db8:1:2::1%eth0"]) {
      expect(await faucet(same), same).toBe(429);
    }
  });
});

describe("Al margen de las seis afirmaciones: el limitador por IP y minuto", () => {
  it("Al margen (docs/threat-model.md § Qué lo acota, «en cualquier ruta (los 404 también cuentan)»): lo que se rechaza antes de llegar a una ruta también cuenta en el cupo por IP, sale con el sobre de error y deja su línea de log, sin la IP", async () => {
    const logs = captureLogs();
    const state = memoryState();
    const app = await makeApp({ env: { RATE_PER_IP_PER_MINUTE: "2" }, logger: logs.logger, state });
    const burst = async (ip: string, request: InjectOptions): Promise<LightMyRequestResponse[]> => {
      const responses: LightMyRequestResponse[] = [];
      for (let i = 0; i < 5; i += 1) responses.push(await app.inject({ ...request, headers: { ...request.headers, ...fromIp(ip) } }));
      return responses;
    };
    const statuses = (responses: LightMyRequestResponse[]): number[] => responses.map((res) => res.statusCode);
    const codes = (responses: LightMyRequestResponse[]): unknown[] => responses.map((res) => (res.json() as { error?: { code?: unknown } }).error?.code);

    // Control: una ruta que no existe cuenta en el cubo de la IP, y a la tercera responde 429.
    const notFound = await burst("203.0.113.20", { method: "GET", url: "/v1/no-existe" });
    expect(statuses(notFound)).toEqual([404, 404, 429, 429, 429]);

    /* Tres peticiones que Fastify rechaza antes de llegar a un handler:
     *  - una URL mal formada: la rechaza el router, sin ciclo de vida;
     *  - un cuerpo JSON roto hacia una ruta que no existe: falla al leer el cuerpo;
     *  - un QUERY sin Content-Type: se rechaza antes de buscar manejador. */
    const badUrl = await burst("203.0.113.21", { method: "GET", url: "/v1/%zz" });
    const badBody = await burst("203.0.113.22", { method: "POST", url: "/v1/no-existe", headers: { "content-type": "application/json" }, payload: "{" });
    const query = await burst("203.0.113.23", { method: "QUERY", url: "/v1/live" });
    expect(statuses(badUrl), "URL mal formada").toEqual([400, 400, 429, 429, 429]);
    expect(statuses(badBody), "JSON roto hacia una ruta que no existe").toEqual([400, 400, 429, 429, 429]);
    expect(statuses(query), "QUERY sin Content-Type").toEqual([400, 400, 429, 429, 429]);

    // Todas con el sobre de error de siempre, y la URL rota no vuelve en la respuesta.
    for (const res of [...notFound, ...badUrl, ...badBody, ...query]) expect(res.json(), res.body).toMatchObject({ ok: false });
    expect(codes(badUrl)).toEqual(["VALIDATION_ERROR", "VALIDATION_ERROR", "RATE_LIMITED", "RATE_LIMITED", "RATE_LIMITED"]);
    expect(badUrl.map((res) => res.body).join("")).not.toContain("%zz");

    // Una línea de log por petición. La de la URL rota lleva el seudónimo de su cliente y el resultado; ninguna, la IP.
    const lines = logs.lines();
    expect(incoming(lines)).toHaveLength(20);
    const unrouted = lines.filter((line) => line["msg"] === "petición rechazada sin llegar a una ruta");
    expect(unrouted.map((line) => (line["res"] as { statusCode?: unknown } | undefined)?.statusCode)).toEqual([400, 400, 429, 429, 429]);
    expect(unrouted.map(clientOf)).toEqual(Array(5).fill(new ClientPseudonyms(state.salts).of("203.0.113.21")));
    expect(logs.text()).not.toContain("203.0.113");
    expect(logs.text()).not.toContain("%zz");
  });

  it(
    "Al margen (la misma frase), por una conexión real: un `Expect` que no es 100-continue, un método sin ruta y una URL mal formada también cuentan en el cupo y salen con el sobre de error",
    async () => {
      const app = await makeApp({ env: { RATE_PER_IP_PER_MINUTE: "2" } });
      const port = await listen(app);
      /* A un `Expect` que no es 100-continue, Node contesta él solo con un 417, sin pasar por la app.
       * src/app.ts se lo pasa a la app, para que cuente en el cupo como cualquier otra petición. */
      const shapes: [string, (ip: string) => string, number][] = [
        ["Expect que no es 100-continue", (ip) => http("GET /v1/live", [`Fly-Client-IP: ${ip}`, "Expect: algo-raro"]), 200],
        ["método sin ruta", (ip) => http("PROPFIND /v1/live", [`Fly-Client-IP: ${ip}`]), 404],
        ["URL mal formada", (ip) => http("GET /v1/%zz", [`Fly-Client-IP: ${ip}`]), 400],
      ];
      for (const [i, [what, request, first]] of shapes.entries()) {
        const ip = `203.0.113.${30 + i}`;
        const replies: string[] = [];
        for (let n = 0; n < 4; n += 1) replies.push(await exchange(port, request(ip)));
        expect(replies.map(statusOf), what).toEqual([first, first, 429, 429]);
        const refused = first === 200 ? replies.slice(2) : replies;
        for (const reply of refused) expect(reply, what).toContain('"ok":false');
      }
    },
    30_000,
  );
});

/* ------------------------------------------------------------------ */
/* Logs y base: una batería de peticiones raras, por el cable.        */
/* ------------------------------------------------------------------ */

/**
 * Todo lo que se le ocurre a un cliente para dejar un dato suyo escrito: en la
 * URL, en cabeceras, en cuerpos a medias, en peticiones que no son HTTP. El
 * relayer es el real, con su base en disco y el logger al nivel `trace`.
 */
async function battery() {
  const dir = tmpDir();
  const db = freshDatabase(dir);
  const state = sqliteState(db);
  state.operatorKeys.sync([operatorKey()]);
  const logs = captureLogs();
  const app = await makeApp({ state, logger: logs.logger });
  const port = await listen(app);

  const code = generateInviteCode();
  const typed = formatInviteCode(code);
  const name = encodeURIComponent(MERCHANT_NAME);
  const body = JSON.stringify(merchantBody());
  const proxied = `Fly-Client-IP: ${CLIENT_IP}`;
  const json = (payload: string): string[] => [proxied, "Content-Type: application/json", `Content-Length: ${Buffer.byteLength(payload)}`];
  const brokenRedeem = `{"code":"${typed}","address":`;

  const wire: [string, string, { from?: string; abortAfterMs?: number }?][] = [
    ["URL mal formada", http(`GET /v1/%zz/${name}?lat=10421500&code=${typed}`, [proxied])],
    ["método que Fastify no sirve", http(`PROPFIND /v1/comercios/${name}?lng=-75547800`, [proxied])],
    ["QUERY", http(`QUERY /v1/live?code=${typed}`, [proxied])],
    ["HEAD", http(`HEAD /v1/live?nombre=${name}`, [proxied])],
    ["OPTIONS *", http("OPTIONS *", [proxied, `X-Nombre: ${MERCHANT_NAME}`])],
    ["URL en forma absoluta", http(`GET http://relayer.example.test/v1/live?nombre=${name}`, [proxied])],
    ["Expect: 100-continue", http("POST /v1/register-merchant", [...json(body), "Expect: 100-continue"], body)],
    ["trozos mal formados", http("POST /v1/register-merchant", [proxied, "Content-Type: application/json", "Transfer-Encoding: chunked"], `ZZ\r\n${body}\r\n0\r\n\r\n`)],
    ["cuerpo cortado a la mitad", http("POST /v1/register-merchant", [proxied, "Content-Type: application/json", "Content-Length: 4000"], body.slice(0, 70)), { abortAfterMs: 150 }],
    ["cabeceras enormes", http("GET /v1/live", [proxied, `X-Relleno: ${`${MERCHANT_NAME} 10421500 `.repeat(1_200)}`])],
    ["cabecera con un byte nulo", http("GET /v1/live", [proxied, `X-Dato: ${MERCHANT_NAME}\u0000`])],
    ["Upgrade", http(`GET /v1/live?nombre=${name}`, [proxied, "Connection: Upgrade", "Upgrade: websocket"], "", { keepAlive: true }), { abortAfterMs: 300 }],
    ["CONNECT", `CONNECT aurelio.example.test:443 HTTP/1.1\r\nHost: aurelio.example.test:443\r\n${proxied}\r\n\r\n`, { abortAfterMs: 300 }],
    ["dos peticiones en una escritura", http(`GET /v1/live?nombre=${name}`, [proxied], "", { keepAlive: true }) + http(`GET /v1/no-existe/${typed}`, [proxied])],
    ["canje con JSON roto", http("POST /v1/invites/redeem", json(brokenRedeem), brokenRedeem)],
    ["canje con otro tipo de contenido", http(`POST /v1/invites/redeem?code=${typed}`, [proxied, "Content-Type: text/plain", `Content-Length: ${typed.length}`], typed)],
    ["HTTP/1.0 sin Host", `GET /v1/live?nombre=${name} HTTP/1.0\r\n${proxied}\r\n\r\n`],
    ["línea de petición rota", `GET /v1/live?nombre=${MERCHANT_NAME} 10421500\r\n\r\n`],
    // Lo mismo desde un cliente que llega directo: su cabecera se ignora, y su dirección tampoco se escribe.
    ["directo", http(`GET /v1/live?nombre=${name}`, [`Fly-Client-IP: ${CLIENT_IP}`]), { from: DIRECT }],
    ["directo, ruta que no existe", http(`POST /v1/comercios/${name}`, ["Fly-Client-IP: 198.51.100.77", "Content-Type: application/json", `Content-Length: ${Buffer.byteLength(body)}`], body), { from: DIRECT }],
  ];
  const replies: [string, number][] = [];
  for (const [what, request, opts] of wire) replies.push([what, statusOf(await exchange(port, request, opts))]);

  // Y lo que sí es una petición normal: un faucet, un canje de un código que nadie emitió, un registro
  // desde una conexión directa y un faucet con basura en la cabecera que escribe el proxy.
  const faucetAddress = freshAddr();
  const inject = [
    await app.inject({ method: "POST", url: "/v1/faucet", headers: fromIp(CLIENT_IP), payload: { address: faucetAddress } }),
    await app.inject({ method: "POST", url: "/v1/invites/redeem", headers: fromIp(CLIENT_IP_V6), payload: { code: typed, address: freshAddr() } }),
    await app.inject({ method: "POST", url: "/v1/register-merchant", payload: merchantBody(), remoteAddress: "198.51.100.77" }),
    await app.inject({ method: "POST", url: "/v1/faucet", headers: { "fly-client-ip": `MARCADOR-${CLIENT_IP}` }, payload: { address: freshAddr() } }),
  ].map((res) => res.statusCode);

  return { dir, db, state, logs, port, code, typed, replies, inject, faucetAddress };
}

describe("TM-LOG-01: lo que llega a los logs", () => {
  it(
    "sonda TM-LOG-01: peticiones raras por una conexión real (URL rota, métodos sin ruta, cuerpos a medias, cabeceras enormes, tuberías) no dejan IP, nombre, coordenadas ni código",
    async () => {
      const { logs, port, code, typed, replies, inject } = await battery();
      const lines = logs.lines();
      const text = logs.text();

      // Control: la batería llegó al servidor, hubo peticiones atendidas y peticiones que el parser rechazó.
      expect(inject).toEqual([200, 404, 200, 200]);
      expect(Object.fromEntries(replies)).toMatchObject({ "URL mal formada": 400, HEAD: 404, "cabeceras enormes": 431, directo: 200, "canje con JSON roto": 400 });
      expect(incoming(lines).length).toBeGreaterThanOrEqual(14);
      expect(lines.filter((line) => String(line["msg"]).startsWith("client ")).length).toBeGreaterThanOrEqual(3);

      const forbidden = [
        "203.0.113",
        "198.51.100",
        "2001:db8",
        "db8:1:2",
        "aaaa::1",
        DIRECT,
        "MARCADOR",
        MERCHANT_NAME,
        "Cafe Don",
        "Cafe%20Don",
        "Aurelio",
        "10421500",
        "75547800",
        code,
        typed,
        typed.toLowerCase(),
        code.slice(0, 10),
        code.slice(10),
        "example.test",
        "Relleno",
        "nombre=",
        "lat=",
        "lng=",
        "code=",
        "rawPacket",
      ];
      for (const fragment of forbidden) expect(text, `aparece «${fragment}»`).not.toContain(fragment);
      expect(text.toLowerCase()).not.toContain("aurelio");
      for (const field of ['"remoteAddress"', '"remotePort"', '"host"', '"hostname"', '"url"', '"headers"', '"body"', '"ip"']) {
        expect(text, `aparece el campo ${field}`).not.toContain(field);
      }
      // De una petición solo se escribe método, ruta registrada y seudónimo.
      for (const line of lines.filter((l) => l["req"] !== undefined)) {
        const req = line["req"] as Record<string, unknown>;
        expect(Object.keys(req).filter((key) => !["client", "method", "route"].includes(key))).toEqual([]);
        if (req["client"] !== undefined) expect(req["client"]).toMatch(/^[A-Za-z0-9_-]{22}$/);
      }
      // La única dirección escrita es la del propio servidor, en su línea de arranque.
      const withLoopback = lines.filter((line) => JSON.stringify(line).includes("127.0.0."));
      expect(withLoopback.map((line) => line["msg"])).toEqual([`Server listening at http://127.0.0.1:${port}`]);
    },
    30_000,
  );

  it("[TM-LOG-01] un 429 del limitador por IP y uno de un cupo diario tampoco dejan la IP ni lo que mandó el cliente", async () => {
    const logs = captureLogs();
    const app = await makeApp({ env: { RATE_PER_IP_PER_MINUTE: "3", FAUCET_PER_IP_DAILY: "1" }, logger: logs.logger });
    const client = fromIp(CLIENT_IP);
    const live = `/v1/live?nombre=${encodeURIComponent(MERCHANT_NAME)}&lat=10421500`;
    const responses = [
      await app.inject({ method: "POST", url: "/v1/faucet", headers: client, payload: { address: freshAddr() } }),
      await app.inject({ method: "POST", url: "/v1/faucet", headers: client, payload: { address: freshAddr() } }),
      await app.inject({ method: "GET", url: live, headers: client }),
      await app.inject({ method: "GET", url: live, headers: client }),
      await app.inject({ method: "POST", url: `/v1/comercios/${encodeURIComponent(MERCHANT_NAME)}`, headers: client, payload: merchantBody() }),
    ];
    // Los dos 429: el del cupo diario por IP y el del limitador por minuto (también en una ruta que no existe).
    expect(responses.map((r) => r.statusCode)).toEqual([200, 429, 200, 429, 429]);
    expect((responses[1]?.json() as { error: { message: string } }).error.message).toContain("Cupo agotado");
    expect((responses[3]?.json() as { error: { message: string } }).error.message).toContain("Demasiadas requests desde esta IP");

    const text = logs.text();
    expect(incoming(logs.lines())).toHaveLength(5);
    for (const fragment of ["203.0.113", MERCHANT_NAME, "Aurelio", "Cafe%20Don", "10421500", "75547800", "nombre=", "comercios"]) {
      expect(text, `aparece «${fragment}»`).not.toContain(fragment);
    }
  });
});

describe("TM-DB-01: lo que queda en la base", () => {
  it(
    "sonda TM-DB-01: tras la misma batería, ni la dirección de una conexión real ni lo que vino en la cabecera están en las tablas, el archivo, el WAL o un respaldo",
    async () => {
      const { dir, db, code, typed, inject, faucetAddress } = await battery();
      expect(inject).toEqual([200, 404, 200, 200]);

      // Lo que SÍ hay: una fila por cliente y cupo, con un seudónimo por clave.
      const perIp = db.prepare<{ bucket: string; key: string }>("SELECT bucket, key FROM quota_windows WHERE bucket LIKE '%:ip-%' ORDER BY bucket, key").all();
      expect([...new Set(perIp.map((row) => row.bucket))]).toEqual(["faucet:ip-day", "redeem:ip-fail", "register:ip-day"]);
      for (const row of perIp) expect(row.key).toMatch(/^[A-Za-z0-9_-]{22}$/);
      // Cuatro clientes distintos: el de la cabecera, el IPv6, el directo y el proxy (la cabecera con basura cayó en su clave).
      expect(new Set(perIp.map((row) => row.key)).size).toBe(4);

      const snapshot = join(dir, "copia.snapshot");
      createBackup(db, snapshot);
      const wal = `${db.path}-wal`;
      const bytes = Buffer.concat([readFileSync(db.path), existsSync(wal) ? readFileSync(wal) : Buffer.alloc(0), readFileSync(snapshot)]).toString("latin1");
      const tables = db.prepare<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all();
      const dumps = tables.map(
        (t) => `${t.name}: ${JSON.stringify(db.prepare(`SELECT * FROM "${t.name}"`).all(), (_k, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : v))}`,
      );
      const dump = dumps.join("\n");
      // Control: el escaneo encuentra lo que sí se guarda.
      expect(bytes).toContain(faucetAddress);
      expect(dump).toContain(faucetAddress);
      expect(bytes).toContain((perIp[0] as { key: string }).key);
      // El seudónimo solo está donde dice docs/data-inventory.md: en `quota_windows`. Ni el diario de tareas ni la auditoría lo copian.
      const withPseudonym = dumps.filter((table) => perIp.some((row) => table.includes(row.key))).map((table) => table.slice(0, table.indexOf(":")));
      expect(withPseudonym).toEqual(["quota_windows"]);

      const forbidden = ["203.0.113", "198.51.100", "2001:db8", "2001:0db8", "db8:1:2", "aaaa::1", "::ffff", "127.0.0.", "MARCADOR", "example.test", code, typed, typed.toLowerCase()];
      for (const fragment of forbidden) {
        expect(dump, `las tablas contienen «${fragment}»`).not.toContain(fragment);
        expect(bytes, `el archivo, el WAL o el respaldo contienen «${fragment}»`).not.toContain(fragment);
      }
    },
    30_000,
  );
});

/* ------------------------------------------------------------------ */
/* Índice de eventos.                                                 */
/* ------------------------------------------------------------------ */

const T0 = Date.UTC(2026, 11, 9, 15, 0, 0);
const SOURCES = eventSourcesFor({ pool: POOL, treasury: TREASURY });
const PAYMENTS = SOURCES[0] as (typeof SOURCES)[number];
const ALL = { throughLedger: 2_147_483_647, limit: 100_000 };

function setupIndex(opts: { rpc?: FakeRpcOptions } = {}) {
  const db = freshDatabase();
  const clock = fakeClock(T0);
  const store = new EventStore(db, { now: clock.now });
  const rpc = new FakeEventsRpc(opts.rpc);
  const log = recordingLogger();
  const indexer = new EventIndexer({ rpc, store, sources: SOURCES, logger: log.logger });
  return { db, store, rpc, log, indexer };
}

const storedIds = (store: EventStore, kind?: string): string[] => store.list({ ...ALL, kind }).map((e) => e.id);
const report = (reports: SourceReport[], kind: string): SourceReport => reports.find((r) => r.kind === kind) as SourceReport;
const toPool = (request: sdkRpc.Api.GetEventsRequest): boolean => request.filters[0]?.contractIds?.[0] === POOL;
const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

interface EventsBody {
  events: { id: string; ledger: number; payload: Record<string, string> }[];
  nextAfter: string | null;
  throughLedger: number | null;
  complete: boolean;
  sources: { kind: string; contractId: string; active: boolean; startLedger: number; lastLedger: number | null }[];
  gaps: { kind: string; fromLedger: number; toLedger: number; reason: string }[];
  gapCount: number;
}
const getEvents = async (app: FastifyInstance, query = ""): Promise<EventsBody> =>
  (await app.inject({ method: "GET", url: `/v1/events${query}` })).json() as EventsBody;
const ids = (body: EventsBody): string[] => body.events.map((e) => e.id);

describe("TM-EVT-01: cada evento, una sola vez", () => {
  it("sonda TM-EVT-01: un RPC que repite en cada página eventos de la anterior (páginas solapadas) no deja nada dos veces", async () => {
    const events = Array.from({ length: 450 }, (_, i) => paymentEvent({ ledger: 2_000 + Math.floor(i / 3), tx: i % 3 }, { amount: BigInt(i + 1) }));
    const { db, store, rpc, indexer } = setupIndex({ rpc: { latest: 5_000, events } });
    const sorted = [...events].sort(byId);
    // Cada página pedida por cursor trae delante los 25 eventos anteriores a ese cursor.
    rpc.tamper = (page, request) => {
      const cursor = request.cursor;
      if (!toPool(request) || cursor === undefined) return page;
      return { ...page, events: [...sorted.filter((e) => e.id <= cursor).slice(-25), ...(page.events ?? [])] };
    };

    const payment = report(await indexer.tick(), "payment");
    expect(payment).toMatchObject({ outcome: "caught-up", inserted: 450, duplicates: 50, gaps: 0 });
    expect(storedIds(store, "payment")).toEqual(sorted.map((e) => e.id));
    expect(db.prepare<{ n: number }>("SELECT count(*) AS n FROM events").get()).toEqual({ n: 450 });
  });

  it("sonda TM-EVT-01: una transacción con más eventos de los que caben en una página (el corte cae dentro de ella) queda entera y una sola vez", async () => {
    const events = Array.from({ length: 250 }, (_, index) => paymentEvent({ ledger: 3_000, tx: 1, index }, { amount: BigInt(index + 1) }));
    const { db, store, rpc, indexer } = setupIndex({ rpc: { latest: 5_000, events } });

    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 250, duplicates: 0, pages: 2 });
    expect(rpc.requestsTo(POOL)[1]).toMatchObject({ cursor: eventId(3_000, 1, 199) });
    const rows = store.list({ ...ALL, kind: "payment" });
    expect(rows.map((e) => e.eventIndex)).toEqual(Array.from({ length: 250 }, (_, i) => i));
    expect(new Set(rows.map((e) => e.txHash)).size).toBe(1);
    // Una segunda pasada no trae nada.
    expect(report(await indexer.tick(), "payment")).toMatchObject({ inserted: 0, duplicates: 0 });
    expect(db.prepare<{ n: number }>("SELECT count(*) AS n FROM events").get()).toEqual({ n: 250 });
  });

  it("[TM-EVT-01] un cursor que retrocede dentro del mismo ledger se rechaza como cualquier otro retroceso (CURSOR_REGRESSED): nada entra dos veces y la fuente se detiene avisando", async () => {
    /* docs/operations.md § Cuando una fuente se detiene: `CURSOR_REGRESSED` = «El cursor que devolvió queda
     * por detrás de lo que ya estaba leído, también dentro de un mismo ledger», y la fuente se detiene con
     * una línea de nivel `error`. */

    // 1. En el almacén: dos confirmaciones seguidas, la segunda con un cursor anterior del mismo ledger.
    const direct = setupIndex();
    const source = direct.store.createSource(PAYMENTS, 1_000);
    const ahead = eventId(2_000, 200);
    const behind = eventId(2_000, 10);
    direct.store.commit(source.id, { expectedCursor: null, cursor: ahead, lastLedger: 1_999, events: [] });
    let rejected: unknown;
    try {
      direct.store.commit(source.id, { expectedCursor: ahead, cursor: behind, lastLedger: 1_999, events: [] });
    } catch (e) {
      rejected = e;
    }
    expect(rejected).toMatchObject({ code: "CURSOR_REGRESSED" });
    expect(direct.store.source(POOL, "payment")?.cursor).toBe(ahead);
    // Control: el mismo cursor otra vez no es un retroceso (en la punta, el RPC lo repite hasta que cierra otro ledger).
    expect(direct.store.commit(source.id, { expectedCursor: ahead, cursor: ahead, lastLedger: 1_999, events: [] })).toEqual({ inserted: 0, duplicates: 0, gaps: 0 });

    // 2. Con el indexador: un ledger con 450 pagos y un RPC que, pasado el pago 200, contesta siempre con el
    //    cursor del pago 10 y ningún evento.
    const burst = Array.from({ length: 450 }, (_, i) => paymentEvent({ ledger: 2_000, tx: i + 1 }));
    const { store, rpc, indexer, log } = setupIndex({ rpc: { latest: 5_000, events: [...burst, paymentEvent({ ledger: 2_500 })] } });
    const sorted = burst.map((e) => e.id).sort();
    const turnsBackFrom = sorted[199] as string;
    const earlier = sorted[9] as string;
    rpc.tamper = (page, request) => {
      const cursor = request.cursor;
      if (!toPool(request) || cursor === undefined || cursor < turnsBackFrom || cursor > endOfLedger(2_000)) return page;
      return { ...page, events: [], cursor: earlier };
    };
    const passes: SourceReport[] = [];
    for (let pass = 0; pass < 3; pass += 1) passes.push(report(await indexer.tick(), "payment"));

    // Nada queda dos veces, y la fuente no pasa del ledger en el que el RPC la hace retroceder.
    const kept = storedIds(store, "payment");
    expect(kept).toEqual(sorted.slice(0, 200));
    expect(store.source(POOL, "payment")).toMatchObject({ cursor: turnsBackFrom, lastLedger: 1_999 });
    expect(kept).not.toContain(eventId(2_500));
    // Y no se queda yendo y viniendo como si se estuviera poniendo al día: falla en cada pasada y lo dice con
    // nivel `error` al primer fallo y cuando la racha se duplica (la tercera va a `debug`).
    expect(passes.map((pass) => pass.outcome)).toEqual(["failed", "failed", "failed"]);
    expect(log.of("error").map((entry) => [entry.message, entry.fields["code"]])).toEqual([
      ["índice de eventos: la fuente no avanza hasta que alguien lo revise", "CURSOR_REGRESSED"],
      ["índice de eventos: la fuente no avanza hasta que alguien lo revise", "CURSOR_REGRESSED"],
    ]);
    expect(log.of("warn")).toEqual([]);
  });

  it("[TM-EVT-01] el mismo evento (misma transacción y posición) contado con otro id no entra dos veces, y se avisa como algo que no se arregla solo (EVENT_CONFLICT)", async () => {
    const first = paymentEvent({ ledger: 2_000, tx: 1, index: 0 });
    // Mismo ledger, misma transacción y misma posición; solo cambian los bits de la operación dentro del id.
    const packed = (BigInt(2_000) << 32n) | (1n << 12n) | 1n;
    const again: RawEvent = { ...first, id: `${packed.toString().padStart(19, "0")}-0000000000` };
    const { db, rpc, indexer, log } = setupIndex({ rpc: { latest: 5_000, events: [first, again, paymentEvent({ ledger: 2_500 })] } });

    for (let pass = 0; pass < 3; pass += 1) {
      const reports = await indexer.tick();
      expect(report(reports, "payment")).toMatchObject({ outcome: "failed", inserted: 0 });
      expect(report(reports, "execution").outcome).toBe("caught-up");
    }
    // No queda dos veces: la página entera se descarta, y la fuente no avanza.
    expect(db.prepare<{ n: number }>("SELECT count(*) AS n FROM events").get()).toEqual({ n: 0 });
    expect(rpc.requestsTo(POOL).length).toBeGreaterThanOrEqual(3);
    /* docs/operations.md separa dos cosas: lo que el índice no acepta —nivel `error`, «la fuente no avanza
     * hasta que alguien lo revise», con su `code`— y un fallo de red —`warn`, «se reintenta en la próxima
     * pasada»—. Esto no es de red ni se arregla reintentando: va por lo primero, y el error dice con qué
     * evento chocó. */
    expect(log.of("warn")).toEqual([]);
    const errors = log.of("error");
    expect(errors.map((entry) => [entry.message, entry.fields["code"]])).toEqual([
      ["índice de eventos: la fuente no avanza hasta que alguien lo revise", "EVENT_CONFLICT"],
      ["índice de eventos: la fuente no avanza hasta que alguien lo revise", "EVENT_CONFLICT"],
    ]);
    expect(String((errors[0]?.fields["err"] as Error).message)).toContain(`llega con la transacción y la posición de ${first.id}`);
  });

  it("Al margen (docs/api.md § GET /v1/events, «Si cambian las fuentes activas, eso deja de valer»): con `after` no llegan los eventos antiguos de una fuente que entra ni los de una que vuelve; el conjunto de fuentes activas de `sources` lo deja ver, y releer sin `after` los trae", async () => {
    const clock = fakeClock(T0);
    const state = sqliteState(freshDatabase(), { now: clock.now });
    const logger = recordingLogger().logger;

    // El despliegue anterior: otro Pool y otro Treasury. El archivo sale del de los tests, con esos dos contratos.
    const base = JSON.parse(readFileSync(testEnv()["DEPLOYMENTS_FILE"] as string, "utf8")) as Record<string, unknown>;
    const previous = { pool: StrKey.encodeContract(Buffer.alloc(32, 0x21)), treasury: StrKey.encodeContract(Buffer.alloc(32, 0x22)) };
    const file = join(tmpDir(), "deployments-anterior.json");
    writeFileSync(file, JSON.stringify({ ...base, ...previous }));
    const from = (event: RawEvent, contractId: string): RawEvent => ({ ...event, contractId });

    // La cadena: los contratos anteriores emitieron en los ledgers 2000, 3000 y 6000. El Pool del despliegue
    // nuevo ya existía y ya había cobrado un pago (ledger 4000) antes de que el relayer cambiara de despliegue.
    const rpc = new FakeEventsRpc({
      oldest: 1_000,
      latest: 7_000,
      events: [
        from(paymentEvent({ ledger: 2_000 }), previous.pool),
        from(executionEvent({ ledger: 3_000, tx: 1 }), previous.treasury),
        from(paymentEvent({ ledger: 6_000 }), previous.pool),
        paymentEvent({ ledger: 4_000, tx: 2 }),
      ],
    });

    // El relayer con el despliegue anterior, al día.
    const before = await makeApp({ state, now: clock.now, env: { DEPLOYMENTS_FILE: file } });
    await new EventIndexer({ rpc, store: state.events, sources: eventSourcesFor(previous), logger }).tick();
    // Un lector sigue el procedimiento de docs/api.md: primero sin `after`; después, con el id del último recibido.
    const first = await getEvents(before);
    expect(first).toMatchObject({ complete: true, throughLedger: 7_000, nextAfter: null, gapCount: 0 });
    expect(ids(first)).toEqual([eventId(2_000), eventId(3_000, 1), eventId(6_000)]);
    const position = ids(first).at(-1) as string;

    // Cambia el archivo de despliegue y el relayer arranca con él: el indexador real crea las fuentes nuevas
    // donde dice docs/operations.md § Desde dónde empieza (lo más antiguo que conserva el RPC, más el margen).
    rpc.close(500);
    rpc.chain.push(paymentEvent({ ledger: 7_200, tx: 2 }));
    // Los contratos anteriores siguen vivos: el Pool anterior cobra en el ledger 7100, que ya nadie lee.
    rpc.chain.push(from(paymentEvent({ ledger: 7_100, tx: 3 }), previous.pool));
    const after = await makeApp({ state, now: clock.now });
    const reports = await new EventIndexer({ rpc, store: state.events, sources: SOURCES, logger }).tick();
    expect(reports.map((r) => r.outcome)).toEqual(["caught-up", "caught-up"]);

    // El lector sigue con `after`: recibe lo nuevo, pero no el pago del 4000, anterior a lo que ya tenía, y la
    // respuesta no lo marca como hueco. Es el límite que declara docs/api.md.
    const next = await getEvents(after, `?after=${position}`);
    expect(ids(next)).toEqual([eventId(7_200, 2)]);
    expect(next).toMatchObject({ complete: true, gapCount: 0, throughLedger: 7_500 });
    expect(eventId(4_000, 2) < position).toBe(true);

    // Lo nota con lo que ya trae la respuesta: en `sources` hay dos fuentes que no estaban en la anterior.
    const seen = new Set(first.sources.map((s) => `${s.kind} ${s.contractId}`));
    expect(next.sources.filter((s) => !seen.has(`${s.kind} ${s.contractId}`)).map((s) => [s.kind, s.contractId, s.active, s.startLedger])).toEqual([
      ["payment", POOL, true, 1_120],
      ["execution", TREASURY, true, 1_120],
    ]);
    // Las de antes siguen ahí, con `active: false`.
    expect(next.sources.filter((s) => seen.has(`${s.kind} ${s.contractId}`)).map((s) => s.active)).toEqual([false, false]);

    // Relee desde el principio, sin `after`: llega el pago del 4000, y lo que ya tenía vuelve con el mismo id.
    const reread = await getEvents(after);
    expect(reread).toMatchObject({ complete: true, throughLedger: 7_500, gapCount: 0, nextAfter: null });
    expect(ids(reread)).toEqual([eventId(2_000), eventId(3_000, 1), eventId(4_000, 2), eventId(6_000), eventId(7_200, 2)]);
    expect(ids(reread)).toEqual(expect.arrayContaining([...ids(first), ...ids(next)]));

    // Y el relayer vuelve al despliegue anterior. Sus fuentes retoman la lectura donde la dejaron (el 7000) y
    // guardan el pago del 7100, anterior a lo último que el lector ya tiene.
    const last = ids(reread).at(-1) as string;
    const back = await makeApp({ state, now: clock.now, env: { DEPLOYMENTS_FILE: file } });
    const backReports = await new EventIndexer({ rpc, store: state.events, sources: eventSourcesFor(previous), logger }).tick();
    expect(backReports.map((r) => r.outcome)).toEqual(["caught-up", "caught-up"]);
    const resumed = await getEvents(back, `?after=${last}`);
    expect(ids(resumed)).toEqual([]);
    expect(resumed).toMatchObject({ complete: true, gapCount: 0, throughLedger: 7_500 });
    expect(eventId(7_100, 3) < last).toBe(true);

    // En `sources` no aparece ninguna fuente que no estuviera: mirar solo las nuevas no lo notaría. Lo que
    // cambia es cuáles están activas.
    const known = new Set(reread.sources.map((s) => `${s.kind} ${s.contractId}`));
    expect(resumed.sources.filter((s) => !known.has(`${s.kind} ${s.contractId}`))).toEqual([]);
    const active = (body: EventsBody): string[] => body.sources.filter((s) => s.active).map((s) => `${s.kind} ${s.contractId}`).sort();
    expect(active(reread)).toEqual([`execution ${TREASURY}`, `payment ${POOL}`].sort());
    expect(active(resumed)).toEqual([`execution ${previous.treasury}`, `payment ${previous.pool}`].sort());

    // Releer sin `after`, como pide docs/api.md cuando cambia ese conjunto, trae el pago del 7100.
    const full = await getEvents(back);
    expect(full).toMatchObject({ complete: true, throughLedger: 7_500, gapCount: 0, nextAfter: null });
    expect(ids(full)).toEqual([eventId(2_000), eventId(3_000, 1), eventId(4_000, 2), eventId(6_000), eventId(7_100, 3), eventId(7_200, 2)]);
  });
});

describe("TM-EVT-02: lo que no se pudo leer consta como hueco", () => {
  it("[TM-EVT-02] una respuesta con el cursor por delante de su propio `latestLedger` se rechaza (CURSOR_AHEAD): no se da por leído lo que no se leyó, se avisa, y en cuanto el RPC contesta bien la fuente sigue sin perder nada", async () => {
    /** Un ledger al que la cadena no llega en siglos, y que todavía cabe en la forma del cursor. */
    const FAR = 2_000_000_000;
    const clock = fakeClock(T0);
    const state = sqliteState(freshDatabase(), { now: clock.now });
    const app = await makeApp({ state, now: clock.now });
    const rpc = new FakeEventsRpc({ latest: 5_000, events: [paymentEvent({ ledger: 2_000 })] });
    const log = recordingLogger();
    const indexer = new EventIndexer({ rpc, store: state.events, sources: SOURCES, logger: log.logger });
    await indexer.tick();
    const before = state.events.source(POOL, "payment");
    expect(before).toMatchObject({ lastLedger: 5_000 });

    rpc.close(10);
    rpc.chain.push(paymentEvent({ ledger: 5_005 }));
    // UNA respuesta incoherente: dice que el último ledger es el 5010 y devuelve un cursor muy por delante.
    let odd = 0;
    rpc.tamper = (page, request) => {
      if (!toPool(request) || odd > 0) return page;
      odd += 1;
      expect(page.latestLedger).toBe(5_010);
      return { ...page, events: [], cursor: endOfLedger(FAR) };
    };
    const rejected = await indexer.tick();
    expect(odd).toBe(1);
    expect(report(rejected, "payment")).toMatchObject({ outcome: "failed", inserted: 0 });
    expect(report(rejected, "execution").outcome).toBe("caught-up");
    // El cursor no se guarda, y la API no presenta como leído un tramo que no se leyó.
    expect(state.events.source(POOL, "payment")).toMatchObject({ cursor: before?.cursor, lastLedger: 5_000 });
    expect(await getEvents(app)).toMatchObject({ throughLedger: 5_000, complete: true });
    expect(log.of("error").map((entry) => [entry.message, entry.fields["code"]])).toEqual([
      ["índice de eventos: la fuente no avanza hasta que alguien lo revise", "CURSOR_AHEAD"],
    ]);

    // A partir de ahí el RPC contesta bien, y la fuente sigue: entran los cuatro pagos posteriores.
    for (let pass = 0; pass < 3; pass += 1) {
      rpc.close(10);
      rpc.chain.push(paymentEvent({ ledger: rpc.latest, tx: 3 }));
      const reports = await indexer.tick();
      expect(report(reports, "payment").outcome).toBe("caught-up");
      expect(report(reports, "execution").outcome).toBe("caught-up");
    }
    const body = await getEvents(app);
    expect(ids(body)).toEqual([eventId(2_000), eventId(5_005), eventId(5_020, 3), eventId(5_030, 3), eventId(5_040, 3)]);
    expect(body).toMatchObject({ complete: true, gapCount: 0, gaps: [], throughLedger: 5_040 });
    expect(body.sources.find((s) => s.kind === "payment")).toMatchObject({ active: true, lastLedger: 5_040 });
    expect(log.of("warn")).toEqual([]);
  });
});

describe("TM-EVT-03: solo la forma exacta de v1", () => {
  const u32 = (n: number): Buffer => {
    const out = Buffer.alloc(4);
    out.writeUInt32BE(n);
    return out;
  };
  const raw = (value: xdr.ScVal): Buffer => Buffer.from(value.toXdr("base64"), "base64");
  /** Una tupla (`scvVec`) armada byte a byte, para poder meter lo que el SDK no deja construir. */
  const vecOf = (...items: Buffer[]): string => Buffer.concat([u32(16), u32(1), u32(items.length), ...items]).toString("base64");
  const visitor = raw(new Address(VISITOR).toScVal());
  const merchant = raw(new Address(MERCHANT).toScVal());
  const amount = raw(nativeToScVal(7_500_000n, { type: "i128" }));
  const tip = raw(nativeToScVal(150_000n, { type: "i128" }));
  const proposal = raw(xdr.ScVal.scvU64(8n));
  /** `scvAddress` con las clases de dirección que un contrato no recibe como `Address`. */
  const claimableBalance = Buffer.concat([u32(18), u32(3), u32(0), Buffer.alloc(32, 1)]);
  const liquidityPool = Buffer.concat([u32(18), u32(4), Buffer.alloc(32, 2)]);
  const symbol = (name: string): string => xdr.ScVal.scvSymbol(name).toXdr("base64");
  const territory = xdr.ScVal.scvBytes(Buffer.from(TERRITORY_A, "hex")).toXdr("base64");

  it("sonda TM-EVT-03: eventos casi válidos (otra clase de dirección, bytes de más, un dato o un tema de más, otro tipo de entero, otro contrato) no se guardan, dejan su hueco y no escriben a quien pagó", async () => {
    // Control: la tupla armada a mano con los cuatro datos buenos sí es un pago.
    const good = vecOf(visitor, merchant, amount, tip);
    expect(decodeEvent(PAYMENTS, { topic: [symbol("payment"), territory], value: good }).payload).toEqual({ merchant: MERCHANT, amount: "7500000", tip: "150000" });

    const almost: ["payment" | "execution", number, Partial<RawEvent>, RegExp][] = [
      ["payment", 2_100, { value: vecOf(visitor, liquidityPool, amount, tip) }, /el comercio no es una cuenta ni un contrato/],
      ["payment", 2_200, { value: vecOf(claimableBalance, merchant, amount, tip) }, /el visitante no es una cuenta ni un contrato/],
      ["payment", 2_300, { value: Buffer.concat([Buffer.from(good, "base64"), Buffer.alloc(4)]).toString("base64") }, /el XDR del evento no se puede leer/],
      ["payment", 2_400, { value: vecOf(visitor, merchant, amount, tip, tip) }, /trae 5 datos/],
      ["payment", 2_500, { value: Buffer.concat([u32(16), u32(0)]).toString("base64") }, /se esperaba una tupla/],
      ["payment", 2_600, { value: vecOf(visitor, merchant, raw(nativeToScVal(7_500_000n, { type: "u128" })), tip) }, /el monto es scvU128/],
      ["payment", 2_700, { value: vecOf(visitor, merchant, amount, raw(nativeToScVal(150_000n, { type: "i64" }))) }, /la propina es scvI64/],
      ["payment", 2_800, { topic: [symbol("payment"), territory, symbol("v2")] }, /llegaron 3/],
      ["payment", 2_900, { topic: [symbol("payment"), xdr.ScVal.scvString("a".repeat(32)).toXdr("base64")] }, /el segundo tema es scvString/],
      ["payment", 3_000, { topic: [symbol("payment"), xdr.ScVal.scvBytes(Buffer.alloc(31, 7)).toXdr("base64")] }, /mide 31 bytes/],
      ["execution", 3_100, { value: vecOf(raw(nativeToScVal(8n, { type: "i64" })), amount, merchant) }, /la propuesta es scvI64/],
      ["execution", 3_200, { value: vecOf(raw(nativeToScVal(8n, { type: "u128" })), amount, merchant) }, /la propuesta es scvU128/],
      ["execution", 3_300, { value: vecOf(proposal, amount, claimableBalance) }, /el destinatario no es una cuenta ni un contrato/],
      ["execution", 3_400, { value: vecOf(proposal, amount, merchant, tip) }, /trae 4 datos/],
      ["execution", 3_500, { value: vecOf(proposal, raw(nativeToScVal(500_000n, { type: "i256" })), merchant) }, /el monto es scvI256/],
    ];
    const ofKind = (kind: string) => almost.filter(([k]) => k === kind);
    const events: RawEvent[] = [
      paymentEvent({ ledger: 2_000 }),
      executionEvent({ ledger: 2_050, tx: 1 }),
      ...almost.map(([kind, ledger, change]) => ({ ...(kind === "payment" ? paymentEvent({ ledger }) : executionEvent({ ledger, tx: 1 })), ...change })),
    ];
    const { store, rpc, indexer, log } = setupIndex({ rpc: { latest: 5_000, events } });
    // Y un pago con la forma exacta, pero de otro contrato, colado por el RPC en la página del Pool.
    const elsewhere = StrKey.encodeContract(Buffer.alloc(32, 0x33));
    rpc.tamper = (page, request) => (toPool(request) ? { ...page, events: [...(page.events ?? []), { ...paymentEvent({ ledger: 4_000 }), contractId: elsewhere }] } : page);

    const reports = await indexer.tick();
    expect(report(reports, "payment")).toMatchObject({ outcome: "caught-up", inserted: 1, gaps: ofKind("payment").length });
    expect(report(reports, "execution")).toMatchObject({ outcome: "caught-up", inserted: 1, gaps: ofKind("execution").length });
    // Solo quedaron los dos eventos buenos. El del otro contrato no es de la fuente: se descarta sin hueco.
    expect(storedIds(store)).toEqual([eventId(2_000), eventId(2_050, 1)]);
    for (const kind of ["payment", "execution"]) {
      expect(store.gaps(kind).map((gap) => [gap.fromLedger, gap.toLedger, gap.reason])).toEqual(ofKind(kind).map(([, ledger]) => [ledger, ledger, "undecodable"]));
    }
    const warnings = log.of("warn");
    expect(warnings).toHaveLength(almost.length);
    almost.forEach(([kind, ledger, , why], i) => {
      expect(warnings[i]?.fields).toMatchObject({ kind, ledger });
      expect(String(warnings[i]?.fields["reason"])).toMatch(why);
    });
    // Ni la dirección de quien pagó ni el XDR del evento llegan al log.
    const written = JSON.stringify(log.entries);
    expect(written).not.toContain(VISITOR);
    expect(written).not.toContain(good.slice(0, 40));
  });

  it("sonda TM-EVT-03 (por diseño, «solo de forma»): un pago con monto y propina negativos tiene la forma de v1 y se guarda tal cual", async () => {
    const { store, indexer } = setupIndex({ rpc: { latest: 5_000, events: [paymentEvent({ ledger: 2_000 }, { amount: -5n, tip: -1n })] } });
    expect(report(await indexer.tick(), "payment")).toMatchObject({ outcome: "caught-up", inserted: 1, gaps: 0 });
    // Si el contrato llegara a emitirlo, el índice no lo distingue (src/events/decode.ts: «estricto y solo de forma»).
    expect(store.list({ ...ALL, kind: "payment" })[0]?.payload).toEqual({ merchant: MERCHANT, amount: "-5", tip: "-1" });
    expect(store.gapCount()).toBe(0);
  });
});
