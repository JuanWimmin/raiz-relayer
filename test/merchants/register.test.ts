/**
 * `POST /v1/register-merchant` con un despliegue de esquema 2 (R3): el registro
 * de un comercio en el Pool de v2, con coordenadas en milésimas de grado y el
 * hash del consentimiento que aceptó.
 *
 * Con el relayer y el servicio REALES (helpers/relayer.ts) sobre la red de
 * mentira, que conoce las reglas del Pool de v2 con los comercios
 * (helpers/chain.ts). Así se ve todo el camino: el cuerpo, la lista de
 * consentimientos (`CONSENT_HASHES`), las lecturas previas, el diario de
 * tareas, el sobre que sale, la auditoría y lo que queda escrito.
 *
 * Con el esquema 1 la ruta es la de la 0.4.0: la prueban test/routes.test.ts y
 * test/privacy.test.ts, sin cambios; aquí solo se comprueba que
 * `CONSENT_HASHES` no la cambia.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Networks, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../src/config.js";
import { createBackup } from "../../src/db/backup.js";
import { hashBody } from "../../src/idempotency.js";
import { ClientPseudonyms } from "../../src/pseudonym.js";
import { GLOBAL_KEY } from "../../src/rateLimit.js";
import { MERCHANT_REGISTRATION_OFF_MESSAGE } from "../../src/routes/registerMerchant.js";
import { TX, captureLogs, fakeService, freshAddr, fromIp, makeApp, merchantBody, post, testConfig, testEnv } from "../helpers/app.js";
import { type MerchantRecord, merchantCallOf, territoryCallOf } from "../helpers/chain.js";
import { deploymentV2, writeDeployments } from "../helpers/deployments.js";
import { type ErrorBody, type Relayer, bootRelayer, drive, fakeNetwork } from "../helpers/relayer.js";
import { tmpDir } from "../helpers/tmp.js";

const ROUTE = "/v1/register-merchant";
const CLIENT_IP = "203.0.113.10";
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** El territorio de los vectores de los contratos, por la convención de 4.6. */
const TERRITORY = sha256("raiz/territory/la-candelaria");
/** Hashes de manifiestos de consentimiento de prueba: el SHA-256 de sus bytes. */
const CONSENT = sha256("manifiesto de consentimiento de prueba, versión 1");
const OTHER_CONSENT = sha256("manifiesto de consentimiento de prueba, versión 2");
const NOT_LISTED = sha256("un manifiesto que este relayer no conoce");
const ZEROS = "0".repeat(64);
const NAME = "Panadería La Esquina";
/** 4,597° N y 74,072° O, en milésimas de grado. */
const LAT_E3 = 4_597;
const LNG_E3 = -74_072;
const CATEGORY = "panaderia";

/** La lista de consentimientos de estos tests, y cupos que no estorban (el de cupos los baja). */
const V2_ENV: Record<string, string> = {
  CONSENT_HASHES: `${CONSENT},${OTHER_CONSENT}`,
  RATE_REGISTER_DAILY: "1000",
  REGISTER_PER_IP_DAILY: "1000",
};

const body = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  address: freshAddr(),
  territoryId: TERRITORY,
  name: NAME,
  category: CATEGORY,
  latE3: LAT_E3,
  lngE3: LNG_E3,
  consent: CONSENT,
  ...over,
});
/** El cuerpo sin los campos `keys`. */
const without = (payload: Record<string, unknown>, ...keys: string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(payload).filter(([key]) => !keys.includes(key)));

const record = (over: Partial<MerchantRecord> = {}): MerchantRecord => ({
  territoryId: TERRITORY,
  name: NAME,
  category: CATEGORY,
  latE3: LAT_E3,
  lngE3: LNG_E3,
  consent: CONSENT,
  ...over,
});

/** Un relayer con un despliegue de esquema 2, el servicio real y la red de mentira (con el territorio ya dado de alta), sobre una base en disco. */
async function v2Relayer(over: Record<string, string | undefined> = {}) {
  const chain = fakeNetwork();
  chain.territories.set(TERRITORY, "La Candelaria");
  const deployment = deploymentV2();
  const env = Object.fromEntries(
    Object.entries({ ...V2_ENV, DEPLOYMENTS_FILE: writeDeployments(deployment.json), ...over }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const config = testConfig(env);
  const logs = captureLogs();
  const dir = tmpDir();
  const file = join(dir, "relayer.db");
  const relayer = await bootRelayer(file, chain, { config, logger: logs.logger });
  /** Cuánto se ha gastado del cupo diario global y del de la IP de los tests. */
  const quotas = (): [number, number] => {
    const pseudonym = new ClientPseudonyms(relayer.state.salts).of(CLIENT_IP);
    return [
      relayer.state.quotas.get("register:day", GLOBAL_KEY)?.count ?? 0,
      relayer.state.quotas.get("register:ip-day", pseudonym)?.count ?? 0,
    ];
  };
  return { chain, config, deployment, logs, dir, file, relayer, quotas };
}

/** El registro, desde la IP de los tests. No espera: devuelve la promesa. */
function register(relayer: Relayer, payload: unknown, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
  const raw = typeof payload === "string";
  return relayer.app.inject({
    method: "POST",
    url: ROUTE,
    headers: { ...fromIp(CLIENT_IP), ...(raw ? { "content-type": "application/json" } : {}), ...headers },
    payload: payload as Record<string, unknown>,
  });
}

/** Qué funciones del Pool se simularon, en orden. */
const simulatedFns = (simulated: readonly Parameters<typeof merchantCallOf>[0][]): Array<string | undefined> =>
  simulated.map((tx) => territoryCallOf(tx)?.fn ?? merchantCallOf(tx)?.fn);

describe("el cuerpo (esquema 2)", () => {
  it("es estricto: cada campo ausente, de más o mal formado da 400 sin leer la cadena, sin tarea y sin gastar cupo", async () => {
    const { chain, relayer, quotas } = await v2Relayer();
    const bad: Array<[string, unknown]> = [
      ["sin address", without(body(), "address")],
      ["sin territoryId", without(body(), "territoryId")],
      ["sin category", without(body(), "category")],
      ["sin latE3", without(body(), "latE3")],
      ["sin lngE3", without(body(), "lngE3")],
      ["sin consent", without(body(), "consent")],
      ["un campo de más (verified)", body({ verified: true })],
      ["un campo de v1 (barrioId)", body({ barrioId: TERRITORY })],
      ["address que no es G… ni C…", body({ address: "hola" })],
      ["address que es una clave secreta", body({ address: `S${"A".repeat(55)}` })],
      ["address que no es texto", body({ address: 7 })],
      ["territoryId de 63", body({ territoryId: TERRITORY.slice(1) })],
      ["territoryId de 65", body({ territoryId: `${TERRITORY}0` })],
      ["territoryId que no es hex", body({ territoryId: "zz".repeat(32) })],
      ["territoryId que no es texto", body({ territoryId: 7 })],
      ["category vacía", body({ category: "" })],
      ["category con guion", body({ category: "pan-dulce" })],
      ["category con tilde", body({ category: "panadería" })],
      ["category con espacio", body({ category: "pan dulce" })],
      ["category de 33", body({ category: "a".repeat(33) })],
      ["category que no es texto", body({ category: 3 })],
      ["latE3 como texto", body({ latE3: "4597" })],
      ["lngE3 a null", body({ lngE3: null })],
      ["consent de 63", body({ consent: CONSENT.slice(1) })],
      ["consent que no es hex", body({ consent: "zz".repeat(32) })],
      ["consent que no es texto", body({ consent: 1 })],
      ["consent a ceros", body({ consent: ZEROS })],
      ["name que no es texto", body({ name: 12 })],
      ["name a null", body({ name: null })],
      ["name con un sustituto suelto (no es UTF-8)", body({ name: "La \ud800Esquina" })],
      ["un arreglo", [body()]],
      ["texto", "hola"],
      ["JSON roto", '{"address":'],
    ];
    for (const [what, payload] of bad) {
      const res = await drive(register(relayer, payload));
      expect(res.statusCode, what).toBe(400);
      const { error } = res.json<ErrorBody>();
      expect(error.code, what).toBe("VALIDATION_ERROR");
      // Lo rechaza la validación del cuerpo, no el codificador del servicio.
      expect(error.message, what).toMatch(/^Body inválido: /);
    }
    expect(chain.simulations).toBe(0);
    expect(chain.seen()).toEqual([]);
    expect(relayer.jobs()).toEqual([]);
    expect(quotas()).toEqual([0, 0]);
    expect(relayer.state.audit.tail(50)).toEqual([]);
  });

  it("[TM-V2-01] un latE6 o un lngE6 en el cuerpo es 400 y el mensaje lo dice, aunque vengan también latE3 y lngE3; tampoco pasa una coordenada con decimales ni en millonésimas", async () => {
    const { chain, relayer } = await v2Relayer();
    const v1Fields: Array<[string, unknown, string[]]> = [
      ["latE6 además de latE3 y lngE3", body({ latE6: 4_597_123 }), ["latE6"]],
      ["lngE6 además de latE3 y lngE3", body({ lngE6: -74_072_456 }), ["lngE6"]],
      ["los dos además de latE3 y lngE3", body({ latE6: 4_597_123, lngE6: -74_072_456 }), ["latE6", "lngE6"]],
      ["los dos en lugar de latE3 y lngE3", { ...without(body(), "latE3", "lngE3"), latE6: 4_597_123, lngE6: -74_072_456 }, ["latE6", "lngE6"]],
      ["latE6 a null", body({ latE6: null }), ["latE6"]],
      ["latE6 en milésimas", body({ latE6: LAT_E3 }), ["latE6"]],
      ["el cuerpo entero de v1", merchantBody(), ["latE6", "lngE6"]],
    ];
    for (const [what, payload, fields] of v1Fields) {
      const res = await drive(register(relayer, payload));
      expect(res.statusCode, what).toBe(400);
      const { error } = res.json<ErrorBody>();
      expect(error.code, what).toBe("VALIDATION_ERROR");
      for (const field of fields) expect(error.message, what).toContain(field);
      expect(error.message, what).toContain("millonésimas");
    }
    // Más precisión que la milésima tampoco cabe en latE3 ni en lngE3: lo dice la validación del cuerpo, con el campo.
    const finer: Array<[string, unknown, string]> = [
      ["latE3 con decimales", body({ latE3: 4_597.123 }), "latE3"],
      ["lngE3 con decimales", body({ lngE3: -74_072.5 }), "lngE3"],
      ["latE3 con un decimal mínimo", body({ latE3: 4_597.000_1 }), "latE3"],
      ["latE3 en millonésimas", body({ latE3: 4_597_123 }), "latE3"],
      ["lngE3 en millonésimas", body({ lngE3: -74_072_456 }), "lngE3"],
      ["latE3 como texto con decimales", body({ latE3: "4597.123" }), "latE3"],
    ];
    for (const [what, payload, field] of finer) {
      const res = await drive(register(relayer, payload));
      expect(res.statusCode, what).toBe(400);
      const { error } = res.json<ErrorBody>();
      expect(error.code, what).toBe("VALIDATION_ERROR");
      expect(error.message, what).toMatch(new RegExp(`^Body inválido: ${field}: `));
    }
    // Nada de eso llegó a la cadena ni al diario.
    expect(chain.simulations).toBe(0);
    expect(chain.seen()).toEqual([]);
    expect(relayer.jobs()).toEqual([]);

    // Lo que pasa llega al contrato como lo mandó la app, en milésimas: dos i32 y nada más fino.
    const ok = await drive(register(relayer, body()));
    expect(ok.statusCode).toBe(200);
    const [sent] = chain.seen();
    const op = sent!.envelope.operations[0];
    if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw new Error("no es una llamada a un contrato");
    const [, , , , lat, lng] = op.func.invokeContract.args;
    expect([lat?.type, lng?.type]).toEqual(["scvI32", "scvI32"]);
    expect([lat?.toXDR("base64"), lng?.toXDR("base64")]).toEqual([
      xdr.ScVal.scvI32(LAT_E3).toXDR("base64"),
      xdr.ScVal.scvI32(LNG_E3).toXDR("base64"),
    ]);
  });

  it("los bordes de las coordenadas: ±90 000 y ±180 000 pasan tal cual; uno más allá es 400", async () => {
    const { chain, relayer } = await v2Relayer();
    const edges: Array<[number, number]> = [
      [90_000, 180_000],
      [-90_000, -180_000],
      [0, 0],
      [90_000, -180_000],
    ];
    for (const [latE3, lngE3] of edges) {
      const res = await drive(register(relayer, body({ latE3, lngE3 })));
      expect(res.statusCode, `${latE3}, ${lngE3}`).toBe(200);
    }
    expect(chain.merchantsRegistered.map((merchant) => [merchant.latE3, merchant.lngE3])).toEqual(edges);

    for (const [latE3, lngE3] of [
      [90_001, 0],
      [-90_001, 0],
      [0, 180_001],
      [0, -180_001],
    ] as const) {
      const res = await drive(register(relayer, body({ latE3, lngE3 })));
      expect(res.statusCode, `${latE3}, ${lngE3}`).toBe(400);
      const { error } = res.json<ErrorBody>();
      expect(error.code).toBe("VALIDATION_ERROR");
      expect(error.message).toMatch(new RegExp(`^Body inválido: ${latE3 === 0 ? "lngE3" : "latE3"}: `));
    }
    expect(chain.merchantsRegistered).toHaveLength(edges.length);
  });

  it("el nombre es opcional: sin él, o vacío, al contrato va la cadena vacía; de 2 a 40 caracteres, contados como el contrato (puntos de código) y tal cual llega", async () => {
    const { chain, relayer } = await v2Relayer();
    const accepted: Array<[string, unknown, string]> = [
      ["sin nombre", without(body(), "name"), ""],
      ["vacío", body({ name: "" }), ""],
      ["de 2", body({ name: "Lo" }), "Lo"],
      ["de 40", body({ name: "a".repeat(40) }), "a".repeat(40)],
      ["de 40 de dos bytes", body({ name: "ñ".repeat(40) }), "ñ".repeat(40)],
      ["de 40 de cuatro bytes (160 bytes, el máximo del contrato)", body({ name: "🌳".repeat(40) }), "🌳".repeat(40)],
      ["con espacios alrededor (el contrato no recorta, y el relayer tampoco)", body({ name: "  La Esquina  " }), "  La Esquina  "],
    ];
    for (const [what, payload, sent] of accepted) {
      const res = await drive(register(relayer, payload));
      expect(res.statusCode, what).toBe(200);
      expect(chain.merchantsRegistered.at(-1)?.name, what).toBe(sent);
    }

    for (const [what, payload] of [
      ["de 1", body({ name: "A" })],
      ["de 1 de cuatro bytes", body({ name: "🌳" })],
      ["de 41", body({ name: "a".repeat(41) })],
      ["de 41 de cuatro bytes", body({ name: "🌳".repeat(41) })],
      ["un espacio", body({ name: " " })],
    ] as const) {
      const res = await drive(register(relayer, payload));
      expect(res.statusCode, what).toBe(400);
      const { error } = res.json<ErrorBody>();
      expect(error.code, what).toBe("VALIDATION_ERROR");
      expect(error.message, what).toMatch(/^Body inválido: name: /);
    }
    expect(chain.merchantsRegistered).toHaveLength(accepted.length);
  });

  it("la categoría es un Symbol del contrato (de 1 a 32 caracteres [A-Za-z0-9_]), no solo las siete de v1", async () => {
    const { chain, relayer } = await v2Relayer();
    const categories = ["panaderia", "Cafe_2", "x", "a".repeat(32), "cafe"];
    for (const category of categories) {
      const res = await drive(register(relayer, body({ category })));
      expect(res.statusCode, category).toBe(200);
    }
    expect(chain.merchantsRegistered.map((merchant) => merchant.category)).toEqual(categories);
  });
});

describe("el consentimiento", () => {
  it("[TM-V2-03] uno fuera de la lista se rechaza: 422 CONSENT_NOT_ALLOWED, sin leer la cadena, sin tarea, sin auditoría y sin gastar cupo", async () => {
    const { chain, relayer, quotas } = await v2Relayer();
    const res = await drive(register(relayer, body({ consent: NOT_LISTED })));
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().error).toMatchObject({ code: "CONSENT_NOT_ALLOWED", retryable: false, details: { consent: NOT_LISTED } });
    // Uno a ceros no es un consentimiento: ni siquiera es un cuerpo válido.
    const zeros = await drive(register(relayer, body({ consent: ZEROS })));
    expect(zeros.statusCode).toBe(400);
    expect(zeros.json<ErrorBody>().error.code).toBe("VALIDATION_ERROR");

    expect(chain.simulations).toBe(0);
    expect(chain.seen()).toEqual([]);
    expect(relayer.jobs()).toEqual([]);
    expect(relayer.state.audit.tail(50)).toEqual([]);
    expect(quotas()).toEqual([0, 0]);

    // Los de la lista, sí, también en mayúsculas: al contrato van los mismos 32 bytes.
    for (const consent of [CONSENT, OTHER_CONSENT, CONSENT.toUpperCase()]) {
      expect((await drive(register(relayer, body({ consent })))).statusCode, consent).toBe(200);
    }
    expect(chain.merchantsRegistered.map((merchant) => merchant.consent)).toEqual([CONSENT, OTHER_CONSENT, CONSENT]);
  });

  it.each([
    ["sin la variable", undefined],
    ["vacía", ""],
    ["con solo separadores", " ,\n, "],
  ])("[TM-V2-03] con la lista vacía (%s) la ruta está apagada: 404 NOT_FOUND con su mensaje, sin leer la cadena, y el relayer arranca", async (_what, consentHashes) => {
    const { chain, relayer, config } = await v2Relayer({ CONSENT_HASHES: consentHashes });
    expect(config.consentHashes).toEqual([]);
    expect(relayer.app.hasRoute({ method: "POST", url: ROUTE })).toBe(true);
    for (const payload of [body(), body({ consent: NOT_LISTED }), { hola: 1 }]) {
      const res = await drive(register(relayer, payload));
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ ok: false, error: { code: "NOT_FOUND", message: MERCHANT_REGISTRATION_OFF_MESSAGE, retryable: false } });
    }
    expect(MERCHANT_REGISTRATION_OFF_MESSAGE).toContain("CONSENT_HASHES");
    expect(chain.simulations).toBe(0);
    expect(relayer.jobs()).toEqual([]);
    // El resto del relayer sigue en pie.
    expect((await relayer.app.inject({ method: "GET", url: "/v1/live" })).statusCode).toBe(200);
  });
});

describe("las lecturas previas", () => {
  it("un comercio que ya existe: 409 MERCHANT_EXISTS de la lectura previa, sin firmar nada, sin tarea ni cupo", async () => {
    const { chain, relayer, quotas } = await v2Relayer();
    const address = freshAddr();
    chain.merchants.set(address, record({ name: "Otro nombre" }));

    const res = await drive(register(relayer, body({ address })));
    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error).toMatchObject({ code: "MERCHANT_EXISTS", retryable: false, details: { address } });
    // Las dos lecturas, en el orden del contrato (el territorio, después el comercio); ningún sobre.
    expect(simulatedFns(chain.simulated)).toEqual(["get_territory", "get_merchant"]);
    expect(merchantCallOf(chain.simulated[1]!)).toEqual({ fn: "get_merchant", merchant: address });
    expect(chain.seen()).toEqual([]);
    expect(relayer.jobs()).toEqual([]);
    expect(quotas()).toEqual([0, 0]);
    expect(relayer.state.audit.tail(50)).toEqual([]);
  });

  it("un territorio que no existe: 404 TERRITORY_NOT_FOUND de la lectura previa, sin firmar nada, sin tarea ni cupo", async () => {
    const { chain, relayer, quotas } = await v2Relayer();
    const nowhere = sha256("raiz/territory/no-existe");

    const res = await drive(register(relayer, body({ territoryId: nowhere.toUpperCase() })));
    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error).toMatchObject({ code: "TERRITORY_NOT_FOUND", retryable: false, details: { territoryId: nowhere } });
    expect(simulatedFns(chain.simulated)).toEqual(["get_territory"]);
    expect(territoryCallOf(chain.simulated[0]!)).toEqual({ fn: "get_territory", id: nowhere, name: undefined });
    expect(chain.seen()).toEqual([]);
    expect(relayer.jobs()).toEqual([]);
    expect(quotas()).toEqual([0, 0]);
  });
});

describe("el registro", () => {
  it("el camino feliz: register_merchant(comercio, territorio, nombre, categoría, lat_e3, lng_e3, consentimiento) en el Pool, firmado por la cuenta del operador; la tarea sin nombre ni coordenadas y un evento de auditoría", async () => {
    const { chain, config, deployment, relayer, quotas } = await v2Relayer();
    const address = freshAddr();
    const res = await drive(register(relayer, body({ address })));
    expect(res.statusCode).toBe(200);
    const answer = res.json<{ ok: boolean; txHash: string; ledger: number; merchant: unknown }>();
    expect(answer).toEqual({ ok: true, txHash: answer.txHash, ledger: answer.ledger, merchant: { address, territoryId: TERRITORY } });

    // Las lecturas previas, desde la cuenta del operador.
    const operator = deployment.operator.publicKey();
    expect(config.signerAccount).toBe(operator);
    expect(simulatedFns(chain.simulated.slice(0, 2))).toEqual(["get_territory", "get_merchant"]);
    for (const read of chain.simulated.slice(0, 2)) expect(read.source).toBe(operator);

    // Un solo sobre: desde la cuenta del operador (nunca la del admin), a register_merchant del Pool con estos siete argumentos.
    const [sent, ...more] = chain.seen();
    expect(more).toEqual([]);
    expect(sent).toMatchObject({ hash: answer.txHash, state: "applied_ok", ledger: answer.ledger });
    const envelope = sent!.envelope;
    expect(envelope.source).toBe(operator);
    expect(envelope.source).not.toBe(deployment.admin.publicKey());
    const op = envelope.operations[0];
    if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw new Error("no es una llamada a un contrato");
    const call = op.func.invokeContract;
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(config.contracts.pool);
    expect(call.functionName.toString()).toBe("register_merchant");
    expect(call.args.map((arg) => arg.toXDR("base64"))).toEqual([
      Address.fromString(address).toScVal().toXDR("base64"),
      xdr.ScVal.scvBytes(Buffer.from(TERRITORY, "hex")).toXDR("base64"),
      xdr.ScVal.scvString(NAME).toXDR("base64"),
      xdr.ScVal.scvSymbol(CATEGORY).toXDR("base64"),
      xdr.ScVal.scvI32(LAT_E3).toXDR("base64"),
      xdr.ScVal.scvI32(LNG_E3).toXDR("base64"),
      xdr.ScVal.scvBytes(Buffer.from(CONSENT, "hex")).toXDR("base64"),
    ]);
    expect(chain.merchants.get(address)).toEqual(record());

    // El diario: una tarea de registro, sin el nombre ni las coordenadas.
    const [job, ...otherJobs] = relayer.jobs();
    expect(otherJobs).toEqual([]);
    expect(job).toMatchObject({ kind: "register-merchant", scope: "register-merchant", state: "succeeded", idempotencyKey: null });
    expect(JSON.parse(job!.payload)).toEqual({ input: { address, territoryId: TERRITORY, category: CATEGORY, consent: CONSENT } });
    expect(JSON.parse(job!.result ?? "null")).toEqual({ txHash: answer.txHash, ledger: answer.ledger });

    // La auditoría: un evento por registro aceptado, con la tarea, el territorio y el consentimiento.
    const accepted = relayer.state.audit.tail(50).filter((event) => event.kind === "merchant.registration_accepted");
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toMatchObject({
      actor: "client",
      subject: `merchant:${address}`,
      requestId: expect.any(String),
      detail: { jobId: job!.id, territoryId: TERRITORY, consent: CONSENT },
    });
    expect(Object.keys(accepted[0]!.detail).sort()).toEqual(["consent", "jobId", "territoryId"]);
    expect(relayer.state.audit.verify()).toMatchObject({ ok: true });

    // Los cupos de v1: uno del diario global y uno del de la IP.
    expect(quotas()).toEqual([1, 1]);
  });

  it("sin nombre, el contrato recibe la cadena vacía como tercer argumento", async () => {
    const { chain, relayer } = await v2Relayer();
    const res = await drive(register(relayer, without(body(), "name")));
    expect(res.statusCode).toBe(200);
    const op = chain.seen()[0]!.envelope.operations[0];
    if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw new Error("no es una llamada a un contrato");
    expect(op.func.invokeContract.args[2]?.toXDR("base64")).toBe(xdr.ScVal.scvString("").toXDR("base64"));
  });

  it("los cupos son los de v1: el diario global y el de cada IP", async () => {
    const { relayer } = await v2Relayer({ REGISTER_PER_IP_DAILY: "1", RATE_REGISTER_DAILY: "2" });
    expect((await drive(register(relayer, body()))).statusCode).toBe(200);
    const perIp = await drive(register(relayer, body()));
    expect(perIp.statusCode).toBe(429);
    expect(perIp.json<ErrorBody>().error.code).toBe("RATE_LIMITED");
    expect((await drive(register(relayer, body(), fromIp("198.51.100.7")))).statusCode).toBe(200);
    const global = await drive(register(relayer, body(), fromIp("192.0.2.8")));
    expect(global.statusCode).toBe(429);
    expect(global.json<ErrorBody>().error.details).toMatchObject({ limit: "registro de comercios diario global" });
  });

  it("con idempotency-key: el mismo cuerpo devuelve lo mismo sin otro sobre; otro nombre con la misma llave es IDEMPOTENCY_MISMATCH, aunque la tarea no guarde el nombre", async () => {
    const { chain, relayer } = await v2Relayer();
    const payload = body();
    const key = { "idempotency-key": "registro-1" };
    const first = await drive(register(relayer, payload, key));
    expect(first.statusCode).toBe(200);
    const again = await drive(register(relayer, payload, key));
    expect(again.json()).toEqual(first.json());
    expect(chain.seen()).toHaveLength(1);

    const renamed = await drive(register(relayer, { ...payload, name: "Otra Panadería" }, key));
    expect(renamed.statusCode).toBe(422);
    expect(renamed.json<ErrorBody>().error.code).toBe("IDEMPOTENCY_MISMATCH");
    // La huella de la petición es el hash del cuerpo entero; la tarea, en cambio, no tiene el nombre.
    const [job] = relayer.jobs();
    expect(job?.requestHash).toBe(hashBody(payload));
    expect(job?.payload).not.toContain(NAME);
  });
});

describe("el nombre y las coordenadas no quedan en ninguna parte", () => {
  it("[TM-V2-02] un registro con un nombre centinela: ni el log capturado ni la auditoría ni la base lo contienen, ni sus coordenadas; solo el sobre firmado lleva los argumentos de la llamada", async () => {
    const { chain, dir, file, logs, relayer } = await v2Relayer();
    const SENTINEL = "Centinela Qx7 Tienda";
    const LAT = -89_987;
    const LNG = -179_876;
    const sentinel = (over: Record<string, unknown> = {}): Record<string, unknown> => body({ name: SENTINEL, latE3: LAT, lngE3: LNG, ...over });

    // El que sale bien.
    const address = freshAddr();
    const ok = await drive(register(relayer, sentinel({ address })));
    expect(ok.statusCode).toBe(200);
    // El que el Pool rechaza al simular el sobre: otro lo registró entre la lectura previa y el envío. La tarea falla con su error guardado.
    const raced = freshAddr();
    chain.onSimulate = () => {
      const current = chain.simulated.at(-1);
      if (current !== undefined && merchantCallOf(current)?.fn === "register_merchant") chain.merchants.set(raced, record());
    };
    const lost = await drive(register(relayer, sentinel({ address: raced })));
    chain.onSimulate = undefined;
    expect(lost.statusCode).toBe(409);
    expect(lost.json<ErrorBody>().error.code).toBe("MERCHANT_EXISTS");
    // Los que se rechazan antes: ya existe, consentimiento fuera de la lista, coordenadas de v1 y JSON roto.
    expect((await drive(register(relayer, sentinel({ address })))).statusCode).toBe(409);
    expect((await drive(register(relayer, sentinel({ consent: NOT_LISTED })))).statusCode).toBe(422);
    expect((await drive(register(relayer, sentinel({ latE6: LAT * 1000 })))).statusCode).toBe(400);
    expect((await drive(register(relayer, `{"name":"${SENTINEL}","latE3":${LAT},`))).statusCode).toBe(400);

    const forbidden = [SENTINEL, "Centinela", "Qx7 Tienda", `${LAT}`, `${LNG}`, "89.987", "179.876"];
    // Los logs: la captura funciona y el flujo dejó su rastro…
    const logText = logs.text();
    expect(logText).toContain("register_merchant");
    expect(logText).toContain(ok.json<{ txHash: string }>().txHash);
    // …pero ni el nombre ni las coordenadas.
    for (const fragment of forbidden) expect(logText, `el log contiene "${fragment}"`).not.toContain(fragment);

    // La auditoría: un evento por registro aceptado (los dos que llegaron a la cola), sin el nombre ni las coordenadas.
    const events = relayer.state.audit.tail(100);
    expect(events.filter((event) => event.kind === "merchant.registration_accepted").map((event) => event.subject)).toEqual([
      `merchant:${address}`,
      `merchant:${raced}`,
    ]);
    const auditText = JSON.stringify(events);
    for (const fragment of forbidden) expect(auditText, `la auditoría contiene "${fragment}"`).not.toContain(fragment);

    // La base, su WAL y un respaldo: el escaneo encuentra lo que sí se guarda…
    const snapshot = join(dir, "copia.snapshot");
    createBackup(relayer.db, snapshot);
    const disk = Buffer.concat([readFileSync(file), readFileSync(`${file}-wal`), readFileSync(snapshot)]).toString("latin1");
    expect(disk).toContain(address);
    expect(disk).toContain(CONSENT);
    // …y no el nombre ni las coordenadas, en ninguna de sus formas.
    for (const fragment of [...forbidden, Buffer.from(SENTINEL, "utf8").toString("latin1")]) {
      expect(disk.includes(fragment), `la base contiene "${fragment}"`).toBe(false);
    }

    // De cada tarea queda la entrada sin nombre ni coordenadas, y la huella del cuerpo entero (un hash).
    const jobs = relayer.jobs();
    expect(jobs.map((job) => [job.state, JSON.parse(job.payload)])).toEqual([
      ["succeeded", { input: { address, territoryId: TERRITORY, category: CATEGORY, consent: CONSENT } }],
      ["failed", { input: { address: raced, territoryId: TERRITORY, category: CATEGORY, consent: CONSENT } }],
    ]);
    for (const job of jobs) expect(job.requestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(jobs[1]!.error ?? "null")).toMatchObject({ code: "MERCHANT_EXISTS" });

    // Lo único que lleva el nombre y las coordenadas es el sobre firmado (escritura anticipada, D-11): son
    // los argumentos de la llamada, que van a la cadena, y están codificados en XDR. Se borra con su tarea.
    const attempts = jobs.flatMap((job) => relayer.journal.attempts(job.id));
    expect(attempts).toHaveLength(1);
    const signed = TransactionBuilder.fromXDR(attempts[0]!.envelopeXdr, Networks.TESTNET);
    expect(merchantCallOf(signed as Parameters<typeof merchantCallOf>[0])).toMatchObject({ fn: "register_merchant", name: SENTINEL, latE3: LAT, lngE3: LNG });
    expect(attempts[0]!.envelopeXdr).not.toContain(SENTINEL);
  });
});

describe("CONSENT_HASHES", () => {
  const v2Env = (consentHashes: string | undefined): Record<string, string> => {
    const env = testEnv({ DEPLOYMENTS_FILE: writeDeployments(deploymentV2().json) });
    if (consentHashes !== undefined) env["CONSENT_HASHES"] = consentHashes;
    return env;
  };
  const problem = (env: Record<string, string>): string => {
    try {
      loadConfig(env);
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      return (e as Error).message;
    }
    throw new Error("arrancó");
  };

  it("es una lista de hashes de 64 hex separados por comas o espacios; se guardan en minúsculas, sin repetir y en orden", () => {
    const { config, warnings } = loadConfig(v2Env(` ${CONSENT.toUpperCase()}, ${OTHER_CONSENT}\n${CONSENT} ,`));
    expect(config.consentHashes).toEqual([CONSENT, OTHER_CONSENT]);
    expect(warnings).toEqual([]);
    expect(loadConfig(v2Env(`${OTHER_CONSENT} ${CONSENT}`)).config.consentHashes).toEqual([OTHER_CONSENT, CONSENT]);
  });

  it("sin la variable, vacía o con solo separadores, la lista está vacía y el relayer arranca", () => {
    for (const value of [undefined, "", " , \n "]) expect(loadConfig(v2Env(value)).config.consentHashes, String(value)).toEqual([]);
  });

  it("con algo que no es un hash, o con el hash a cero, el relayer no arranca: el mensaje dice cuál y no repite el valor", () => {
    const secret = `S${"B".repeat(55)}`;
    const cases: Array<[string, string, string[]]> = [
      [`${CONSENT},abc`, "la 2.ª", ["abc"]],
      [secret, "la 1.ª", [secret]],
      [`${CONSENT} ${CONSENT.slice(1)}`, "la 2.ª", [CONSENT.slice(1)]],
      [`${OTHER_CONSENT},${ZEROS}`, "la 2.ª", [ZEROS]],
    ];
    for (const [value, which, hidden] of cases) {
      const message = problem(v2Env(value));
      expect(message, value).toContain("CONSENT_HASHES");
      expect(message, value).toContain(which);
      for (const text of hidden) expect(message, value).not.toContain(text);
    }
    expect(problem(v2Env(ZEROS))).toContain("ConsentRequired");
  });

  it("con el esquema 1 se valida igual, pero la ruta es la de la 0.4.0", () => {
    expect(problem(testEnv({ CONSENT_HASHES: "abc" }))).toContain("CONSENT_HASHES");
    expect(loadConfig(testEnv({ CONSENT_HASHES: CONSENT })).config.consentHashes).toEqual([CONSENT]);
  });
});

describe("con el esquema 1", () => {
  it("la ruta es la de la 0.4.0 aunque CONSENT_HASHES esté definida: cuerpo con latE6 y barrioId, la misma respuesta y el mismo servicio", async () => {
    const service = fakeService();
    const app = await makeApp({ env: { CONSENT_HASHES: CONSENT }, service });
    const v1 = merchantBody();
    const res = await post(app, ROUTE, v1, fromIp(CLIENT_IP));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, txHash: TX.txHash, ledger: TX.ledger, merchant: { address: v1.address, barrioId: v1.barrioId } });
    expect(service.registerMerchant).toHaveBeenCalledWith(v1, expect.anything());

    // Un cuerpo de v2 no es de esta ruta.
    const v2 = await post(app, ROUTE, body(), fromIp(CLIENT_IP));
    expect(v2.statusCode).toBe(400);
    expect(service.registerMerchantV2).not.toHaveBeenCalled();
    expect(service.registerMerchant).toHaveBeenCalledTimes(1);
  });
});
