/**
 * Autenticación de las peticiones del operador (src/operator/auth.ts): el
 * vector del anexo B del plan y lo que se rechaza.
 */
import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  OPERATOR_HEADERS,
  OPERATOR_NONCE_RETENTION_MS,
  OPERATOR_TIMESTAMP_WINDOW_SECONDS,
  type OperatorRequest,
  operatorAudience,
  operatorMessage,
  signOperatorRequest,
} from "../../src/operator/auth.js";
import { KEY_ID, VECTOR, VECTOR_KEYPAIR, operatorFixture, operatorKey } from "../helpers/operator.js";

const body = Buffer.from(VECTOR.body, "utf8");

/** La petición del vector, con sus cabeceras. */
function vectorRequest(over: Partial<OperatorRequest> = {}, headers: Record<string, string | string[] | undefined> = {}): OperatorRequest {
  return {
    method: VECTOR.method,
    path: VECTOR.path,
    body,
    headers: {
      [OPERATOR_HEADERS.keyId]: KEY_ID,
      [OPERATOR_HEADERS.timestamp]: String(VECTOR.timestamp),
      [OPERATOR_HEADERS.nonce]: VECTOR.nonce,
      [OPERATOR_HEADERS.signature]: VECTOR.signature,
      ...headers,
    },
    ...over,
  };
}

/** Una petición recién firmada con la llave de prueba, para el reloj de la fixture. */
function signed(
  now: number,
  over: { method?: string; path?: string; body?: Uint8Array; audience?: string; keyId?: string; nonce?: string; keypair?: Keypair } = {},
): OperatorRequest {
  const method = over.method ?? "POST";
  const path = over.path ?? VECTOR.path;
  const payload = over.body ?? body;
  const headers = signOperatorRequest(over.keypair ?? VECTOR_KEYPAIR, {
    keyId: over.keyId ?? KEY_ID,
    audience: over.audience ?? VECTOR.audience,
    method,
    path,
    body: payload,
    now,
    nonce: over.nonce,
  });
  return { method, path, body: payload, headers };
}

describe("vector del anexo B", () => {
  it("la clave de prueba es la del anexo", () => {
    expect(VECTOR_KEYPAIR.publicKey()).toBe(VECTOR.publicKey);
  });

  it("el mensaje son siete líneas, y la última es el SHA-256 del cuerpo exacto", () => {
    expect(createHash("sha256").update(body).digest("hex")).toBe(VECTOR.bodySha256);
    const message = operatorMessage({
      audience: VECTOR.audience,
      method: VECTOR.method,
      path: VECTOR.path,
      timestamp: VECTOR.timestamp,
      nonce: VECTOR.nonce,
      body,
    });
    expect(message).toBe(VECTOR.message);
    expect(message.split("\n")).toHaveLength(7);
    expect(message.endsWith("\n")).toBe(false);
    // El método se firma en mayúsculas, se escriba como se escriba.
    expect(operatorMessage({ audience: VECTOR.audience, method: "post", path: VECTOR.path, timestamp: VECTOR.timestamp, nonce: VECTOR.nonce, body })).toBe(
      VECTOR.message,
    );
  });

  it("la firma es SEP-53 y es exactamente la del anexo (ed25519 es determinista)", () => {
    const signature = Buffer.from(VECTOR_KEYPAIR.signMessage(VECTOR.message)).toString("base64");
    expect(signature).toBe(VECTOR.signature);
    const raw = Buffer.from(VECTOR.signature, "base64");
    expect(Keypair.fromPublicKey(VECTOR.publicKey).verifyMessage(VECTOR.message, raw)).toBe(true);
    // Deja de verificar si cambia el método…
    expect(Keypair.fromPublicKey(VECTOR.publicKey).verifyMessage(VECTOR.message.replace("\nPOST\n", "\nGET\n"), raw)).toBe(false);
    // …y no es una firma ed25519 del mismo texto sin el prefijo de SEP-53: no sirve para otra cosa.
    expect(Keypair.fromPublicKey(VECTOR.publicKey).verify(Buffer.from(VECTOR.message, "utf8"), raw)).toBe(false);
  });

  it("signOperatorRequest produce las cuatro cabeceras del vector", () => {
    const headers = signOperatorRequest(VECTOR_KEYPAIR, {
      keyId: KEY_ID,
      audience: VECTOR.audience,
      method: VECTOR.method,
      path: VECTOR.path,
      body,
      now: VECTOR.timestamp * 1000 + 999,
      nonce: VECTOR.nonce,
    });
    expect(headers).toEqual({
      "x-raiz-key-id": KEY_ID,
      "x-raiz-timestamp": String(VECTOR.timestamp),
      "x-raiz-nonce": VECTOR.nonce,
      "x-raiz-signature": VECTOR.signature,
    });
    // Sin nonce dado, uno nuevo cada vez: 16 bytes en base64url.
    const a = signOperatorRequest(VECTOR_KEYPAIR, { keyId: KEY_ID, audience: VECTOR.audience, method: "GET", path: "/x", body: new Uint8Array() });
    const b = signOperatorRequest(VECTOR_KEYPAIR, { keyId: KEY_ID, audience: VECTOR.audience, method: "GET", path: "/x", body: new Uint8Array() });
    expect(a["x-raiz-nonce"]).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(a["x-raiz-nonce"]).not.toBe(b["x-raiz-nonce"]);
  });

  it("la audiencia es la red y la cuenta firmante", () => {
    expect(operatorAudience("testnet", "GBLS7PL5Y65DHQIPMJO6HVQLX4FXEEHQDWHGSBUTGT4V6ZV2IOACYC2P")).toBe(VECTOR.audience);
  });

  it("el relayer acepta la petición del vector", () => {
    const { auth } = operatorFixture();
    expect(auth.verify(vectorRequest(), "invites")).toEqual({ ok: true, keyId: KEY_ID });
  });
});

describe("lo que se rechaza", () => {
  it("[TM-OP-01] sin cabeceras, o sin alguna de las cuatro", () => {
    const { auth, db } = operatorFixture();
    expect(auth.verify({ method: "POST", path: VECTOR.path, body, headers: {} }, "invites")).toEqual({ ok: false, reason: "missing_headers", keyId: null });
    for (const name of Object.values(OPERATOR_HEADERS)) {
      expect(auth.verify(vectorRequest({}, { [name]: undefined }), "invites"), name).toEqual({ ok: false, reason: "missing_headers", keyId: null });
    }
    // Una cabecera repetida no se interpreta: no se elige una de las dos.
    expect(auth.verify(vectorRequest({}, { [OPERATOR_HEADERS.nonce]: [VECTOR.nonce, VECTOR.nonce] }), "invites")).toEqual({
      ok: false,
      reason: "malformed",
      keyId: null,
    });
    expect(db.prepare("SELECT count(*) AS n FROM operator_nonces").get()).toEqual({ n: 0 });
  });

  it("[TM-OP-01] llave desconocida, o un id que no tiene forma de id", () => {
    const { auth } = operatorFixture();
    expect(auth.verify(vectorRequest({}, { [OPERATOR_HEADERS.keyId]: "otra-llave" }), "invites")).toEqual({ ok: false, reason: "unknown_key", keyId: null });
    expect(auth.verify(vectorRequest({}, { [OPERATOR_HEADERS.keyId]: "con espacios" }), "invites")).toEqual({ ok: false, reason: "malformed", keyId: null });
    expect(auth.verify(vectorRequest({}, { [OPERATOR_HEADERS.keyId]: "x".repeat(65) }), "invites")).toEqual({ ok: false, reason: "malformed", keyId: null });
  });

  it("[TM-OP-01] firma inválida: de otra clave, alterada o con otra forma", () => {
    const { auth, clock, db } = operatorFixture();
    const other = Keypair.random();
    expect(auth.verify(signed(clock.now(), { keypair: other }), "invites")).toEqual({ ok: false, reason: "bad_signature", keyId: KEY_ID });

    const flipped = Buffer.from(VECTOR.signature, "base64");
    flipped[10] = flipped[10]! ^ 0x01;
    expect(auth.verify(vectorRequest({}, { [OPERATOR_HEADERS.signature]: flipped.toString("base64") }), "invites")).toEqual({
      ok: false,
      reason: "bad_signature",
      keyId: KEY_ID,
    });

    for (const bad of ["", "no-es-base64", VECTOR.signature.slice(0, -4), Buffer.alloc(63).toString("base64"), Buffer.alloc(65).toString("base64")]) {
      expect(auth.verify(vectorRequest({}, { [OPERATOR_HEADERS.signature]: bad }), "invites"), bad).toEqual({ ok: false, reason: "malformed", keyId: KEY_ID });
    }
    // Nada de eso dejó un nonce guardado: la tabla solo crece con peticiones autenticadas.
    expect(db.prepare("SELECT count(*) AS n FROM operator_nonces").get()).toEqual({ n: 0 });
    // Y la petición buena, con ese mismo nonce, sigue valiendo.
    expect(auth.verify(vectorRequest(), "invites")).toEqual({ ok: true, keyId: KEY_ID });
  });

  it("[TM-OP-02] un nonce repetido se rechaza: la misma petición no vale dos veces", () => {
    const { auth, db } = operatorFixture();
    expect(auth.verify(vectorRequest(), "invites")).toEqual({ ok: true, keyId: KEY_ID });
    expect(auth.verify(vectorRequest(), "invites")).toEqual({ ok: false, reason: "replayed_nonce", keyId: KEY_ID });
    expect(db.prepare("SELECT key_id, nonce, seen_at FROM operator_nonces").all()).toEqual([
      { key_id: KEY_ID, nonce: VECTOR.nonce, seen_at: VECTOR.timestamp * 1000 },
    ]);
  });

  it("[TM-OP-02] un nonce mal formado no se acepta", () => {
    const { auth } = operatorFixture();
    for (const bad of ["", "corto", `${VECTOR.nonce}A`, "AAECAwQFBgcICQoLDA0OD+", "AAECAwQFBgcICQoLDA0O=="]) {
      expect(auth.verify(vectorRequest({}, { [OPERATOR_HEADERS.nonce]: bad }), "invites"), bad).toEqual({ ok: false, reason: "malformed", keyId: KEY_ID });
    }
  });

  it("[TM-OP-02] un timestamp fuera de la ventana de 120 s se rechaza, hacia atrás y hacia delante", () => {
    const { auth, clock } = operatorFixture();
    const t0 = clock.now();
    const window = OPERATOR_TIMESTAMP_WINDOW_SECONDS * 1000;

    // Firmada hace 121 s, o con un reloj 121 s adelantado: no.
    expect(auth.verify(signed(t0 - window - 1_000), "invites")).toEqual({ ok: false, reason: "stale_timestamp", keyId: KEY_ID });
    expect(auth.verify(signed(t0 + window + 1_000), "invites")).toEqual({ ok: false, reason: "stale_timestamp", keyId: KEY_ID });
    // En el borde, sí.
    expect(auth.verify(signed(t0 - window), "invites")).toEqual({ ok: true, keyId: KEY_ID });
    expect(auth.verify(signed(t0 + window), "invites")).toEqual({ ok: true, keyId: KEY_ID });

    // La petición del vector deja de valer cuando pasa su ventana, aunque nadie la haya usado.
    clock.advance(window + 1_000);
    expect(auth.verify(vectorRequest(), "invites")).toEqual({ ok: false, reason: "stale_timestamp", keyId: KEY_ID });

    for (const bad of ["", "ayer", "1796688000.5", "-1796688000", "1".repeat(13)]) {
      expect(auth.verify(vectorRequest({}, { [OPERATOR_HEADERS.timestamp]: bad }), "invites"), bad).toEqual({ ok: false, reason: "malformed", keyId: KEY_ID });
    }
  });

  it("[TM-OP-03] una firma válida para otra audiencia, otra ruta, otro método u otro cuerpo se rechaza", () => {
    const { auth, clock } = operatorFixture();
    const now = clock.now();
    const rejected = { ok: false, reason: "bad_signature", keyId: KEY_ID };

    // Firmada para otro despliegue: otra red u otra cuenta firmante.
    expect(auth.verify(signed(now, { audience: `testnet:${Keypair.random().publicKey()}` }), "invites")).toEqual(rejected);
    expect(auth.verify(signed(now, { audience: VECTOR.audience.replace("testnet:", "public:") }), "invites")).toEqual(rejected);

    // Firmada para una ruta y presentada en otra (o con otra query).
    const forIssue = signed(now);
    expect(auth.verify({ ...forIssue, path: "/v1/operator/invites/revoke" }, "invites")).toEqual(rejected);
    expect(auth.verify({ ...forIssue, path: `${VECTOR.path}?status=issued` }, "invites")).toEqual(rejected);
    const forList = signed(now, { method: "GET", path: `${VECTOR.path}?batchId=a`, body: new Uint8Array() });
    expect(auth.verify({ ...forList, path: `${VECTOR.path}?batchId=b` }, "invites")).toEqual(rejected);

    // Otro método.
    expect(auth.verify({ ...forIssue, method: "DELETE" }, "invites")).toEqual(rejected);

    // Otro cuerpo: un byte de más basta.
    expect(auth.verify({ ...forIssue, body: Buffer.concat([body, Buffer.from(" ")]) }, "invites")).toEqual(rejected);
    expect(auth.verify({ ...forIssue, body: new Uint8Array() }, "invites")).toEqual(rejected);
    // Un cuerpo que llegó y no se leyó (`null`): no lo cubre la firma del cuerpo vacío, ni ninguna otra.
    expect(auth.verify({ ...forList, body: null }, "invites")).toEqual(rejected);
    expect(auth.verify({ ...forIssue, body: null }, "invites")).toEqual(rejected);

    // Ninguna quemó su nonce: presentadas como se firmaron, valen.
    expect(auth.verify(forIssue, "invites")).toEqual({ ok: true, keyId: KEY_ID });
    expect(auth.verify(forList, "invites")).toEqual({ ok: true, keyId: KEY_ID });
  });

  it("[TM-OP-04] una llave retirada no autentica nada, aunque la firma sea buena", () => {
    const { auth, keys, clock } = operatorFixture();
    expect(auth.verify(signed(clock.now()), "invites")).toEqual({ ok: true, keyId: KEY_ID });
    keys.sync([operatorKey({ status: "retired" })]);
    expect(auth.verify(signed(clock.now()), "invites")).toEqual({ ok: false, reason: "retired_key", keyId: KEY_ID });
  });

  it("una llave con otro propósito no sirve para las invitaciones", () => {
    const { auth, clock } = operatorFixture([operatorKey({ purpose: "otra-cosa" })]);
    expect(auth.verify(signed(clock.now()), "invites")).toEqual({ ok: false, reason: "wrong_purpose", keyId: KEY_ID });
    expect(auth.verify(signed(clock.now()), "otra-cosa")).toEqual({ ok: true, keyId: KEY_ID });
  });

  it("el nonce es por llave: dos llaves pueden usar el mismo", () => {
    const second = Keypair.random();
    const { auth, clock } = operatorFixture([operatorKey(), operatorKey({ id: "op-b", publicKey: second.publicKey() })]);
    const now = clock.now();
    expect(auth.verify(signed(now, { nonce: VECTOR.nonce }), "invites")).toEqual({ ok: true, keyId: KEY_ID });
    expect(auth.verify(signed(now, { nonce: VECTOR.nonce, keyId: "op-b", keypair: second }), "invites")).toEqual({ ok: true, keyId: "op-b" });
    expect(auth.verify(signed(now, { nonce: VECTOR.nonce, keyId: "op-b", keypair: second }), "invites")).toEqual({
      ok: false,
      reason: "replayed_nonce",
      keyId: "op-b",
    });
  });
});

describe("limpieza de nonces", () => {
  it("un nonce se borra cuando su petición ya no puede repetirse, no antes", () => {
    const { auth, keys, clock, db } = operatorFixture();
    const count = (): number => (db.prepare("SELECT count(*) AS n FROM operator_nonces").get() as { n: number }).n;
    expect(auth.verify(vectorRequest(), "invites")).toMatchObject({ ok: true });
    clock.advance(60_000);
    expect(auth.verify(signed(clock.now()), "invites")).toMatchObject({ ok: true });
    expect(count()).toBe(2);

    expect(keys.purgeNonces(clock.now() - OPERATOR_NONCE_RETENTION_MS)).toBe(0);
    // El primero cumple el plazo; el segundo todavía no.
    clock.set(VECTOR.timestamp * 1000 + OPERATOR_NONCE_RETENTION_MS);
    expect(keys.purgeNonces(clock.now() - OPERATOR_NONCE_RETENTION_MS)).toBe(1);
    expect(count()).toBe(1);
    // El plazo cubre de sobra la ventana en la que la petición seguiría valiendo.
    expect(OPERATOR_NONCE_RETENTION_MS).toBeGreaterThan(2 * OPERATOR_TIMESTAMP_WINDOW_SECONDS * 1000);
    // Borrado su nonce, la petición vieja la para el timestamp.
    expect(auth.verify(vectorRequest(), "invites")).toEqual({ ok: false, reason: "stale_timestamp", keyId: KEY_ID });
  });
});
