/**
 * Qué escribe el relayer en sus logs (src/logger.ts, src/app.ts).
 *
 * Los tests levantan la app con un logger real al nivel más detallado (`trace`),
 * guardan todo lo que escribe y buscan ahí lo que no debe estar: la IP del
 * cliente, el nombre y las coordenadas de un comercio, y cualquier otra cosa que
 * el cliente haya escrito en la petición.
 */
import net from "node:net";
import { Keypair } from "@stellar/stellar-sdk";
import type { InjectOptions } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IGNORED_IP_HEADER_WARNING } from "../src/app.js";
import { serializeError, serializeRequest, serializeSimulationError } from "../src/logger.js";
import { ClientPseudonyms } from "../src/pseudonym.js";
import { memoryState } from "../src/state.js";
import {
  MERCHANT_NAME,
  captureLogs,
  fakeService,
  freshAddr,
  fromIp,
  makeApp,
  merchantBody,
  post,
  testConfig,
} from "./helpers/app.js";
import { ScriptedRpc, realService, simFailed, simMerchantNotFound, simOk } from "./helpers/stellar.js";

const CLIENT_IP = "203.0.113.10";
const CLIENT_IP_V6 = "2001:db8:1:2:aaaa::1";

/** Nada de esto puede aparecer en un log: la IP (entera o en parte), el nombre y las coordenadas. */
const FORBIDDEN = [
  "203.0.113",
  "198.51.100",
  "2001:db8",
  "2001:0db8",
  "aaaa::1",
  "::ffff",
  MERCHANT_NAME,
  "Cafe Don",
  "Don Aurelio",
  "Aurelio",
  "10421500",
  "75547800",
  "10.4215",
  "75.5478",
];

type Line = Record<string, unknown>;

function expectNoClientData(text: string, extra: string[] = []): void {
  for (const fragment of [...FORBIDDEN, ...extra]) expect(text, `aparece «${fragment}»`).not.toContain(fragment);
  // Ningún campo de los que Fastify escribía por defecto.
  for (const field of ['"remoteAddress"', '"remotePort"', '"host"', '"hostname"', '"url"', '"headers"', '"body"', '"ip"']) {
    expect(text, `aparece el campo ${field}`).not.toContain(field);
  }
}

/** Toda línea que hable de una petición trae exactamente método, ruta registrada y seudónimo. */
function expectRequestShape(lines: Line[]): void {
  const withReq = lines.filter((line) => line["req"] !== undefined);
  expect(withReq.length).toBeGreaterThan(0);
  for (const line of withReq) {
    const req = line["req"] as Record<string, unknown>;
    expect(Object.keys(req).sort()).toEqual(["client", "method", "route"]);
    expect(req["client"]).toMatch(/^[A-Za-z0-9_-]{22}$/);
  }
}

const messages = (lines: Line[]): unknown[] => lines.map((line) => line["msg"]);

/**
 * Espera una petición que pasa por el envío real: entre el envío y la consulta
 * del resultado el relayer duerme 3 s. Con el reloj de `setTimeout` de mentira
 * (y solo ese) se adelanta hasta que la petición termina.
 */
async function settle<T>(pending: Promise<T>): Promise<T> {
  let done = false;
  const tracked = pending.finally(() => {
    done = true;
  });
  tracked.catch(() => undefined);
  while (!done) {
    await vi.advanceTimersByTimeAsync(1_000);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return tracked;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("lo que se escribe en los logs", () => {
  it("[TM-LOG-01] un registro de comercio completo no deja en los logs la IP, el nombre ni las coordenadas", async () => {
    const logs = captureLogs();
    const config = testConfig();
    const rpc = new ScriptedRpc();
    rpc.simQueue = [simMerchantNotFound(), simOk()];
    const state = memoryState();
    const app = await makeApp({ config, logger: logs.logger, service: realService(config, logs.logger, rpc), state });
    const address = freshAddr();

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const res = await settle(post(app, "/v1/register-merchant", merchantBody(address), fromIp(CLIENT_IP)));
    vi.useRealTimers();

    expect(res.statusCode).toBe(200);
    expect(rpc.sent).toHaveLength(1);
    const txHash = rpc.sent[0]!;
    expect((res.json() as { txHash: string }).txHash).toBe(txHash);

    const lines = logs.lines();
    const text = logs.text();
    // Control: la captura funciona y el flujo completo dejó su rastro.
    expect(messages(lines)).toEqual(
      expect.arrayContaining(["incoming request", "submit: transacción construida", "simulate: ok", "submit: firmada", "send", "poll", "request completed"]),
    );
    expect(text).toContain(txHash);
    expect(text).toContain("register_merchant");
    // Lo que no está.
    expectNoClientData(text);
    expectRequestShape(lines);
    // En lugar de la IP va su seudónimo del día: lo mismo que la clave del cupo por IP.
    const pseudonym = new ClientPseudonyms(state.salts).of(CLIENT_IP);
    const incoming = lines.find((line) => line["msg"] === "incoming request")!;
    expect(incoming["req"]).toEqual({ method: "POST", route: "/v1/register-merchant", client: pseudonym });
    expect(state.quotas.get("register:ip-day", pseudonym)?.count).toBe(1);
  });

  it("[TM-LOG-01] si la simulación falla, el texto del host trae los argumentos de la llamada: al log solo llega el error", async () => {
    const logs = captureLogs();
    const config = testConfig();
    const rpc = new ScriptedRpc();
    const address = freshAddr();
    // Así responde el RPC: el error y, debajo, el registro de eventos con la llamada entera.
    const hostText =
      "HostError: Error(Auth, InvalidAction)\n\nEvent log (newest first):\n" +
      `   0: [Diagnostic Event] contract:${config.contracts.pool}, topics:[error, Error(Auth, InvalidAction)], data:"escalating error to VM trap"\n` +
      `   1: [Diagnostic Event] topics:[fn_call, ${config.contracts.pool}, register_merchant], ` +
      `data:{address: ${address}, name: "${MERCHANT_NAME}", lat_e6: 10421500, lng_e6: -75547800, category: cafe}\n\n` +
      "Backtrace (newest first):\n   0: soroban_env_host::host::Host::fail_with_error\n";
    rpc.simQueue = [simMerchantNotFound(), simFailed(hostText)];
    const app = await makeApp({ config, logger: logs.logger, service: realService(config, logs.logger, rpc) });

    const res = await post(app, "/v1/register-merchant", merchantBody(address), fromIp(CLIENT_IP_V6));
    expect(res.statusCode).toBe(502);
    // Al cliente le llega el error del host, no el registro de eventos.
    expect((res.json() as { error: unknown }).error).toMatchObject({
      code: "TX_FAILED",
      details: { stage: "simulate", hostError: "Error(Auth, InvalidAction)" },
    });
    expect(res.body).not.toContain("Event log");
    expect(rpc.sent).toHaveLength(0);

    const lines = logs.lines();
    const failed = lines.find((line) => line["msg"] === "simulate: fallo sin código de contrato")!;
    expect(failed).toMatchObject({
      label: "register_merchant",
      simError: { hostError: "HostError: Error(Auth, InvalidAction)", omittedChars: hostText.length - "HostError: Error(Auth, InvalidAction)".length },
    });
    expectNoClientData(logs.text(), ["Event log", "fn_call", "Backtrace", address]);
    expectRequestShape(lines);
  });

  it("[TM-LOG-01] las peticiones rechazadas tampoco dejan nada de lo que mandó el cliente", async () => {
    const logs = captureLogs();
    const service = fakeService();
    const app = await makeApp({ logger: logs.logger, service });
    const json = { "content-type": "application/json", ...fromIp(CLIENT_IP) };
    const inject = (opts: InjectOptions) => app.inject(opts);

    const statuses = [
      // Cuerpo válido como JSON, inválido para la ruta (coordenada fuera de rango).
      (await post(app, "/v1/register-merchant", { ...merchantBody(), latE6: 999_999_999 }, fromIp(CLIENT_IP))).statusCode,
      // JSON roto que empieza por el nombre.
      (await inject({ method: "POST", url: "/v1/register-merchant", headers: json, payload: `{"name":"${MERCHANT_NAME}", "latE6": 10421500,` })).statusCode,
      // Otro tipo de contenido.
      (await inject({ method: "POST", url: "/v1/register-merchant", headers: { ...json, "content-type": "text/plain" }, payload: `${MERCHANT_NAME} 10421500 -75547800` })).statusCode,
      // Cuerpo más grande que el máximo.
      (await inject({ method: "POST", url: "/v1/register-merchant", headers: json, payload: JSON.stringify({ ...merchantBody(), relleno: "x".repeat(9_000) }) })).statusCode,
      // Ruta que no existe, con datos en la ruta y en la query.
      (await inject({ method: "GET", url: `/v1/comercios/${encodeURIComponent(MERCHANT_NAME)}/10421500?lng=-75547800&ip=${CLIENT_IP}`, headers: fromIp(CLIENT_IP) })).statusCode,
      // Ruta que existe, con datos en la query y en cabeceras que nadie lee.
      (
        await inject({
          method: "GET",
          url: `/v1/live?nombre=${encodeURIComponent(MERCHANT_NAME)}&lat=10421500`,
          headers: { ...fromIp(CLIENT_IP), "x-forwarded-for": "198.51.100.77", "user-agent": `raiz/${MERCHANT_NAME}`, referer: "https://example.test/Aurelio", cookie: "sesion=Aurelio" },
        })
      ).statusCode,
      // Un faucet atendido: tampoco escribe la clave en claro.
      (await post(app, "/v1/faucet", { address: freshAddr() }, fromIp(CLIENT_IP))).statusCode,
    ];
    expect(statuses).toEqual([400, 400, 400, 413, 404, 200, 200]);
    expect(service.registerMerchant).not.toHaveBeenCalled();

    const lines = logs.lines();
    expect(lines.filter((line) => line["msg"] === "incoming request")).toHaveLength(7);
    expect(lines.filter((line) => line["msg"] === "request completed")).toHaveLength(7);
    // La ruta escrita es la registrada; de un 404 no se escribe ninguna.
    expect(lines.filter((line) => line["req"] !== undefined).map((line) => (line["req"] as { route: unknown }).route)).toEqual([
      "/v1/register-merchant",
      "/v1/register-merchant",
      "/v1/register-merchant",
      "/v1/register-merchant",
      null,
      "/v1/live",
      "/v1/faucet",
    ]);
    expectNoClientData(logs.text(), ["comercios", "nombre=", "lat=", "relleno", "user-agent", "raiz/", "example.test", "sesion"]);
    expectRequestShape(lines);
  });

  it("[TM-LOG-01] de un error inesperado se escribe tipo, mensaje, pila y código; nunca lo que lleve colgado", async () => {
    const logs = captureLogs();
    const body = merchantBody();
    // Como los errores de un cliente HTTP: la petición entera cuelga del error.
    const cause = Object.assign(new Error("socket hang up"), { code: "ECONNRESET", request: { body } });
    const boom = Object.assign(new Error("Request failed with status code 502", { cause }), {
      code: "ERR_BAD_RESPONSE",
      config: { url: "https://rpc.example.test", data: JSON.stringify(body), headers: fromIp(CLIENT_IP) },
      response: { status: 502, data: `upstream dijo: ${MERCHANT_NAME}` },
      clientIp: CLIENT_IP,
    });
    const app = await makeApp({
      logger: logs.logger,
      service: fakeService({
        registerMerchant: vi.fn(async () => {
          throw boom;
        }),
        // Tampoco si lo que se lanza no es un Error.
        vaultDeposit: vi.fn(async () => {
          throw { nombre: MERCHANT_NAME, latE6: 10421500 };
        }),
      }),
    });

    const res = await post(app, "/v1/register-merchant", body, fromIp(CLIENT_IP));
    expect(res.statusCode).toBe(500);
    expect((res.json() as { error: { code: string; message: string } }).error).toMatchObject({ code: "INTERNAL", message: "Error interno del relayer." });
    const res2 = await post(app, "/v1/vault/deposit", { barrioId: "11".repeat(32), amountStroops: "5" }, fromIp(CLIENT_IP));
    expect(res2.statusCode).toBe(500);

    const errors = logs.lines().filter((line) => line["msg"] === "error no controlado en la request");
    expect(errors).toHaveLength(2);
    const err = errors[0]!["err"] as Record<string, unknown>;
    expect(Object.keys(err).sort()).toEqual(["cause", "code", "message", "stack", "type"]);
    expect(err).toMatchObject({ type: "Error", message: "Request failed with status code 502", code: "ERR_BAD_RESPONSE" });
    expect(Object.keys(err["cause"] as object).sort()).toEqual(["code", "message", "stack", "type"]);
    expect(err["cause"]).toMatchObject({ type: "Error", message: "socket hang up", code: "ECONNRESET" });
    expect(errors[1]!["err"]).toEqual({ type: "object", message: "(no es un Error: no se escribe su contenido)" });

    expectNoClientData(logs.text(), ["rpc.example.test", "upstream"]);
    expectRequestShape(logs.lines());
  });

  it("[TM-LOG-01] una petición HTTP malformada no deja sus bytes en el log, y una conexión real no deja su dirección ni su puerto", async () => {
    const logs = captureLogs();
    const app = await makeApp({ logger: logs.logger });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as net.AddressInfo).port;

    const exchange = (request: string) =>
      new Promise<{ reply: string; localPort: number }>((resolve, reject) => {
        let reply = "";
        let localPort = 0;
        const socket = net.connect(port, "127.0.0.1", () => {
          localPort = socket.localPort ?? 0;
          socket.write(request);
        });
        socket.on("data", (chunk) => (reply += chunk.toString("latin1")));
        socket.on("close", () => resolve({ reply, localPort }));
        socket.on("error", reject);
      });

    const good = await exchange(`GET /v1/live?nombre=Aurelio HTTP/1.1\r\nHost: relayer.example.test\r\nConnection: close\r\n\r\n`);
    expect(good.reply).toMatch(/^HTTP\/1\.1 200 /);
    const bad = await exchange(`ESTO NO ES HTTP ${MERCHANT_NAME} 10421500\r\n\r\n`);
    expect(bad.reply).toMatch(/^HTTP\/1\.1 400 /);

    const lines = logs.lines();
    const clientError = lines.find((line) => line["msg"] === "client error")!;
    // El error del parser de Node trae `rawPacket`, los bytes tal cual llegaron: no se escriben.
    expect(Object.keys(clientError["err"] as object).sort()).toEqual(["code", "message", "stack", "type"]);
    expect((clientError["err"] as { code: string }).code).toBe("HPE_INVALID_METHOD");

    const text = logs.text();
    expect(text).not.toContain("rawPacket");
    expect(text).not.toContain("relayer.example.test");
    expect(good.localPort).toBeGreaterThan(0);
    expect(text).not.toContain(`:${good.localPort}`);
    for (const fragment of [MERCHANT_NAME, "Aurelio", "10421500", "nombre="]) expect(text).not.toContain(fragment);
    for (const field of ['"remoteAddress"', '"remotePort"', '"host"', '"hostname"', '"url"']) expect(text).not.toContain(field);
    expectRequestShape(lines);
    // La única dirección escrita es la del propio servidor, en la línea de arranque.
    const withLoopback = lines.filter((line) => JSON.stringify(line).includes("127.0.0.1"));
    expect(withLoopback.map((line) => line["msg"])).toEqual([`Server listening at http://127.0.0.1:${port}`]);
  });

  it("[TM-LOG-01] el aviso de una cabecera de IP ignorada sale una sola vez y no dice desde dónde llegó", async () => {
    const logs = captureLogs();
    const app = await makeApp({ logger: logs.logger });
    // Tres conexiones que NO vienen del proxy de confianza y traen la cabecera igualmente.
    for (const remote of ["198.51.100.77", "198.51.100.78", "2001:db8::77"]) {
      const res = await app.inject({ method: "GET", url: "/v1/live", headers: fromIp(CLIENT_IP), remoteAddress: remote });
      expect(res.statusCode).toBe(200);
    }
    const warnings = logs.lines().filter((line) => line["level"] === 40);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ header: "fly-client-ip", msg: IGNORED_IP_HEADER_WARNING });
    expect(Object.keys(warnings[0]!).sort()).toEqual(["header", "level", "msg", "service", "time"]);
    expectNoClientData(logs.text());
  });

  it("si no se puede calcular el seudónimo, escribir el log no lanza: la línea sale sin él", () => {
    const broken = {
      method: "GET",
      routeOptions: { url: "/v1/live" },
      get clientKey(): string {
        throw new Error("la base no responde");
      },
    };
    expect(serializeRequest(broken)).toEqual({ method: "GET", route: "/v1/live", client: undefined });
  });
});

describe("serializadores del logger", () => {
  it("req: solo método, ruta registrada y seudónimo, venga lo que venga en el objeto", () => {
    const request = {
      method: "POST",
      url: "/v1/faucet?ip=203.0.113.10",
      originalUrl: "/v1/faucet?ip=203.0.113.10",
      ip: "203.0.113.10",
      ips: ["203.0.113.10"],
      host: "relayer.example.test",
      hostname: "relayer.example.test",
      headers: { "fly-client-ip": "203.0.113.10", authorization: "Bearer x" },
      body: { name: MERCHANT_NAME },
      socket: { remoteAddress: "203.0.113.10", remotePort: 51234 },
      routeOptions: { url: "/v1/faucet" },
      clientKey: "H-8s1TURC8ReZ6D-H0QK2L",
    };
    expect(serializeRequest(request)).toEqual({ method: "POST", route: "/v1/faucet", client: "H-8s1TURC8ReZ6D-H0QK2L" });
    // Una petición cruda de Node (sin ruta ni seudónimo), o cualquier otra cosa.
    expect(serializeRequest({ method: "GET", url: "/x?y=1", socket: { remoteAddress: "203.0.113.10" } })).toEqual({ method: "GET", route: null, client: undefined });
    expect(serializeRequest(undefined)).toEqual({ method: undefined, route: null, client: undefined });
    expect(serializeRequest("GET /x")).toEqual({ method: undefined, route: null, client: undefined });
    expect(serializeRequest({ method: 7, routeOptions: { url: 9 }, clientKey: 11 })).toEqual({ method: undefined, route: null, client: undefined });
  });

  it("err: los textos pasan recortados; de un objeto, solo tipo, mensaje, pila, código y causa", () => {
    expect(serializeError("connect ECONNREFUSED")).toBe("connect ECONNREFUSED");
    expect(serializeError("x".repeat(5_000))).toHaveLength(2_000);

    class RpcDown extends Error {
      readonly code = 503;
      readonly payload = { name: MERCHANT_NAME };
    }
    const out = serializeError(new RpcDown("caído")) as Record<string, unknown>;
    expect(Object.keys(out).sort()).toEqual(["code", "message", "stack", "type"]);
    expect(out).toMatchObject({ type: "RpcDown", message: "caído", code: 503 });
    expect(String(out["stack"])).toContain("caído");

    // Mensaje y pila larguísimos se recortan.
    const long = new Error("m".repeat(10_000));
    const longOut = serializeError(long) as { message: string; stack: string };
    expect(longOut.message).toHaveLength(2_000);
    expect(longOut.stack.length).toBeLessThanOrEqual(8_000);

    // Lo que rechaza el SDK a veces es un objeto plano con `message`.
    expect(serializeError({ code: 404, message: "Could not obtain contract instance from server", data: { x: 1 } })).toEqual({
      type: "Error",
      message: "Could not obtain contract instance from server",
      code: 404,
    });
    // Un código que no es texto ni número no se escribe.
    expect(serializeError({ message: "m", code: { secreto: 1 } })).toEqual({ type: "Error", message: "m" });
    // Lo que no es un error no se vuelca.
    for (const value of [undefined, null, 42, { nombre: MERCHANT_NAME }, [MERCHANT_NAME]]) {
      expect(serializeError(value)).toEqual({ type: typeof value, message: "(no es un Error: no se escribe su contenido)" });
    }
  });

  it("err: la cadena de causas se sigue hasta tres niveles, aunque sea circular", () => {
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    const c = new Error("c", { cause: b });
    const d = new Error("d", { cause: c });
    const e = new Error("e", { cause: d });
    let level = serializeError(e) as { message: string; cause?: unknown };
    const seen: string[] = [];
    while (level !== undefined) {
      seen.push(level.message);
      level = level.cause as typeof level;
    }
    expect(seen).toEqual(["e", "d", "c", "b"]);

    const loop = new Error("bucle") as Error & { cause?: unknown };
    loop.cause = loop;
    expect(JSON.stringify(serializeError(loop)).match(/bucle/g)!.length).toBeGreaterThan(1);
    // Una causa que no es un error no se escribe.
    expect(serializeError(new Error("x", { cause: { ip: "203.0.113.10" } }))).not.toHaveProperty("cause");
  });

  it("simError: solo el error del host con el que empieza el texto", () => {
    const text = "HostError: Error(Contract, #5)\n\nEvent log (newest first):\n";
    expect(serializeSimulationError(text)).toEqual({
      hostError: "HostError: Error(Contract, #5)",
      omittedChars: text.length - "HostError: Error(Contract, #5)".length,
    });
    expect(serializeSimulationError("Error(Budget, ExceededLimit)")).toEqual({ hostError: "Error(Budget, ExceededLimit)", omittedChars: 0 });
    // Un "error" más adentro lo pudo escribir el cliente (el nombre de un comercio, por ejemplo): no se toma.
    const inner = 'fallo raro\ndata:["Error(Cafe, Aurelio)", Error(10421500, 75547800)]';
    expect(serializeSimulationError(inner)).toEqual({ hostError: null, omittedChars: inner.length });
    expect(serializeSimulationError("")).toEqual({ hostError: null, omittedChars: 0 });
    expect(serializeSimulationError(undefined)).toEqual({ hostError: null, omittedChars: 0 });
    expect(serializeSimulationError({ error: MERCHANT_NAME })).toEqual({ hostError: null, omittedChars: 0 });
  });
});

describe("lo que el logger redacta", () => {
  it("la clave del relayer, con su nombre (RELAYER_SIGNER_SECRET) o con el de la 0.4.0, sale como [redactado]", () => {
    const logs = captureLogs();
    const secret = Keypair.random().secret();
    const alias = Keypair.random().secret();

    logs.logger.info({ env: { RELAYER_SIGNER_SECRET: secret, RELAYER_ADMIN_SECRET: alias } }, "entorno");

    expect(logs.lines().map((line) => line["env"])).toEqual([{ RELAYER_SIGNER_SECRET: "[redactado]", RELAYER_ADMIN_SECRET: "[redactado]" }]);
    expect(logs.text()).not.toContain(secret);
    expect(logs.text()).not.toContain(alias);
  });

  it("la clave de los recibos sale como [redactado]", () => {
    const logs = captureLogs();
    const secret = Keypair.random().secret();
    logs.logger.info({ env: { RECEIPT_SIGNING_SECRET: secret } }, "entorno");
    expect(logs.lines().map((line) => line["env"])).toEqual([{ RECEIPT_SIGNING_SECRET: "[redactado]" }]);
  });
});
