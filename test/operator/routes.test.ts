/**
 * Las rutas del operador por HTTP: quién puede llamarlas (la firma de
 * src/operator/auth.ts, verificada sobre los bytes exactos que llegan) y qué
 * reciben y devuelven. Emitir, consultar y revocar invitaciones.
 *
 * La firma en sí —el vector del anexo B, cada cabecera— se prueba en
 * test/operator/auth.test.ts. Aquí se prueba que la app la exige de verdad.
 */
import { Keypair } from "@stellar/stellar-sdk";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { generateInviteCode, hashInviteCode } from "../../src/invites/code.js";
import { OPERATOR_HEADERS, operatorAudience } from "../../src/operator/auth.js";
import { OperatorKeysError } from "../../src/operator/keys.js";
import { OPERATOR_REJECTIONS_AUDITED_PER_KEY_PER_HOUR } from "../../src/rateLimit.js";
import { OPERATOR_BODY_LIMIT_BYTES, OPERATOR_UNAUTHORIZED_MESSAGE } from "../../src/routes/operator.js";
import { sqliteState } from "../../src/state.js";
import { BARRIO, TX, captureLogs, fakeService, freshAddr, makeApp, post, testConfig } from "../helpers/app.js";
import { freshDatabase } from "../helpers/db.js";
import { KEY_ID, OPERATOR_ENV, type SignedRequestOptions, VECTOR_KEYPAIR, operatorKey, operatorRequest } from "../helpers/operator.js";

const ISSUE = "/v1/operator/invites";
const REVOKE = "/v1/operator/invites/revoke";
const DAY_S = 86_400;
const UNAUTHORIZED = { ok: false, error: { code: "OPERATOR_UNAUTHORIZED", message: OPERATOR_UNAUTHORIZED_MESSAGE, retryable: false } };

const nowSeconds = (): number => Math.floor(Date.now() / 1000);
const newHashes = (n: number): string[] => Array.from({ length: n }, () => hashInviteCode(generateInviteCode()).toString("hex"));
const issueBody = (codeHashes: string[], over: Record<string, unknown> = {}): Record<string, unknown> => ({
  territoryId: BARRIO,
  expiresAt: nowSeconds() + DAY_S,
  codeHashes,
  ...over,
});

async function fixture(env: Record<string, string> = {}) {
  const db = freshDatabase();
  const state = sqliteState(db);
  const config = testConfig({ ...OPERATOR_ENV, ...env });
  state.operatorKeys.sync(config.operatorKeys);
  const logs = captureLogs();
  const service = fakeService();
  const app = await makeApp({ config, state, service, logger: logs.logger });
  const audience = operatorAudience(config.network, config.adminPublicKey);
  const call = (
    method: "GET" | "POST",
    url: string,
    body?: unknown,
    opts: Partial<SignedRequestOptions> = {},
  ): Promise<LightMyRequestResponse> => operatorRequest(app, method, url, body, { audience, ...opts });
  /** Emite `n` códigos por la API y devuelve los códigos, que solo conoce quien los generó. */
  const issue = async (n = 1, over: Record<string, unknown> = {}): Promise<{ codes: string[]; batchId: string }> => {
    const codes = Array.from({ length: n }, () => generateInviteCode());
    const res = await call("POST", ISSUE, issueBody(codes.map((code) => hashInviteCode(code).toString("hex")), over));
    expect(res.statusCode).toBe(200);
    return { codes, batchId: (res.json() as { batchId: string }).batchId };
  };
  const rejections = (): Array<Record<string, unknown>> => logs.lines().filter((line) => line["msg"] === "petición de operador rechazada");
  return { db, state, config, app, audience, call, issue, logs, rejections, service };
}

describe("quién puede llamar a las rutas del operador", () => {
  it("[TM-OP-01] sin firma, con firma inválida o con una llave desconocida: 401, siempre con el mismo cuerpo, y no se hace nada", async () => {
    const { app, state, call, audience, rejections } = await fixture();
    const body = issueBody(newHashes(2));
    const stranger = Keypair.random();
    const routes: Array<["GET" | "POST", string, unknown]> = [
      ["POST", ISSUE, body],
      ["GET", ISSUE, undefined],
      ["POST", REVOKE, { all: true }],
    ];

    const attempts: Array<[string, (method: "GET" | "POST", url: string, payload: unknown) => Promise<LightMyRequestResponse>, string]> = [
      // Sin ninguna cabecera: una petición cualquiera de internet.
      ["sin cabeceras", (method, url, payload) => app.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as object }) }), "missing_headers"],
      // Falta una de las cuatro.
      ["sin la firma", (method, url, payload) => call(method, url, payload, { omit: [OPERATOR_HEADERS.signature] }), "missing_headers"],
      // Una llave que no consta, aunque la firma sea correcta para su clave.
      ["llave desconocida", (method, url, payload) => call(method, url, payload, { keyId: "op-de-otro", keypair: stranger }), "unknown_key"],
      // El id de una llave que sí consta, firmado con otra clave.
      ["firma de otra clave", (method, url, payload) => call(method, url, payload, { keypair: stranger }), "bad_signature"],
      // Una firma que no es una firma.
      ["firma con otra forma", (method, url, payload) => call(method, url, payload, { headers: { [OPERATOR_HEADERS.signature]: "AAAA" } }), "malformed"],
      ["un id de llave imposible", (method, url, payload) => call(method, url, payload, { headers: { [OPERATOR_HEADERS.keyId]: "../../etc" } }), "malformed"],
      // La firma de la app publicada (su cabecera heredada) no vale de nada aquí.
      ["la cabecera heredada de la app", (method, url, payload) => app.inject({ method, url, headers: { "x-raiz-app-key": "legacy-app-key" }, ...(payload === undefined ? {} : { payload: payload as object }) }), "missing_headers"],
    ];
    let expected = 0;
    for (const [what, send, reason] of attempts) {
      for (const [method, url, payload] of routes) {
        const res = await send(method, url, payload);
        expect(res.statusCode, `${what} · ${method} ${url}`).toBe(401);
        expect(res.json(), `${what} · ${method} ${url}`).toEqual(UNAUTHORIZED);
        expected += 1;
        expect(rejections().at(-1), `${what} · ${method} ${url}`).toMatchObject({ level: 40, reason });
      }
    }
    expect(rejections()).toHaveLength(expected);
    // No se emitió, no se revocó y no se guardó ningún nonce.
    expect(state.invites.counts()).toEqual({ issued: 0, reserved: 0, redeemed: 0, revoked: 0, expired: 0 });
    expect(state.operatorKeys.purgeNonces(Number.MAX_SAFE_INTEGER)).toBe(0);
    // Y con todo en regla, sí.
    expect((await call("POST", ISSUE, body)).statusCode).toBe(200);
    expect(state.invites.counts().issued).toBe(2);
    expect(audience).toMatch(/^testnet:G[A-Z2-7]{55}$/);
  });

  it("[TM-OP-01] el motivo queda en el log; el id de una llave que no consta, no (lo escribe quien llama)", async () => {
    const { call, rejections, logs } = await fixture();
    const stranger = Keypair.random();

    await call("POST", ISSUE, issueBody(newHashes(1)), { keyId: "id-inventado-por-el-cliente", keypair: stranger });
    await call("POST", ISSUE, issueBody(newHashes(1)), { keypair: stranger });
    expect(rejections().map((line) => [line["reason"], line["keyId"]])).toEqual([
      ["unknown_key", null],
      ["bad_signature", KEY_ID],
    ]);
    expect(logs.text()).not.toContain("id-inventado-por-el-cliente");
    // La firma y el nonce tampoco se copian al log.
    for (const line of logs.lines()) {
      const text = JSON.stringify(line);
      expect(text).not.toMatch(/x-raiz-signature|x-raiz-nonce/);
    }
  });

  it("[TM-OP-02] un nonce repetido se rechaza: la misma petición, enviada dos veces, solo vale la primera", async () => {
    const { call, state, rejections } = await fixture();
    const body = JSON.stringify(issueBody(newHashes(1)));
    const fixed = { nonce: "AAECAwQFBgcICQoLDA0ODw", now: Date.now() };

    expect((await call("POST", ISSUE, body, fixed)).statusCode).toBe(200);
    const replayed = await call("POST", ISSUE, body, fixed);
    expect(replayed.statusCode).toBe(401);
    expect(replayed.json()).toEqual(UNAUTHORIZED);
    expect(rejections().at(-1)).toMatchObject({ reason: "replayed_nonce", keyId: KEY_ID });
    // El mismo nonce en otra petición (otra ruta, otro cuerpo) tampoco pasa.
    expect((await call("POST", REVOKE, { all: true }, fixed)).statusCode).toBe(401);
    expect(state.invites.counts()).toMatchObject({ issued: 1, revoked: 0 });
    // Con un nonce nuevo, sí.
    expect((await call("POST", REVOKE, { all: true })).statusCode).toBe(200);
  });

  it("[TM-OP-02] un timestamp a más de 120 segundos del reloj del relayer se rechaza, hacia atrás o hacia delante", async () => {
    const { call, state, rejections } = await fixture();
    const send = (offsetSeconds: number): Promise<LightMyRequestResponse> =>
      call("POST", ISSUE, issueBody(newHashes(1)), { now: Date.now() + offsetSeconds * 1000 });

    for (const offset of [-125, 125, -3_600, 86_400]) {
      const res = await send(offset);
      expect(res.statusCode, String(offset)).toBe(401);
      expect(res.json()).toEqual(UNAUTHORIZED);
      expect(rejections().at(-1)).toMatchObject({ reason: "stale_timestamp", keyId: KEY_ID });
    }
    expect(state.invites.counts().issued).toBe(0);
    for (const offset of [-110, 0, 110]) expect((await send(offset)).statusCode, String(offset)).toBe(200);
    expect(state.invites.counts().issued).toBe(3);
  });

  it("[TM-OP-03] una firma válida para otra audiencia, otra ruta, otro método u otro cuerpo se rechaza", async () => {
    const { call, state, audience, config, rejections } = await fixture();
    const hashes = newHashes(2);
    const body = JSON.stringify(issueBody(hashes));
    const otherBody = JSON.stringify(issueBody([hashes[0] as string, newHashes(1)[0] as string]));

    const wrong: Array<[string, Partial<SignedRequestOptions>, string?]> = [
      // Otro despliegue: otra cuenta firmante en la misma red, o la misma cuenta en otra red.
      ["otra cuenta", { audience: operatorAudience("testnet", Keypair.random().publicKey()) }],
      ["otra red", { audience: operatorAudience("mainnet", config.adminPublicKey) }],
      ["sin audiencia", { audience: "" }],
      // La firma de una revocación no sirve para emitir, ni la de una consulta.
      ["otra ruta", { signed: { path: REVOKE } }],
      ["otro método", { signed: { method: "GET" } }],
      ["la misma ruta con otra query", { signed: { path: `${ISSUE}?limit=1` } }],
      // El cuerpo firmado no es el que llega: otro hash, o los mismos datos escritos de otra forma.
      ["otro cuerpo", { signed: { body: otherBody } }],
      ["el mismo JSON con otro espaciado", { signed: { body: JSON.stringify(JSON.parse(body), null, 2) } }],
      ["cuerpo vacío", { signed: { body: "" } }],
    ];
    for (const [what, opts] of wrong) {
      const res = await call("POST", ISSUE, body, opts);
      expect(res.statusCode, what).toBe(401);
      expect(res.json(), what).toEqual(UNAUTHORIZED);
      expect(rejections().at(-1), what).toMatchObject({ reason: "bad_signature", keyId: KEY_ID });
    }
    // Una consulta firmada sin su query no vale para otra query.
    const listed = await call("GET", `${ISSUE}?status=issued`, undefined, { signed: { path: ISSUE } });
    expect(listed.statusCode).toBe(401);
    expect(state.invites.counts().issued).toBe(0);

    // La petición correcta, con esa misma audiencia, pasa.
    expect(audience).toBe(`testnet:${config.adminPublicKey}`);
    expect((await call("POST", ISSUE, body)).statusCode).toBe(200);
    expect((await call("GET", `${ISSUE}?status=issued`)).statusCode).toBe(200);
  });

  it("[TM-OP-04] una llave retirada no emite, no consulta ni revoca, y no vuelve a activarse por configuración", async () => {
    const { call, state, issue, rejections } = await fixture();
    await issue(2);

    expect(state.operatorKeys.sync([operatorKey({ status: "retired" })])).toEqual({ added: [], retired: [KEY_ID] });
    const attempts: Array<["GET" | "POST", string, unknown]> = [
      ["POST", ISSUE, issueBody(newHashes(1))],
      ["POST", REVOKE, { all: true }],
      ["GET", ISSUE, undefined],
    ];
    for (const [method, url, body] of attempts) {
      const res = await call(method, url, body);
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      expect(res.json()).toEqual(UNAUTHORIZED);
      expect(rejections().at(-1)).toMatchObject({ reason: "retired_key", keyId: KEY_ID });
    }
    // Lo que emitió sigue ahí, sin revocar: lo que cambia es que ya no se puede canjear.
    expect(state.invites.counts()).toMatchObject({ issued: 2, revoked: 0 });

    // Volver a poner la llave como activa en OPERATOR_KEYS no la reactiva: el arranque se niega.
    expect(() => state.operatorKeys.sync([operatorKey()])).toThrow(OperatorKeysError);
    expect(() => state.operatorKeys.sync([operatorKey()])).toThrow(/está retirada y no puede volver a activarse/);
    expect(state.operatorKeys.get(KEY_ID)?.status).toBe("retired");
    expect((await call("POST", ISSUE, issueBody(newHashes(1)))).statusCode).toBe(401);

    // Lo que sí se puede: dar de alta una llave nueva, con otra clave. Esa emite y revoca lo que dejó la anterior.
    const fresh = Keypair.random();
    state.operatorKeys.sync([operatorKey({ status: "retired" }), operatorKey({ id: "op-nueva", publicKey: fresh.publicKey() })]);
    const signedByFresh = { keyId: "op-nueva", keypair: fresh };
    expect((await call("POST", ISSUE, issueBody(newHashes(1)), signedByFresh)).statusCode).toBe(200);
    const revoked = await call("POST", REVOKE, { issuerKeyId: KEY_ID }, signedByFresh);
    expect(revoked.json()).toEqual({ ok: true, revoked: 2, inFlight: 0 });
    // La clave vieja con el id nuevo no pasa.
    expect((await call("POST", ISSUE, issueBody(newHashes(1)), { keyId: "op-nueva", keypair: VECTOR_KEYPAIR })).statusCode).toBe(401);
  });

  it("una llave de otro propósito no sirve para las invitaciones", async () => {
    const other = Keypair.random();
    const { call, state, rejections } = await fixture({
      OPERATOR_KEYS: JSON.stringify([operatorKey(), operatorKey({ id: "op-respaldos", publicKey: other.publicKey(), purpose: "backups" })]),
    });
    const res = await call("POST", ISSUE, issueBody(newHashes(1)), { keyId: "op-respaldos", keypair: other });
    expect(res.statusCode).toBe(401);
    expect(rejections().at(-1)).toMatchObject({ reason: "wrong_purpose", keyId: "op-respaldos" });
    expect(state.invites.counts().issued).toBe(0);
  });

  it("[TM-INV-08] una petición rechazada que nombra una llave que consta queda en la auditoría, con un tope por llave y hora", async () => {
    const { call, state, rejections } = await fixture();
    const stranger = Keypair.random();
    const before = state.audit.head().count;

    // Una llave que no consta no deja evento: desde fuera no se puede inflar la auditoría.
    await call("POST", ISSUE, issueBody(newHashes(1)), { keyId: "op-de-otro", keypair: stranger });
    expect(state.audit.head().count).toBe(before);

    const first = await call("POST", `${REVOKE}?x=1`, { all: true }, { keypair: stranger });
    expect(first.statusCode).toBe(401);
    const [event] = state.audit.tail(1);
    expect(event).toMatchObject({
      kind: "operator.rejected",
      actor: "client",
      subject: `key:${KEY_ID}`,
      detail: { reason: "bad_signature", method: "POST", route: REVOKE },
    });
    expect(event?.requestId).toMatch(/\S/);

    // Alguien que conoce el id de la llave insiste: todo se rechaza y se loguea, pero la auditoría deja de crecer.
    const extra = 5;
    for (let i = 1; i < OPERATOR_REJECTIONS_AUDITED_PER_KEY_PER_HOUR + extra; i += 1) {
      expect((await call("GET", ISSUE, undefined, { keypair: stranger })).statusCode).toBe(401);
    }
    expect(OPERATOR_REJECTIONS_AUDITED_PER_KEY_PER_HOUR).toBe(20);
    expect(state.audit.head().count).toBe(before + OPERATOR_REJECTIONS_AUDITED_PER_KEY_PER_HOUR);
    expect(rejections()).toHaveLength(1 + OPERATOR_REJECTIONS_AUDITED_PER_KEY_PER_HOUR + extra);
    expect(state.audit.verify()).toMatchObject({ ok: true });
    // La llave de verdad sigue funcionando mientras tanto.
    expect((await call("POST", ISSUE, issueBody(newHashes(1)))).statusCode).toBe(200);
  });

  it("el límite de peticiones por IP y minuto también cubre estas rutas", async () => {
    const { call } = await fixture({ RATE_PER_IP_PER_MINUTE: "3" });
    const stranger = Keypair.random();
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await call("GET", ISSUE, undefined, { keypair: stranger })).statusCode);
    expect(statuses).toEqual([401, 401, 401, 429, 429]);
  });
});

describe("POST /v1/operator/invites", () => {
  it("[TM-INV-12] la emisión recibe hashes y devuelve el lote y cuántos: ni recibe ni devuelve códigos", async () => {
    const { call, state, db } = await fixture();
    const codes = [generateInviteCode(), generateInviteCode(), generateInviteCode()];
    const hashes = codes.map((code) => hashInviteCode(code).toString("hex"));
    const expiresAt = nowSeconds() + 7 * DAY_S;

    const res = await call("POST", ISSUE, { territoryId: BARRIO, expiresAt, codeHashes: hashes });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { batchId: string };
    expect(body).toEqual({ ok: true, batchId: expect.stringMatching(/^[0-9a-f]{16}$/) as string, count: 3 });

    // Lo que quedó guardado son esos hashes, con el vencimiento en milisegundos.
    const stored = db.prepare<{ code_hash: Uint8Array; expires_at: number; issuer_key_id: string }>("SELECT code_hash, expires_at, issuer_key_id FROM invites ORDER BY id").all();
    expect(stored.map((row) => Buffer.from(row.code_hash).toString("hex"))).toEqual(hashes);
    expect(stored.map((row) => [row.expires_at, row.issuer_key_id])).toEqual(hashes.map(() => [expiresAt * 1000, KEY_ID]));
    // La emisión queda auditada a nombre de la llave que firmó, con el id de la petición.
    expect(state.audit.tail(1)[0]).toMatchObject({
      kind: "invites.issued",
      actor: `operator:${KEY_ID}`,
      subject: `batch:${body.batchId}`,
      detail: { count: 3, territoryId: BARRIO, expiresAt: expiresAt * 1000 },
    });
    expect(state.audit.tail(1)[0]?.requestId).toMatch(/\S/);

    // Ninguna respuesta del operador trae un código ni un hash.
    const listed = await call("GET", ISSUE);
    const revoked = await call("POST", REVOKE, { ids: [1] });
    const repeated = await call("POST", ISSUE, { territoryId: BARRIO, expiresAt, codeHashes: [hashes[0], ...newHashes(1)] });
    expect(repeated.statusCode).toBe(409);
    for (const response of [res, listed, revoked, repeated]) {
      for (const secret of [...codes, ...hashes]) expect(response.body).not.toContain(secret);
      expect(response.body).not.toMatch(/codeHash|code_hash|"codes"/);
    }
    // Fuera del sobre de error (`error.code`), ningún campo se llama `code`.
    for (const response of [res, listed, revoked]) expect(response.body).not.toContain('"code"');
  });

  it("[TM-INV-12] el cuerpo es estricto: no hay campo donde quepa un código en claro", async () => {
    const { call, state } = await fixture();
    const code = generateInviteCode();
    const hash = hashInviteCode(code).toString("hex");
    const before = state.audit.head().count;

    const bad: Array<[string, unknown]> = [
      ["un campo `codes` de más", { ...issueBody([hash]), codes: [code] }],
      ["un campo `code` de más", { ...issueBody([hash]), code }],
      ["códigos donde van los hashes", issueBody([code])],
      ["un código con guiones donde va un hash", issueBody(["0123A-BCDEF-GHJKM-NPQRS"])],
      ["un hash corto", issueBody([hash.slice(0, 62)])],
      ["un hash que no es hex", issueBody([`${hash.slice(0, 62)}zz`])],
      ["ningún hash", issueBody([])],
      ["más de 500", issueBody(newHashes(501))],
      ["un hash repetido", issueBody([hash, hash])],
      ["el mismo hash en mayúsculas y minúsculas", issueBody([hash, hash.toUpperCase()])],
      ["sin territorio", { expiresAt: nowSeconds() + DAY_S, codeHashes: [hash] }],
      ["un territorio que no es de 32 bytes", issueBody([hash], { territoryId: "11".repeat(31) })],
      ["sin vencimiento", { territoryId: BARRIO, codeHashes: [hash] }],
      ["el vencimiento en milisegundos", issueBody([hash], { expiresAt: Date.now() + DAY_S * 1000 })],
      ["el vencimiento como texto", issueBody([hash], { expiresAt: String(nowSeconds() + DAY_S) })],
      ["vence en un minuto", issueBody([hash], { expiresAt: nowSeconds() + 60 })],
      ["vence en 91 días", issueBody([hash], { expiresAt: nowSeconds() + 91 * DAY_S })],
      ["ya vencido", issueBody([hash], { expiresAt: nowSeconds() - 1 })],
      ["un arreglo", [issueBody([hash])]],
    ];
    for (const [what, body] of bad) {
      const res = await call("POST", ISSUE, body);
      expect(res.statusCode, what).toBe(400);
      expect((res.json() as { error: { code: string } }).error.code, what).toBe("VALIDATION_ERROR");
      // El error no repite lo que llegó.
      expect(res.body, what).not.toContain(code);
    }
    expect(state.invites.counts().issued).toBe(0);
    expect(state.audit.head().count).toBe(before);

    // Con la firma en regla, un cuerpo que no es JSON es un 400; no un 401 ni un 500.
    for (const raw of ["{", "no es json", "null", ""]) {
      const res = await call("POST", ISSUE, raw === "" ? undefined : raw);
      expect(res.statusCode, JSON.stringify(raw)).toBe(400);
      expect((res.json() as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");
    }
    // Y el Content-Type da igual: la firma cubre los bytes, y los bytes se leen como JSON después de verificarla.
    for (const contentType of ["text/plain", "application/octet-stream", "application/x-www-form-urlencoded"]) {
      const res = await call("POST", ISSUE, issueBody(newHashes(1)), { headers: { "content-type": contentType } });
      expect(res.statusCode, contentType).toBe(200);
    }
    expect(state.invites.counts().issued).toBe(3);
  });

  it("repetir el mismo lote (la respuesta se perdió) devuelve lo mismo sin emitir dos veces; solaparlo con otro → 409 sin emitir nada", async () => {
    const { call, state } = await fixture();
    const body = JSON.stringify(issueBody(newHashes(4)));

    const first = await call("POST", ISSUE, body);
    const again = await call("POST", ISSUE, body);
    expect(first.statusCode).toBe(200);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(state.invites.counts().issued).toBe(4);
    expect(state.audit.tail(10).filter((event) => event.kind === "invites.issued")).toHaveLength(1);

    const overlap = await call("POST", ISSUE, issueBody([...(JSON.parse(body) as { codeHashes: string[] }).codeHashes.slice(0, 1), ...newHashes(2)]));
    expect(overlap.statusCode).toBe(409);
    expect(overlap.json()).toEqual({
      ok: false,
      error: {
        code: "INVITE_ALREADY_ISSUED",
        message: "Alguno de esos códigos ya estaba emitido. No se emitió ninguno: genera códigos nuevos.",
        retryable: false,
        details: { alreadyIssued: 1 },
      },
    });
    expect(state.invites.counts().issued).toBe(4);
  });

  it("un lote de 500 hashes cabe (64 KB de cuerpo, más que el límite de las rutas públicas); más de 64 KB → 413", async () => {
    const { app, call, state } = await fixture();
    const full = JSON.stringify(issueBody(newHashes(500)));
    expect(full.length).toBeGreaterThan(8192);
    expect(full.length).toBeLessThan(OPERATOR_BODY_LIMIT_BYTES);
    const res = await call("POST", ISSUE, full);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ count: 500 });
    expect(state.invites.counts().issued).toBe(500);

    const huge = JSON.stringify(issueBody(newHashes(1), { relleno: "x".repeat(OPERATOR_BODY_LIMIT_BYTES) }));
    const tooBig = await call("POST", ISSUE, huge);
    expect(tooBig.statusCode).toBe(413);
    expect(tooBig.json()).toMatchObject({ ok: false, error: { code: "PAYLOAD_TOO_LARGE" } });
    expect((tooBig.json() as { error: { message: string } }).error.message).toContain(String(OPERATOR_BODY_LIMIT_BYTES));

    // Las rutas públicas conservan su límite de 8 KB.
    const publicRoute = await post(app, "/v1/faucet", { address: freshAddr(), relleno: "x".repeat(9_000) });
    expect(publicRoute.statusCode).toBe(413);
    expect((publicRoute.json() as { error: { message: string } }).error.message).toContain("8192");
  });

  it("un código emitido por la API se canjea con su texto: el hash que sube el operador es el que calcula el canje", async () => {
    const { app, issue, service, state } = await fixture();
    const { codes } = await issue(1, { territoryId: "22".repeat(32) });
    const address = freshAddr();

    const res = await post(app, "/v1/invites/redeem", { code: codes[0], address });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, txHash: TX.txHash, ledger: TX.ledger, territoryId: "22".repeat(32) });
    expect(service.mintResident).toHaveBeenCalledWith({ address, barrioId: "22".repeat(32) }, expect.anything());
    expect(state.invites.counts()).toMatchObject({ issued: 0, redeemed: 1 });
  });
});

describe("GET /v1/operator/invites", () => {
  it("lista metadatos por id, con las fechas en segundos, los contadores del filtro y la paginación", async () => {
    const { app, call, issue, state } = await fixture();
    const first = await issue(3);
    const second = await issue(2, { territoryId: "22".repeat(32), expiresAt: nowSeconds() + 2 * DAY_S });
    const address = freshAddr();
    expect((await post(app, "/v1/invites/redeem", { code: first.codes[0], address })).statusCode).toBe(200);
    expect((await call("POST", REVOKE, { ids: [2] })).statusCode).toBe(200);

    const all = await call("GET", ISSUE);
    expect(all.statusCode).toBe(200);
    const body = all.json() as { invites: Array<Record<string, unknown>>; counts: unknown; nextAfter: unknown };
    expect(body.invites.map((invite) => invite["id"])).toEqual([1, 2, 3, 4, 5]);
    expect(body.counts).toEqual({ issued: 3, reserved: 0, redeemed: 1, revoked: 1, expired: 0 });
    expect(body.nextAfter).toBeNull();
    expect(body.invites[0]).toEqual({
      id: 1,
      batchId: first.batchId,
      territoryId: BARRIO,
      issuerKeyId: KEY_ID,
      issuerActive: true,
      status: "redeemed",
      expired: false,
      issuedAt: expect.any(Number) as number,
      expiresAt: expect.any(Number) as number,
      residentAddress: address,
      redeemedAt: expect.any(Number) as number,
      txHash: TX.txHash,
      ledger: TX.ledger,
      revokedAt: null,
      revokedBy: null,
    });
    expect(body.invites[1]).toMatchObject({ id: 2, status: "revoked", revokedBy: KEY_ID, residentAddress: null, txHash: null });
    // Segundos Unix, como el resto de esta API: ni milisegundos ni texto.
    for (const field of ["issuedAt", "expiresAt", "redeemedAt"]) {
      const value = Number(body.invites[0]?.[field]);
      expect(Number.isInteger(value)).toBe(true);
      expect(Math.abs(value - nowSeconds())).toBeLessThanOrEqual(DAY_S + 5);
    }
    expect(Number(body.invites[1]?.["revokedAt"])).toBeLessThanOrEqual(nowSeconds());

    // Filtros.
    const byBatch = (await call("GET", `${ISSUE}?batchId=${second.batchId}`)).json() as typeof body;
    expect(byBatch.invites.map((invite) => invite["id"])).toEqual([4, 5]);
    expect(byBatch.counts).toEqual({ issued: 2, reserved: 0, redeemed: 0, revoked: 0, expired: 0 });
    const byStatus = (await call("GET", `${ISSUE}?status=issued&issuerKeyId=${KEY_ID}`)).json() as typeof body;
    expect(byStatus.invites.map((invite) => invite["id"])).toEqual([3, 4, 5]);
    // Los contadores son del lote y de la llave, no del estado pedido ni de la página.
    expect(byStatus.counts).toEqual(body.counts);

    // Paginación: `nextAfter` dice desde dónde seguir, y `null` que no hay más.
    const page1 = (await call("GET", `${ISSUE}?limit=2`)).json() as typeof body;
    expect(page1.invites.map((invite) => invite["id"])).toEqual([1, 2]);
    expect(page1.nextAfter).toBe(2);
    const page2 = (await call("GET", `${ISSUE}?limit=2&after=2`)).json() as typeof body;
    expect(page2.invites.map((invite) => invite["id"])).toEqual([3, 4]);
    const page3 = (await call("GET", `${ISSUE}?limit=2&after=4`)).json() as typeof body;
    expect(page3.invites.map((invite) => invite["id"])).toEqual([5]);
    expect(page3.nextAfter).toBeNull();

    // Una llave retirada se nota en lo que emitió.
    const other = Keypair.random();
    state.operatorKeys.sync([operatorKey({ status: "retired" }), operatorKey({ id: "op-nueva", publicKey: other.publicKey() })]);
    const afterRetire = (await call("GET", `${ISSUE}?status=issued`, undefined, { keyId: "op-nueva", keypair: other })).json() as typeof body;
    expect(afterRetire.invites.map((invite) => invite["issuerActive"])).toEqual([false, false, false]);
  });

  it("una invitación libre ya vencida sale marcada como `expired`, y cuenta en `counts.expired`", async () => {
    const start = Date.now();
    let clock = start;
    const db = freshDatabase();
    const state = sqliteState(db, { now: () => clock });
    const config = testConfig(OPERATOR_ENV);
    state.operatorKeys.sync(config.operatorKeys);
    const app = await makeApp({ config, state, now: () => clock });
    const audience = operatorAudience(config.network, config.adminPublicKey);
    const hashes = newHashes(2);
    const body = { territoryId: BARRIO, expiresAt: Math.floor(start / 1000) + 600, codeHashes: hashes };
    expect((await operatorRequest(app, "POST", ISSUE, body, { audience, now: clock })).statusCode).toBe(200);

    clock = start + 601_000;
    const res = await operatorRequest(app, "GET", ISSUE, undefined, { audience, now: clock });
    const listed = res.json() as { invites: Array<Record<string, unknown>>; counts: Record<string, number> };
    expect(listed.invites.map((invite) => [invite["status"], invite["expired"]])).toEqual([
      ["issued", true],
      ["issued", true],
    ]);
    expect(listed.counts).toEqual({ issued: 2, reserved: 0, redeemed: 0, revoked: 0, expired: 2 });
  });

  it("una consulta con parámetros que no existen o con valores imposibles → 400", async () => {
    const { call, issue } = await fixture();
    await issue(1);
    for (const query of ["status=canjeada", "limit=0", "limit=501", "limit=abc", "after=-1", "batchId=xyz", "issuerKeyId=../x", "code=ABC", "otro=1"]) {
      const res = await call("GET", `${ISSUE}?${query}`);
      expect(res.statusCode, query).toBe(400);
      expect((res.json() as { error: { code: string } }).error.code, query).toBe("VALIDATION_ERROR");
    }
    expect((await call("GET", `${ISSUE}?limit=500&after=0&status=issued`)).statusCode).toBe(200);
  });
});

describe("POST /v1/operator/invites/revoke", () => {
  it("[TM-INV-02] revoca por ids, por lote, por llave emisora o todo lo pendiente, y dice cuántas", async () => {
    const { app, call, issue, state } = await fixture();
    const first = await issue(3);
    const second = await issue(2);
    await issue(2);
    expect((await post(app, "/v1/invites/redeem", { code: first.codes[0], address: freshAddr() })).statusCode).toBe(200);

    // Por ids: lo que no cambió vuelve en `unchanged` (ya canjeada, o no existe).
    const byIds = await call("POST", REVOKE, { ids: [1, 2, 999] });
    expect(byIds.statusCode).toBe(200);
    expect(byIds.json()).toEqual({ ok: true, revoked: 1, inFlight: 0, unchanged: [1, 999] });
    expect((await post(app, "/v1/invites/redeem", { code: first.codes[1], address: freshAddr() })).statusCode).toBe(410);

    expect((await call("POST", REVOKE, { batchId: second.batchId })).json()).toEqual({ ok: true, revoked: 2, inFlight: 0 });
    expect((await call("POST", REVOKE, { batchId: "0".repeat(16) })).json()).toEqual({ ok: true, revoked: 0, inFlight: 0 });
    expect((await call("POST", REVOKE, { issuerKeyId: "op-que-no-existe" })).json()).toEqual({ ok: true, revoked: 0, inFlight: 0 });
    expect((await call("POST", REVOKE, { all: true })).json()).toEqual({ ok: true, revoked: 3, inFlight: 0 });
    expect(state.invites.counts()).toEqual({ issued: 0, reserved: 0, redeemed: 1, revoked: 6, expired: 0 });

    // Cada revocación quedó auditada a nombre de la llave que la firmó.
    const events = state.audit.tail(100).filter((event) => event.kind === "invites.revoked");
    expect(events.map((event) => [event.actor, event.subject, event.detail["by"], event.detail["revoked"]])).toEqual([
      [`operator:${KEY_ID}`, null, "ids", 1],
      [`operator:${KEY_ID}`, `batch:${second.batchId}`, "batch", 2],
      [`operator:${KEY_ID}`, `batch:${"0".repeat(16)}`, "batch", 0],
      [`operator:${KEY_ID}`, null, "issuer", 0],
      [`operator:${KEY_ID}`, null, "all", 3],
    ]);
    for (const event of events) expect(event.requestId).toMatch(/\S/);
  });

  it("hay que decir exactamente qué se revoca: un selector, y solo uno", async () => {
    const { call, issue, state } = await fixture();
    await issue(2);
    const bad: unknown[] = [
      {},
      { all: false },
      { all: "true" },
      { ids: [] },
      { ids: [0] },
      { ids: [1.5] },
      { ids: ["1"] },
      { ids: Array.from({ length: 501 }, (_, i) => i + 1) },
      { ids: [1], all: true },
      { batchId: "abc" },
      { batchId: "0".repeat(16), issuerKeyId: KEY_ID },
      { issuerKeyId: "" },
      { code: "ABCDE" },
      [1, 2],
    ];
    for (const body of bad) {
      const res = await call("POST", REVOKE, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect((res.json() as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");
    }
    expect((await call("POST", REVOKE, {})).json()).toMatchObject({
      error: { message: expect.stringContaining("indica exactamente uno de: ids, batchId, issuerKeyId o all (true)") as string },
    });
    expect(state.invites.counts()).toMatchObject({ issued: 2, revoked: 0 });
  });
});
