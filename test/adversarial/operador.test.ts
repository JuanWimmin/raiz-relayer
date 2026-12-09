/**
 * Suite adversarial de la autoridad del operador, la auditoría, los códigos en
 * reposo y el límite de canjes rechazados: afirmaciones TM-INV-07, TM-INV-08,
 * TM-INV-09, TM-INV-12 y TM-OP-01 a TM-OP-04 de docs/threat-model.md. Sale de
 * la revisión adversarial del entregable E1 y se queda como suite permanente.
 *
 * Tres bloques:
 *
 *  1. «lo que la revisión encontró y se corrigió»: cada test es el ataque que
 *     funcionaba, con lo que el relayer responde ahora. Donde se decidió
 *     documentar en vez de cambiar el código (el cupo de canjes rechazados a
 *     medianoche), el test afirma exactamente el límite que quedó escrito.
 *  2. «límites que constan en los documentos»: comportamientos que no rompen
 *     ninguna afirmación y que docs/threat-model.md, docs/api.md o
 *     docs/operations.md cuentan tal cual. Si uno cambia, cambian el test y el
 *     documento.
 *  3. «ataques que no rompen nada»: lo que se intentó y no funciona.
 *
 * Etiquetas. Los tests del primer bloque que respaldan una afirmación llevan su
 * identificador entre corchetes: es lo que cuenta scripts/claims-report.mjs, y
 * lo que obliga a que este archivo conste en la fila de esa afirmación. Los
 * demás lo llevan sin corchetes: dicen de qué afirmación hablan sin contar como
 * su respaldo.
 */
import { existsSync, readFileSync } from "node:fs";
import { type AddressInfo, connect } from "node:net";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { type CliIo, runCli } from "../../src/cli/run.js";
import { createBackup } from "../../src/db/backup.js";
import { migrate } from "../../src/db/migrate.js";
import { openDatabase } from "../../src/db/open.js";
import { RelayerError } from "../../src/errors.js";
import { formatInviteCode, generateInviteCode, hashInviteCode } from "../../src/invites/code.js";
import { runMaintenance } from "../../src/maintenance.js";
import { OPERATOR_HEADERS, operatorAudience, signOperatorRequest } from "../../src/operator/auth.js";
import { OperatorKeysError } from "../../src/operator/keys.js";
import { OPERATOR_BODY_LIMIT_BYTES } from "../../src/routes/operator.js";
import { sqliteState } from "../../src/state.js";
import type { StellarService } from "../../src/types.js";
import { BARRIO, captureLogs, fakeService, freshAddr, fromIp, makeApp, post, testConfig } from "../helpers/app.js";
import { freshDatabase } from "../helpers/db.js";
import { KEY_ID, OPERATOR_ENV, VECTOR_KEYPAIR, operatorKey } from "../helpers/operator.js";
import { tmpDir } from "../helpers/tmp.js";

const ISSUE = "/v1/operator/invites";
const REVOKE = "/v1/operator/invites/revoke";
const REDEEM = "/v1/invites/redeem";
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Las tres de la tarde UTC: lejos de cualquier cambio de día. */
const AFTERNOON = Date.UTC(2026, 11, 9, 15, 0, 0);
const CLIENT = fromIp("203.0.113.10");
const UNAUTHORIZED = "OPERATOR_UNAUTHORIZED";

const errorCode = (res: LightMyRequestResponse): string | undefined => (res.json() as { error?: { code?: string } }).error?.code;

/**
 * La app real sobre una base en disco, con la llave de prueba del operador
 * activa, un servicio de mentira y UN solo reloj para todo (cupos, seudónimo,
 * firma del operador, invitaciones y auditoría), que solo se mueve con `advance`.
 */
async function fixture(opts: { start?: number; env?: Record<string, string>; service?: StellarService } = {}) {
  let clock = opts.start ?? AFTERNOON;
  const now = (): number => clock;
  const dir = tmpDir();
  const db = freshDatabase(dir);
  const state = sqliteState(db, { now });
  const config = testConfig({ ...OPERATOR_ENV, ...opts.env });
  state.operatorKeys.sync(config.operatorKeys);
  const logs = captureLogs();
  const app = await makeApp({ config, state, service: opts.service ?? fakeService(), logger: logs.logger, now });
  const audience = operatorAudience(config.network, config.adminPublicKey);

  /** Las cuatro cabeceras de una petición firmada con la llave de prueba, para el reloj de la app. */
  const sign = (
    method: string,
    path: string,
    body = "",
    over: { now?: number; nonce?: string; audience?: string; keyId?: string; keypair?: Keypair } = {},
  ): Record<string, string> =>
    signOperatorRequest(over.keypair ?? VECTOR_KEYPAIR, {
      keyId: over.keyId ?? KEY_ID,
      audience: over.audience ?? audience,
      method,
      path,
      body: Buffer.from(body, "utf8"),
      now: over.now ?? clock,
      nonce: over.nonce,
    });
  /** Un POST del operador con su cuerpo tal cual; por defecto, bien firmado. */
  const signedPost = (url: string, body: string, headers: Record<string, string> = sign("POST", url, body)): Promise<LightMyRequestResponse> =>
    app.inject({ method: "POST", url, headers: { "content-type": "application/json", ...headers }, payload: body });
  /** Emite `n` códigos en el almacén, como haría la ruta del operador tras verificar la firma. */
  const issue = (n: number): { codes: string[]; batchId: string } => {
    const codes = Array.from({ length: n }, () => generateInviteCode());
    const { batchId } = state.invites.issue({
      issuerKeyId: KEY_ID,
      territoryId: BARRIO,
      expiresAt: clock + DAY,
      codeHashes: codes.map((code) => hashInviteCode(code)),
    });
    return { codes, batchId };
  };
  const redeem = (code: string, address: string = freshAddr(), headers: Record<string, string> = CLIENT): Promise<LightMyRequestResponse> =>
    post(app, REDEEM, { code, address }, headers);
  /** Motivos de rechazo que quedaron en el log, en orden. */
  const reasons = (): unknown[] => logs.lines().filter((line) => line["msg"] === "petición de operador rechazada").map((line) => line["reason"]);
  /** Canjes rechazados que llevan contados todas las IP juntas. */
  const failuresCounted = (): number =>
    db.prepare<{ used: number | null }>("SELECT sum(count) AS used FROM quota_windows WHERE bucket = 'redeem:ip-fail'").get()?.used ?? 0;

  return {
    dir,
    db,
    state,
    config,
    app,
    audience,
    logs,
    now,
    advance: (ms: number): void => {
      clock += ms;
    },
    sign,
    signedPost,
    issue,
    redeem,
    reasons,
    failuresCounted,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** El CLI sobre un archivo de base de datos, como lo corre quien tiene la máquina. */
function cli(args: string[]): { code: number; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { env: {}, out: (line) => out.push(line), err: (line) => err.push(line), now: () => AFTERNOON + 60_000 };
  return { code: runCli(args, io), out, err };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Lo que la revisión encontró y se corrigió
// ─────────────────────────────────────────────────────────────────────────────

describe("lo que la revisión encontró y se corrigió", () => {
  /*
   * El cupo de canjes rechazados es una ventana de UNA HORA, pero su clave es
   * el seudónimo del DÍA de la IP (src/routes/invites.ts, src/pseudonym.ts). A
   * las 00:00 UTC el seudónimo cambia y la cuenta de esa IP empieza de cero,
   * aunque el 429 le acabara de anunciar una hora de espera.
   *
   * Se decidió documentarlo y no cambiarlo. Con códigos de 95 bits de azar, N
   * rechazos más por IP y día no acercan a nadie a adivinar uno; y contar con
   * algo más estable que el seudónimo del día sería guardar un identificador
   * de la IP que dura más que su sal, contra TM-DB-01. Lo que este test afirma
   * es lo que dicen la afirmación y «Qué NO impide» de docs/threat-model.md:
   * 429 hasta que la ventana termina o dan las 00:00 UTC; en la hora que cruza
   * la medianoche, hasta 2N rechazos; y un `Retry-After` que puede anunciar
   * más espera de la que hay.
   */
  it("[TM-INV-07] agotado el cupo de canjes rechazados, la IP recibe 429 hasta que termina su ventana de una hora o dan las 00:00 UTC, donde la cuenta empieza de cero", async () => {
    const LIMIT = 3;
    const env = { REDEEM_FAILURES_PER_IP_PER_HOUR: String(LIMIT) };
    /** `n` canjes seguidos con códigos bien formados que nadie emitió: lo que responde cada uno. */
    const attempts = async (f: Fixture, n: number): Promise<number[]> => {
      const codes: number[] = [];
      for (let i = 0; i < n; i += 1) codes.push((await f.redeem(generateInviteCode())).statusCode);
      return codes;
    };
    /** Un canje más, y la espera que anuncia su respuesta. */
    const next = async (f: Fixture): Promise<[number, unknown]> => {
      const res = await f.redeem(generateInviteCode());
      return [res.statusCode, res.headers["retry-after"]];
    };
    const windows = (f: Fixture): number | undefined =>
      f.db.prepare<{ n: number }>("SELECT count(*) AS n FROM quota_windows WHERE bucket = 'redeem:ip-fail'").get()?.n;

    // A media tarde. N rechazos agotan la ventana, que dura una hora desde el primero.
    const afternoon = await fixture({ env });
    const {
      codes: [good],
    } = afternoon.issue(1);
    expect(await attempts(afternoon, LIMIT)).toEqual([404, 404, 404]);
    expect(await next(afternoon)).toEqual([429, "3600"]);
    // El bloqueo alcanza también a un código bueno, que no se gasta.
    expect((await afternoon.redeem(good as string)).statusCode).toBe(429);
    afternoon.advance(HOUR - 1_000);
    expect(await next(afternoon)).toEqual([429, "1"]);
    expect([windows(afternoon), afternoon.failuresCounted()]).toEqual([1, LIMIT]);
    // Termina la hora: el código bueno se canjea y los rechazos se cuentan otra vez desde uno.
    afternoon.advance(1_000);
    expect((await afternoon.redeem(good as string)).statusCode).toBe(200);
    expect(await attempts(afternoon, LIMIT + 1)).toEqual([404, 404, 404, 429]);

    // Lo mismo, empezando diez segundos antes de la medianoche UTC. El 429 anuncia la hora entera…
    const midnight = await fixture({ start: Date.UTC(2026, 11, 9, 23, 59, 50), env });
    expect(await attempts(midnight, LIMIT)).toEqual([404, 404, 404]);
    expect(await next(midnight)).toEqual([429, "3600"]);
    midnight.advance(9_000);
    expect(await next(midnight)).toEqual([429, "3591"]);
    // …y un segundo después, a las 00:00:00, la misma IP tiene N rechazos más. Ni uno más: el siguiente es otro 429.
    midnight.advance(1_000);
    expect(await attempts(midnight, LIMIT + 1)).toEqual([404, 404, 404, 429]);
    // Son dos ventanas, una por cada seudónimo de esa IP, y entre las dos contaron 2N rechazos en diez segundos.
    expect([windows(midnight), midnight.failuresCounted()]).toEqual([2, 2 * LIMIT]);
  });

  /*
   * Fastify no lee el cuerpo de un GET. La firma de una consulta se comprobaba
   * contra el hash del cuerpo vacío sin mirar si la petición traía uno, y una
   * consulta firmada «sin cuerpo» pasaba con cualquier cuerpo pegado. No daba
   * nada —el cuerpo de la consulta no se usa y el nonce impide repetirla—, pero
   * la afirmación dice que una firma para otro cuerpo se rechaza.
   *
   * Ahora la firma vale para los bytes que se leyeron, en cualquier método, y
   * una petición que anuncia un cuerpo que no se leyó se rechaza como cualquier
   * firma que no cubre lo que llega (`receivedBody` en src/routes/operator.ts y
   * el paso 3 de `OperatorAuth.verify`).
   */
  it("[TM-OP-03] una consulta firmada para el cuerpo vacío se rechaza si llega con cuerpo, lo anuncie con Content-Length o con Transfer-Encoding", async () => {
    const f = await fixture();
    const smuggled = JSON.stringify({ all: true });
    const captured = f.sign("GET", ISSUE);

    // Control: en un POST, la firma del cuerpo vacío no vale para otro cuerpo.
    const control = await f.signedPost(REVOKE, smuggled, f.sign("POST", REVOKE, ""));
    expect([control.statusCode, errorCode(control)]).toEqual([401, UNAUTHORIZED]);

    // `inject` anuncia el cuerpo que se le pasa con su Content-Length.
    const withLength = await f.app.inject({ method: "GET", url: ISSUE, headers: { ...captured, "content-type": "application/json" }, payload: smuggled });
    expect(withLength.statusCode, "la firma cubría el hash del cuerpo vacío y la petición trae 12 bytes").toBe(401);
    expect(withLength.body).toBe(control.body);
    const chunked = await f.app.inject({ method: "GET", url: ISSUE, headers: { ...captured, "transfer-encoding": "chunked" } });
    expect(chunked.statusCode).toBe(401);
    expect(chunked.body).toBe(control.body);
    expect(f.reasons()).toEqual(["bad_signature", "bad_signature", "bad_signature"]);
    expect(f.state.audit.tail(1)[0]).toMatchObject({
      kind: "operator.rejected",
      subject: `key:${KEY_ID}`,
      detail: { reason: "bad_signature", method: "GET", route: ISSUE },
    });

    // Ninguna quemó el nonce: la misma petición, tal como se firmó, vale. Y una sola vez.
    expect((await f.app.inject({ method: "GET", url: ISSUE, headers: captured })).statusCode).toBe(200);
    expect((await f.app.inject({ method: "GET", url: ISSUE, headers: captured })).statusCode).toBe(401);
    // Un `Content-Length: 0` no anuncia ningún cuerpo.
    expect((await f.app.inject({ method: "GET", url: ISSUE, headers: { ...f.sign("GET", ISSUE), "content-length": "0" } })).statusCode).toBe(200);
  });

  /*
   * Lo mismo sin `inject`, que pone él las cabeceras: una petición escrita tal
   * cual en un socket, con los dos encuadres que HTTP/1.1 tiene para un cuerpo.
   */
  it("[TM-OP-03] por una conexión de verdad, el cuerpo pegado a una consulta firmada se rechaza con los dos encuadres de HTTP/1.1", async () => {
    const f = await fixture();
    await f.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = f.app.server.address() as AddressInfo;
    /** Escribe una consulta recién firmada para el cuerpo vacío, con lo que se le añada, y devuelve la línea de estado de la respuesta. */
    const exchange = (extra: string[] = [], body = ""): Promise<string> =>
      new Promise((resolve, reject) => {
        const signed = Object.entries(f.sign("GET", ISSUE)).map(([name, value]) => `${name}: ${value}`);
        const head = [`GET ${ISSUE} HTTP/1.1`, "Host: relayer.example.test", "Connection: close", ...signed, ...extra];
        let reply = "";
        const socket = connect(port, "127.0.0.1", () => {
          socket.write(`${head.join("\r\n")}\r\n\r\n${body}`);
        });
        socket.on("data", (chunk) => (reply += chunk.toString("latin1")));
        socket.on("close", () => resolve(reply.split("\r\n")[0] ?? ""));
        socket.on("error", reject);
      });
    const smuggled = '{"all":true}';

    // Control: sin cuerpo, y con un cuerpo de cero bytes, la consulta pasa.
    expect(await exchange()).toBe("HTTP/1.1 200 OK");
    expect(await exchange(["Content-Length: 0"])).toBe("HTTP/1.1 200 OK");

    expect(await exchange([`Content-Length: ${smuggled.length}`], smuggled)).toBe("HTTP/1.1 401 Unauthorized");
    expect(await exchange(["Transfer-Encoding: chunked"], `${smuggled.length.toString(16)}\r\n${smuggled}\r\n0\r\n\r\n`)).toBe("HTTP/1.1 401 Unauthorized");
    expect(f.reasons()).toEqual(["bad_signature", "bad_signature"]);
  });

  /*
   * La cadena empieza en el evento 1, y la verificación recorría los ids
   * mayores que cero. La tabla admite un INSERT con id 0 o negativo (los tres
   * triggers solo miran UPDATE, DELETE y el reemplazo de un id que ya existe), y
   * esa fila quedaba fuera de todo lo que se verificaba: `audit tail` la enseña
   * como el evento más antiguo y `audit verify` decía que la auditoría estaba
   * íntegra, también contra un punto de control guardado fuera.
   *
   * Quien puede escribir en la base plantaba así historia falsa ANTES del punto
   * de control sin quitar ningún trigger ni calcular ningún hash, y ni la cuenta
   * ni la cabeza que publica /v1/health cambiaban. Ahora la tabla íntegra es
   * exactamente los eventos 1 a n: una fila fuera de la cadena hace fallar la
   * verificación, y `audit verify` dice cuál (`AuditLog.verify`).
   */
  it("[TM-INV-08] `audit verify` no da por íntegra una tabla con un evento que no está en la cadena", () => {
    const file = join(tmpDir(), "relayer.db");
    const db = openDatabase(file);
    let checkpoint: string;
    try {
      migrate(db, { now: () => AFTERNOON });
      const state = sqliteState(db, { now: () => AFTERNOON });
      state.operatorKeys.sync([operatorKey()]);
      state.invites.issue({
        issuerKeyId: KEY_ID,
        territoryId: BARRIO,
        expiresAt: AFTERNOON + DAY,
        codeHashes: [hashInviteCode(generateInviteCode()), hashInviteCode(generateInviteCode())],
      });
      state.invites.revoke({ ids: [2] }, { keyId: KEY_ID });
      // Lo que alguien guardó fuera, de /v1/health, antes de que nadie tocara la base.
      const head = state.audit.head();
      checkpoint = `${head.count}:${head.head}`;
      expect(head.count).toBe(3);
      // Control: hasta aquí la auditoría está íntegra.
      expect(state.audit.verify(head)).toMatchObject({ ok: true, count: 3 });

      // Un INSERT corriente: no se quita ningún trigger y los dos hashes van a cero.
      db.prepare(
        "INSERT INTO audit_events (id, at, kind, actor, subject, request_id, detail, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run([0, AFTERNOON - 30 * DAY, "invites.revoked", `operator:${KEY_ID}`, null, null, '{"by":"all","ids":null,"inFlight":0,"revoked":500}', Buffer.alloc(32), Buffer.alloc(32)]);
      // Ni la cuenta ni la cabeza que publica /v1/health se enteran.
      expect(state.audit.head()).toEqual(head);
    } finally {
      db.close();
    }

    // El evento plantado está en la tabla, y `audit tail` lo enseña el primero.
    const tail = cli(["audit", "tail", "--json", "--db", file]);
    expect(tail.code).toBe(0);
    const events = JSON.parse(tail.out.join("\n")) as Array<{ id: number; kind: string; actor: string }>;
    expect(events.map((event) => event.id)).toEqual([0, 1, 2, 3]);
    expect(events[0]).toMatchObject({ kind: "invites.revoked", actor: `operator:${KEY_ID}` });

    // `audit verify` sale con 1 y lo nombra, con punto de control o sin él; los tres eventos de la cadena sí cuadran.
    for (const args of [["audit", "verify", "--checkpoint", checkpoint, "--db", file], ["audit", "verify", "--db", file]]) {
      const verified = cli(args);
      expect(verified, "hay cuatro eventos en la tabla, uno sin encadenar").toMatchObject({ code: 1, out: [] });
      expect(verified.err[0]).toContain("Evento #0: está fuera de la cadena");
      expect(verified.err[1]).toContain("Eventos que sí cuadran, desde el primero: 3.");
    }
  });

  /*
   * El evento de una revocación lleva qué invitaciones cambió, en rangos. Si
   * esa lista pasaba de 2 000 caracteres no se copiaba, y bastaba una petición
   * firmada con 500 ids salteados de cuatro cifras para que el evento dijera
   * cuántas y no cuáles: quedaban solo en `invites.revoked_by`, una tabla que
   * no está encadenada.
   *
   * Ahora una revocación por `ids` las lleva siempre: la API admite 500 por
   * llamada, que son unos pocos KB (`InviteStore.revoke`). Con los otros
   * selectores —un lote, una llave, todo— no hay máximo por llamada y el tope
   * sigue: si la lista no cabe, el evento lleva la cuenta y cada invitación
   * guarda quién la revocó y cuándo, como dice docs/operations.md.
   */
  it("[TM-INV-08] una revocación por ids deja en su evento cuáles fueron, también 500 salteados; con `all`, si la lista no cabe, deja la cuenta", async () => {
    const f = await fixture();
    for (let batch = 0; batch < 4; batch += 1) f.issue(500);
    const ids = Array.from({ length: 500 }, (_, i) => 1_001 + 2 * i);

    const res = await f.signedPost(REVOKE, JSON.stringify({ ids }));
    expect(res.json()).toEqual({ ok: true, revoked: 500, inFlight: 0, unchanged: [] });
    expect(f.state.audit.tail(1)[0]).toMatchObject({
      kind: "invites.revoked",
      actor: `operator:${KEY_ID}`,
      subject: null,
      detail: { by: "ids", revoked: 500, inFlight: 0, ids: ids.join(",") },
    });
    // La fila sigue siendo pequeña: 500 ids de cuatro cifras y sus comas son 2,5 KB.
    const stored = f.db.prepare<{ bytes: number }>("SELECT length(CAST(detail AS BLOB)) AS bytes FROM audit_events ORDER BY id DESC LIMIT 1").get();
    expect(stored?.bytes).toBeGreaterThan(2_000);
    expect(stored?.bytes).toBeLessThan(3_000);

    // Con `all` quedan 1 500 invitaciones en 501 tramos: esa lista no cabe, y el evento lleva solo la cuenta.
    f.advance(1_000);
    const rest = await f.signedPost(REVOKE, JSON.stringify({ all: true }));
    expect(rest.json()).toEqual({ ok: true, revoked: 1_500, inFlight: 0 });
    expect(f.state.audit.tail(1)[0]).toMatchObject({ kind: "invites.revoked", subject: null, detail: { by: "all", revoked: 1_500, inFlight: 0, ids: null } });
    // Lo que ese evento no lleva está en cada invitación: quién la revocó y cuándo.
    expect(f.state.invites.counts()).toMatchObject({ issued: 0, revoked: 2_000 });
    expect(f.state.invites.list({ status: "revoked", after: 1_998, limit: 2 }).map((invite) => [invite.id, invite.revokedBy, invite.revokedAt])).toEqual([
      [1_999, KEY_ID, AFTERNOON],
      [2_000, KEY_ID, AFTERNOON + 1_000],
    ]);
    expect(f.state.audit.verify()).toMatchObject({ ok: true });
  });

  /*
   * Fastify añade sola una ruta HEAD por cada GET. En las del operador era una
   * cuarta operación firmada que docs/api.md no lista, y gastaba su nonce. Nada
   * del repositorio ni del despliegue pide HEAD —los health checks piden GET—,
   * así que la app las apaga (`exposeHeadRoutes: false` en src/app.ts).
   *
   * Ninguna afirmación de la tabla habla de métodos: por eso este test no lleva
   * etiqueta entre corchetes.
   */
  it("TM-OP-01: un HEAD no es ninguna ruta, firmado o sin firmar: responde 404, y en las del operador no gasta nonce ni deja evento", async () => {
    const f = await fixture();
    const events = f.state.audit.head().count;
    const gets = ["/v1/live", "/v1/health", "/v1/events", ISSUE];

    for (const url of [...gets, REVOKE]) {
      expect((await f.app.inject({ method: "HEAD", url })).statusCode, url).toBe(404);
      expect(f.app.hasRoute({ method: "HEAD", url }), url).toBe(false);
    }
    // Ni con la firma de un HEAD, ni con la de la consulta.
    expect((await f.app.inject({ method: "HEAD", url: ISSUE, headers: f.sign("HEAD", ISSUE) })).statusCode).toBe(404);
    expect((await f.app.inject({ method: "HEAD", url: ISSUE, headers: f.sign("GET", ISSUE) })).statusCode).toBe(404);
    // Ninguna llegó a la verificación de la firma: no hay motivo en el log, ni nonce guardado, ni evento.
    expect(f.reasons()).toEqual([]);
    expect(f.state.operatorKeys.purgeNonces(Number.MAX_SAFE_INTEGER)).toBe(0);
    expect(f.state.audit.head().count).toBe(events);
    // La app no tiene registrada ninguna ruta HEAD, de estas ni de otras.
    expect(f.app.printRoutes({ commonPrefix: false })).not.toContain("HEAD");

    // Control: los GET siguen ahí.
    for (const url of gets) {
      expect(f.app.hasRoute({ method: "GET", url }), url).toBe(true);
    }
    expect((await f.app.inject({ method: "GET", url: "/v1/live" })).statusCode).toBe(200);
    expect((await f.app.inject({ method: "GET", url: ISSUE, headers: f.sign("GET", ISSUE) })).statusCode).toBe(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Límites que constan en los documentos
// ─────────────────────────────────────────────────────────────────────────────

describe("límites que constan en los documentos", () => {
  /*
   * TM-INV-08 dice «rechazo de un código existente». Lo que deja evento (y
   * gasta cupo) es el rechazo por el ESTADO del código; así lo cuentan
   * docs/api.md y docs/operations.md, y es a propósito. La consecuencia: un
   * canje con un código vivo y una dirección que ya es residente se rechaza con
   * 409 sin evento, sin gastar el cupo de rechazos y sin gastar el código.
   * Quien ha visto un código ajeno puede preguntar si sigue vivo las veces que
   * quiera (solo lo frena el limitador por minuto) sin que quede nada en la
   * auditoría. No le da nada que no tuviera: el código es al portador.
   */
  it("TM-INV-08: un código vivo rechazado porque la dirección ya es residente no deja evento ni gasta el cupo de rechazos", async () => {
    const alreadyResident: StellarService["mintResident"] = async () => {
      throw new RelayerError("ALREADY_RESIDENT", "Esta dirección ya tiene su soulbound de residente.");
    };
    const f = await fixture({ env: { REDEEM_FAILURES_PER_IP_PER_HOUR: "3" }, service: fakeService({ mintResident: vi.fn(alreadyResident) }) });
    const {
      codes: [code],
    } = f.issue(1);
    const resident = freshAddr();
    const events = f.state.audit.head().count;

    for (let i = 0; i < 30; i += 1) {
      const res = await f.redeem(code as string, resident);
      expect([res.statusCode, errorCode(res)]).toEqual([409, "ALREADY_RESIDENT"]);
    }
    // Treinta rechazos de un código que existe: ningún evento, ningún rechazo contado, y el código sigue libre.
    expect(f.state.audit.head().count).toBe(events);
    expect(f.failuresCounted()).toBe(0);
    expect(f.state.invites.counts()).toMatchObject({ issued: 1, reserved: 0 });
    // Control: con un código que no existe la respuesta es otra, y esa sí cuenta.
    expect((await f.redeem(generateInviteCode(), resident)).statusCode).toBe(404);
    expect(f.failuresCounted()).toBe(1);
  });

  /*
   * El 401 es idéntico para todos los fallos, pero /v1/health publica cuántos
   * eventos tiene la auditoría, y un rechazo que nombra una llave que consta
   * deja evento (hasta 20 por llave y hora). Desde fuera, sin ninguna clave,
   * se distingue un id de llave que existe de uno que no. Los ids no son
   * secretos (`keygen` propone `op-AAAA-MM`); lo que se pierde es lo que el 401
   * uniforme quería callar. Está en «Qué NO impide» de docs/threat-model.md.
   */
  it("TM-OP-01: el contador público de la auditoría delata si un id de llave consta, aunque el 401 sea el mismo", async () => {
    const f = await fixture();
    const published = async (): Promise<number> =>
      ((await f.app.inject({ method: "GET", url: "/v1/health" })).json() as { audit: { count: number } }).audit.count;
    /** Cuatro cabeceras con buena forma y sin ninguna clave detrás. */
    const guess = (keyId: string): Promise<LightMyRequestResponse> =>
      f.app.inject({
        method: "GET",
        url: ISSUE,
        headers: {
          [OPERATOR_HEADERS.keyId]: keyId,
          [OPERATOR_HEADERS.timestamp]: String(Math.floor(f.now() / 1000)),
          [OPERATOR_HEADERS.nonce]: "A".repeat(22),
          [OPERATOR_HEADERS.signature]: `${"A".repeat(86)}==`,
        },
      });

    const before = await published();
    const unknown = await guess("op-2026-11");
    const afterUnknown = await published();
    const known = await guess(KEY_ID);
    const afterKnown = await published();

    expect([unknown.statusCode, known.statusCode]).toEqual([401, 401]);
    expect(known.body).toBe(unknown.body);
    expect([afterUnknown - before, afterKnown - afterUnknown]).toEqual([0, 1]);
  });

  /*
   * El tope de 20 rechazos auditados por llave y hora lo gasta cualquiera:
   * basta nombrar la llave, sin clave ninguna. Gastado, lo que venga después en
   * esa hora responde 401 y queda en el log, pero ya no en la auditoría. Eso
   * incluye el único rechazo que solo se produce con una firma buena: la
   * repetición de una petición capturada (`replayed_nonce`). No sirve para
   * emitir ni para revocar, y no toca los eventos que ya están. Está en «Qué
   * NO impide» de docs/threat-model.md y en la tabla de docs/operations.md.
   */
  it("TM-INV-08: veinte peticiones sin clave que nombran una llave agotan su tope de auditoría, y una firma repetida ya no deja evento", async () => {
    const f = await fixture();
    const get = async (headers: Record<string, string>): Promise<number> => (await f.app.inject({ method: "GET", url: ISSUE, headers })).statusCode;
    /** Solo nombra la llave: ni la fecha ni la firma valen nada. */
    const anonymous = {
      [OPERATOR_HEADERS.keyId]: KEY_ID,
      [OPERATOR_HEADERS.timestamp]: "1",
      [OPERATOR_HEADERS.nonce]: "A".repeat(22),
      [OPERATOR_HEADERS.signature]: `${"A".repeat(86)}==`,
    };
    const captured = f.sign("GET", ISSUE);
    expect(await get(captured)).toBe(200);
    const before = f.state.audit.head().count;

    // Control: con el tope sin gastar, la repetición queda en la auditoría.
    expect(await get(captured)).toBe(401);
    expect(f.state.audit.tail(1)[0]).toMatchObject({ kind: "operator.rejected", subject: `key:${KEY_ID}`, detail: { reason: "replayed_nonce" } });

    for (let i = 0; i < 19; i += 1) expect(await get(anonymous)).toBe(401);
    expect(f.state.audit.head().count).toBe(before + 20);

    // La misma repetición, con el tope gastado desde fuera: 401, en el log, y nada en la auditoría.
    expect(await get(captured)).toBe(401);
    expect(f.reasons().at(-1)).toBe("replayed_nonce");
    expect(f.state.audit.head().count).toBe(before + 20);
    expect(f.state.audit.tail(1)[0]).toMatchObject({ kind: "operator.rejected", detail: { reason: "stale_timestamp" } });
    // Lo que sí se acepta sigue dejando su evento: el tope es solo de los rechazos.
    f.issue(1);
    expect((await f.signedPost(REVOKE, '{"all":true}')).statusCode).toBe(200);
    expect(f.state.audit.tail(1)[0]).toMatchObject({ kind: "invites.revoked", actor: `operator:${KEY_ID}` });

    // El tope dura una hora desde el primer rechazo auditado: un segundo antes sigue gastado, y al cumplirse se vuelve a auditar.
    const capped = f.state.audit.head().count;
    f.advance(HOUR - 1_000);
    expect(await get(anonymous)).toBe(401);
    expect(f.state.audit.head().count).toBe(capped);
    f.advance(1_000);
    expect(await get(anonymous)).toBe(401);
    expect(f.state.audit.head().count).toBe(capped + 1);
    expect(f.state.audit.verify()).toMatchObject({ ok: true });
  });

  /*
   * El nonce se guarda con la hora del relayer y se borra a los diez minutos de
   * esa hora (`OPERATOR_NONCE_RETENTION_MS`, src/maintenance.ts). Con un reloj
   * que solo avanza no queda hueco (está en «ataques que no rompen nada»). Pero
   * el relayer no recuerda la hora más alta que ha visto: si después de una
   * purga su reloj vuelve a menos de dos minutos de la hora firmada, la petición
   * vuelve a estar en ventana y su nonce ya no consta. Con la purga a los diez
   * minutos, que es el caso de este test, basta retroceder seis minutos (ocho si
   * la petición se firmó con los dos relojes en hora); como la purga corre cada
   * hora, puede hacer falta más. Hace falta una petición capturada entera y un
   * reloj que da marcha atrás; se repite esa petición tal cual, y nada más. Está
   * en «Qué NO impide» de docs/threat-model.md, con esos mismos números.
   */
  it("TM-OP-02: si el reloj del relayer retrocede después de purgar los nonces, una petición ya aceptada vuelve a pasar", async () => {
    const f = await fixture();
    const all = '{"all":true}';
    f.issue(2);
    const captured = f.sign("POST", REVOKE, all);
    expect((await f.signedPost(REVOKE, all, captured)).json()).toMatchObject({ ok: true, revoked: 2 });
    expect((await f.signedPost(REVOKE, all, captured)).statusCode).toBe(401);

    // Diez minutos después el mantenimiento borra el nonce, y el operador emite un lote nuevo.
    f.advance(600_000);
    expect(runMaintenance(f.state, f.now()).noncesPurged).toBe(1);
    f.issue(3);
    expect((await f.signedPost(REVOKE, all, captured)).statusCode).toBe(401);

    // El reloj vuelve a donde estaba: la revocación capturada se lleva por delante el lote nuevo.
    f.advance(-600_000);
    const replayed = await f.signedPost(REVOKE, all, captured);
    expect(replayed.statusCode).toBe(200);
    expect(replayed.json()).toMatchObject({ ok: true, revoked: 3 });
    expect(f.reasons()).toEqual(["replayed_nonce", "stale_timestamp"]);
    // Una vez: repetida, su nonce vuelve a constar. Y con un byte cambiado no pasa nunca.
    expect((await f.signedPost(REVOKE, all, captured)).statusCode).toBe(401);
    expect((await f.signedPost(REVOKE, `${all} `, captured)).statusCode).toBe(401);
    expect(f.reasons().slice(2)).toEqual(["replayed_nonce", "bad_signature"]);

    // Cuánto tiene que retroceder: seis minutos si la petición se firmó con el reloj del operador
    // dos minutos adelantado (lo más que admite la ventana), y ocho si los dos relojes iban en hora.
    const g = await fixture();
    const get = async (headers: Record<string, string>): Promise<number> => (await g.app.inject({ method: "GET", url: ISSUE, headers })).statusCode;
    const inSync = g.sign("GET", ISSUE);
    const ahead = g.sign("GET", ISSUE, "", { now: g.now() + 120_000 });
    expect([await get(inSync), await get(ahead)]).toEqual([200, 200]);
    g.advance(600_000);
    expect(runMaintenance(g.state, g.now()).noncesPurged).toBe(2);
    // Cinco minutos y 59 segundos atrás: ninguna de las dos.
    g.advance(-359_000);
    expect([await get(inSync), await get(ahead)]).toEqual([401, 401]);
    // Seis minutos: pasa la que se firmó con el reloj adelantado.
    g.advance(-1_000);
    expect([await get(inSync), await get(ahead)]).toEqual([401, 200]);
    // Siete minutos y 59 segundos: la otra todavía no. Ocho: pasa.
    g.advance(-119_000);
    expect(await get(inSync)).toBe(401);
    g.advance(-1_000);
    expect(await get(inSync)).toBe(200);
    expect(g.reasons()).toEqual(["stale_timestamp", "stale_timestamp", "stale_timestamp", "stale_timestamp"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Ataques que no rompen nada
// ─────────────────────────────────────────────────────────────────────────────

describe("ataques que no rompen nada", () => {
  it("TM-OP-01: sin firma no se llega a ningún handler, con el método, las cabeceras o el cuerpo que sea", async () => {
    const f = await fixture();
    f.issue(2);
    const signed = f.sign("GET", ISSUE);
    const nonce = signed[OPERATOR_HEADERS.nonce] as string;
    const attempts: Array<[string, InjectOptions, number]> = [
      // Una cabecera repetida no se queda con "la primera" ni con "la última": se rechaza.
      ["el nonce dos veces", { method: "GET", url: ISSUE, headers: { ...signed, [OPERATOR_HEADERS.nonce]: [nonce, nonce] } }, 401],
      ["el nonce con dos capitalizaciones", { method: "GET", url: ISSUE, headers: { ...f.sign("GET", ISSUE), "X-Raiz-Nonce": "A".repeat(22) } }, 401],
      ["el id de llave dos veces", { method: "GET", url: ISSUE, headers: { ...f.sign("GET", ISSUE), [OPERATOR_HEADERS.keyId]: [KEY_ID, KEY_ID] } }, 401],
      ["la firma en base64url", { method: "GET", url: ISSUE, headers: { ...signed, [OPERATOR_HEADERS.signature]: `${"-".repeat(86)}==` } }, 401],
      ["revocar todo sin firma", { method: "POST", url: REVOKE, payload: { all: true } }, 401],
      ["revocar todo como formulario", { method: "POST", url: REVOKE, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "all=true" }, 401],
      // Los métodos que no son de ninguna ruta del operador no llegan ni a la verificación de la firma.
      ["revocar con el método en una cabecera", { method: "GET", url: REVOKE, headers: { ...f.sign("GET", REVOKE), "x-http-method-override": "POST" } }, 404],
      ["HEAD", { method: "HEAD", url: ISSUE }, 404],
      ["PUT", { method: "PUT", url: REVOKE, payload: { all: true } }, 404],
      ["DELETE", { method: "DELETE", url: ISSUE }, 404],
      ["PATCH", { method: "PATCH", url: ISSUE, payload: { all: true } }, 404],
      ["OPTIONS", { method: "OPTIONS", url: ISSUE }, 404],
      // Lo único que no responde 401 sin firma en una ruta que existe: un cuerpo que no cabe se corta antes de mirar nada.
      ["64 KB sin firma", { method: "POST", url: REVOKE, headers: { "content-type": "application/json" }, payload: "x".repeat(OPERATOR_BODY_LIMIT_BYTES + 1) }, 413],
    ];
    for (const [what, request, status] of attempts) expect((await f.app.inject(request)).statusCode, what).toBe(status);

    // No se revocó nada, y ninguna de esas peticiones dejó un nonce guardado.
    expect(f.state.invites.counts()).toMatchObject({ issued: 2, revoked: 0 });
    expect(f.state.operatorKeys.purgeNonces(Number.MAX_SAFE_INTEGER)).toBe(0);
    // Las mismas cabeceras con otra capitalización son las mismas cabeceras.
    const upper = Object.fromEntries(Object.entries(f.sign("GET", ISSUE)).map(([name, value]) => [name.toUpperCase(), value]));
    expect((await f.app.inject({ method: "GET", url: ISSUE, headers: upper })).statusCode).toBe(200);
  });

  it("TM-OP-02: una petición aceptada no vuelve a pasar en ningún momento de su vida, ni justo cuando se purga su nonce", async () => {
    const f = await fixture();
    const get = async (headers: Record<string, string>): Promise<number> => (await f.app.inject({ method: "GET", url: ISSUE, headers })).statusCode;

    // La ventana: 120 segundos justos pasan, 121 no, hacia los dos lados.
    expect(await get(f.sign("GET", ISSUE, "", { now: f.now() + 120_000 }))).toBe(200);
    expect(await get(f.sign("GET", ISSUE, "", { now: f.now() - 120_000 }))).toBe(200);
    expect(await get(f.sign("GET", ISSUE, "", { now: f.now() + 121_000 }))).toBe(401);
    expect(await get(f.sign("GET", ISSUE, "", { now: f.now() - 121_000 }))).toBe(401);

    // El caso que más dura: firmada con el reloj del operador 120 s adelantado, vale 240 s.
    const longest = f.sign("GET", ISSUE, "", { now: f.now() + 120_000 });
    expect(await get(longest)).toBe(200);
    const replays: number[] = [];
    for (const elapsed of [0, 1_000, 120_000, 239_000, 240_000]) {
      f.advance(elapsed - (f.now() - AFTERNOON));
      // El mantenimiento corre en medio: todavía no puede borrar ese nonce.
      expect(runMaintenance(f.state, f.now()).noncesPurged).toBe(0);
      replays.push(await get(longest));
    }
    expect(replays).toEqual([401, 401, 401, 401, 401]);
    // A los diez minutos el nonce se borra; para entonces la fecha firmada ya no pasa.
    f.advance(600_000 - (f.now() - AFTERNOON));
    expect(runMaintenance(f.state, f.now()).noncesPurged).toBeGreaterThan(0);
    expect(await get(longest)).toBe(401);
    expect(f.reasons()).toEqual([
      "stale_timestamp",
      "stale_timestamp",
      "replayed_nonce",
      "replayed_nonce",
      "replayed_nonce",
      "replayed_nonce",
      "replayed_nonce",
      "stale_timestamp",
    ]);

    // El mismo nonce con otra petición de la misma llave tampoco pasa.
    const nonce = "AAECAwQFBgcICQoLDA0ODw";
    expect(await get(f.sign("GET", ISSUE, "", { nonce }))).toBe(200);
    expect((await f.signedPost(REVOKE, '{"all":true}', f.sign("POST", REVOKE, '{"all":true}', { nonce }))).statusCode).toBe(401);
  });

  it("TM-OP-03: lo que se firma es lo que llega, byte a byte: ruta, query, cuerpo y audiencia", async () => {
    const f = await fixture();
    f.issue(3);
    const all = '{"all":true}';
    const listing = `${ISSUE}?status=issued&limit=1`;
    const get = (url: string, headers: Record<string, string>): Promise<LightMyRequestResponse> => f.app.inject({ method: "GET", url, headers });

    const rejected: Array<[string, Promise<LightMyRequestResponse>]> = [
      // La misma ruta escrita de otra forma es otra cosa firmada (o no es ninguna ruta).
      ["ruta codificada, firma de la ruta normal", get("/v1/operator/%69nvites", f.sign("GET", ISSUE))],
      ["la query en otro orden", get(`${ISSUE}?limit=1&status=issued`, f.sign("GET", listing))],
      ["la query con un parámetro de más", get(`${listing}&after=0`, f.sign("GET", listing))],
      ["la firma de una consulta, en la revocación", f.signedPost(REVOKE, all, f.sign("GET", ISSUE))],
      ["la firma de una revocación, en la emisión", f.signedPost(ISSUE, all, f.sign("POST", REVOKE, all))],
      // El cuerpo: ni vacío por `{}`, ni `{}` por vacío, ni el mismo JSON con un salto de línea.
      ["`{}` con la firma del cuerpo vacío", f.signedPost(REVOKE, "{}", f.sign("POST", REVOKE, ""))],
      ["sin cuerpo con la firma de `{}`", f.app.inject({ method: "POST", url: REVOKE, headers: f.sign("POST", REVOKE, "{}") })],
      ["un salto de línea al final", f.signedPost(REVOKE, `${all}\n`, f.sign("POST", REVOKE, all))],
      ["un BOM delante", f.signedPost(REVOKE, `﻿${all}`, f.sign("POST", REVOKE, all))],
      ["las mismas claves, repetidas", f.signedPost(REVOKE, '{"all":false,"all":true}', f.sign("POST", REVOKE, all))],
      // La audiencia: otra red, la clave del firmante en vez de la cuenta, o con otra capitalización.
      ["audiencia de mainnet", f.signedPost(REVOKE, all, f.sign("POST", REVOKE, all, { audience: `mainnet:${f.config.adminPublicKey}` }))],
      ["audiencia con la clave del firmante", f.signedPost(REVOKE, all, f.sign("POST", REVOKE, all, { audience: `testnet:${f.config.signerPublicKey}` }))],
      ["audiencia con otra capitalización", f.signedPost(REVOKE, all, f.sign("POST", REVOKE, all, { audience: f.audience.replace("testnet", "Testnet") }))],
      ["audiencia con un espacio al final", f.signedPost(REVOKE, all, f.sign("POST", REVOKE, all, { audience: `${f.audience} ` }))],
    ];
    for (const [what, sent] of rejected) {
      const res = await sent;
      expect([res.statusCode, errorCode(res)], what).toEqual([401, UNAUTHORIZED]);
    }
    expect(f.reasons()).toEqual(rejected.map(() => "bad_signature"));
    expect(f.state.invites.counts()).toMatchObject({ issued: 3, revoked: 0 });

    // Firmada tal como viaja, la ruta codificada sí es la consulta, y la revocación revoca.
    expect((await get("/v1/operator/%69nvites", f.sign("GET", "/v1/operator/%69nvites"))).statusCode).toBe(200);
    expect((await get(listing, f.sign("GET", listing))).statusCode).toBe(200);
    expect((await f.signedPost(REVOKE, all)).json()).toEqual({ ok: true, revoked: 3, inFlight: 0 });
    // Una ruta que no es exactamente la registrada no llega a ningún handler del operador.
    for (const url of [`${ISSUE}/`, "/v1//operator/invites", "/v1/operator/INVITES", `${REVOKE}/..`]) {
      expect((await get(url, f.sign("GET", url))).statusCode, url).toBe(404);
    }
  });

  it("TM-OP-04: una llave retirada no vuelve con otro id, con el suyo ni con lo que ya había firmado", async () => {
    const f = await fixture();
    const all = '{"all":true}';
    const stale = f.sign("POST", REVOKE, all);
    f.issue(2);

    // Retirada por ausencia: OPERATOR_KEYS llega vacío en un arranque.
    expect(f.state.operatorKeys.sync([])).toEqual({ added: [], retired: [KEY_ID] });
    const events = f.state.audit.head().count;

    const comebacks = [
      [operatorKey()],
      // La misma clave pública con otro id, sola o junto a la retirada.
      [operatorKey({ id: "op-2027-01" })],
      [operatorKey({ status: "retired" }), operatorKey({ id: "op-2027-01" })],
      [operatorKey({ id: KEY_ID.toUpperCase() })],
      // El id retirado, con una clave nueva.
      [operatorKey({ publicKey: Keypair.random().publicKey() })],
    ];
    for (const configured of comebacks) expect(() => f.state.operatorKeys.sync(configured)).toThrow(OperatorKeysError);
    expect(f.state.operatorKeys.list().map((key) => [key.id, key.status])).toEqual([[KEY_ID, "retired"]]);
    expect(f.state.audit.head().count).toBe(events);

    // Ni lo que firmó cuando estaba activa, ni lo que firme ahora, con su id o con el que quiso estrenar.
    expect((await f.signedPost(REVOKE, all, stale)).statusCode).toBe(401);
    expect((await f.signedPost(REVOKE, all)).statusCode).toBe(401);
    expect((await f.signedPost(REVOKE, all, f.sign("POST", REVOKE, all, { keyId: "op-2027-01" }))).statusCode).toBe(401);
    expect((await f.app.inject({ method: "GET", url: ISSUE, headers: f.sign("GET", ISSUE) })).statusCode).toBe(401);
    expect(f.reasons()).toEqual(["retired_key", "retired_key", "unknown_key", "retired_key"]);
    expect(f.state.invites.counts()).toMatchObject({ issued: 2, revoked: 0 });
  });

  it("TM-INV-08: ninguna escritura que no sea un INSERT nuevo entra en la tabla de auditoría", async () => {
    const f = await fixture();
    f.issue(1);
    const before = f.db.prepare("SELECT * FROM audit_events ORDER BY id").all();
    const row = "(id, at, kind, actor, detail, prev_hash, hash) VALUES (1, 1, 'x', 'y', '{}', zeroblob(32), zeroblob(32))";
    const writes = [
      "UPDATE OR IGNORE audit_events SET actor = 'otro' WHERE id = 1",
      "UPDATE OR FAIL audit_events SET actor = 'otro' WHERE id = 1",
      "UPDATE OR ROLLBACK audit_events SET actor = 'otro' WHERE id = 1",
      "UPDATE OR REPLACE audit_events SET id = 2 WHERE id = 1",
      "UPDATE audit_events SET id = 99 WHERE id = 1",
      "UPDATE audit_events SET hash = zeroblob(32) WHERE id = 2",
      "WITH t AS (SELECT 1 AS id) UPDATE audit_events SET actor = 'otro' WHERE id IN (SELECT id FROM t)",
      "DELETE FROM audit_events WHERE id = 1 RETURNING id",
      "DELETE FROM audit_events WHERE rowid = 2",
      `INSERT INTO audit_events ${row} ON CONFLICT (id) DO UPDATE SET actor = 'otro'`,
      `INSERT INTO audit_events ${row} ON CONFLICT DO NOTHING`,
      `INSERT OR IGNORE INTO audit_events ${row}`,
      `INSERT OR REPLACE INTO audit_events ${row}`,
    ];
    for (const sql of writes) expect(() => f.db.exec(sql), sql).toThrow(/solo insercion/);
    expect(f.db.prepare("SELECT * FROM audit_events ORDER BY id").all()).toEqual(before);
    expect(f.state.audit.verify()).toMatchObject({ ok: true, count: 2 });
  });

  it("TM-INV-09 y TM-INV-12: un código puesto donde no toca (URL, query, cabeceras, cuerpos rotos) no queda en los logs, en la base, en su WAL ni en un respaldo", async () => {
    const f = await fixture();
    const {
      codes: [code],
    } = f.issue(1);
    const typed = formatInviteCode(code as string);
    const address = freshAddr();
    const withCodes = JSON.stringify({ territoryId: BARRIO, expiresAt: Math.floor(f.now() / 1000) + 3_600, codeHashes: [], codes: [typed] });
    const good = JSON.stringify({ territoryId: BARRIO, expiresAt: Math.floor(f.now() / 1000) + 3_600, codeHashes: [hashInviteCode(generateInviteCode()).toString("hex")] });

    const requests: Array<[string, InjectOptions, number]> = [
      ["el código en la ruta", { method: "GET", url: `/v1/invites/${typed}` }, 404],
      ["en la query del canje", { method: "POST", url: `${REDEEM}?code=${typed}`, headers: CLIENT, payload: { code: "x", address } }, 400],
      ["en un JSON roto", { method: "POST", url: REDEEM, headers: { ...CLIENT, "content-type": "application/json" }, payload: `{"code": ${typed}, "address": "${address}"}` }, 400],
      ["en un JSON con __proto__", { method: "POST", url: REDEEM, headers: { ...CLIENT, "content-type": "application/json" }, payload: `{"__proto__": {"x": 1}, "code": "${typed}", "address": "${address}"}` }, 400],
      ["como texto plano", { method: "POST", url: REDEEM, headers: { ...CLIENT, "content-type": "text/plain" }, payload: typed }, 400],
      ["como formulario", { method: "POST", url: REDEEM, headers: { ...CLIENT, "content-type": "application/x-www-form-urlencoded" }, payload: `code=${typed}&address=${address}` }, 400],
      ["dentro del Content-Type", { method: "POST", url: REDEEM, headers: { ...CLIENT, "content-type": `application/${code as string}` }, payload: "{}" }, 400],
      ["en un cuerpo que no cabe", { method: "POST", url: REDEEM, headers: CLIENT, payload: { code: typed, address, padding: "x".repeat(9_000) } }, 413],
      ["donde va la dirección", { method: "POST", url: REDEEM, headers: CLIENT, payload: { code: typed, address: code } }, 400],
      ["dentro de un arreglo", { method: "POST", url: REDEEM, headers: CLIENT, payload: { code: [typed], address } }, 400],
      ["como idempotency-key y como id de petición", { method: "POST", url: REDEEM, headers: { ...CLIENT, "idempotency-key": typed, "x-request-id": typed, "request-id": typed }, payload: { code: "x", address } }, 400],
      // Por las rutas del operador, firmadas o no.
      ["como id de llave", { method: "GET", url: ISSUE, headers: { ...f.sign("GET", ISSUE), [OPERATOR_HEADERS.keyId]: code as string } }, 401],
      ["en la query de la consulta, firmada", { method: "GET", url: `${ISSUE}?code=${typed}`, headers: f.sign("GET", `${ISSUE}?code=${typed}`) }, 400],
      ["en un campo `codes` de la emisión, firmada", { method: "POST", url: ISSUE, headers: { ...f.sign("POST", ISSUE, withCodes), "content-type": "application/json" }, payload: withCodes }, 400],
      // La query de un POST del operador no se valida: la emisión sale adelante con el código pegado a la URL.
      ["en la query de la emisión, firmada", { method: "POST", url: `${ISSUE}?codes=${typed}`, headers: { ...f.sign("POST", `${ISSUE}?codes=${typed}`, good), "content-type": "application/json" }, payload: good }, 200],
    ];
    for (const [what, request, status] of requests) {
      const res = await f.app.inject(request);
      expect(res.statusCode, what).toBe(status);
      // La respuesta tampoco lo repite.
      expect(res.body.includes(code as string) || res.body.includes(typed), what).toBe(false);
    }
    // Y al final, el canje de verdad, para que conste todo lo que un canje escribe.
    expect((await f.redeem(typed.toLowerCase(), address)).statusCode).toBe(200);

    const snapshot = join(f.dir, "copia.snapshot");
    createBackup(f.db, snapshot);
    const wal = `${f.db.path}-wal`;
    const disk = Buffer.concat([readFileSync(f.db.path), existsSync(wal) ? readFileSync(wal) : Buffer.alloc(0), readFileSync(snapshot)]);
    const diskText = disk.toString("latin1");
    const logText = f.logs.text();

    // Control: el escaneo encuentra lo que sí se guarda, y los logs sí registraron esas peticiones.
    expect(disk.includes(hashInviteCode(code as string))).toBe(true);
    expect(diskText).toContain(address);
    expect(f.logs.lines().filter((line) => line["msg"] === "request completed").length).toBeGreaterThanOrEqual(requests.length);

    const forms = [code as string, typed, (code as string).toLowerCase(), typed.toLowerCase(), (code as string).slice(0, 10), typed.slice(0, 11), (code as string).slice(10), typed.slice(12)];
    for (const form of forms) {
      expect(diskText.includes(form), `la base, su WAL o el respaldo contienen ${form.length} símbolos del código`).toBe(false);
      expect(logText.includes(form) || logText.includes(encodeURIComponent(form)), `los logs contienen ${form.length} símbolos del código`).toBe(false);
    }
    expect(JSON.stringify(f.state.audit.tail(100))).not.toContain(code as string);
  });
});
