/**
 * `POST /v1/operator/merchants/deregister` (R3): la baja de un comercio del
 * Pool de v2, firmada por el operador con una llave de propósito `registry`.
 *
 * Con el relayer y el servicio REALES (helpers/relayer.ts) sobre la red de
 * mentira, que conoce las reglas del Pool de v2 con los comercios
 * (helpers/chain.ts): la firma, la lectura previa, el diario de tareas, el
 * sobre que sale y lo que queda en la auditoría; y un reenvío después de que
 * el relayer se cayera con el sobre en la red.
 *
 * La firma en sí se prueba en test/operator/auth.test.ts; el alta de
 * territorios, con la misma llave, en test/operator/territories.test.ts.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Keypair } from "@stellar/stellar-sdk";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { OPERATOR_HEADERS, operatorAudience } from "../../src/operator/auth.js";
import { OPERATOR_UNAUTHORIZED_MESSAGE } from "../../src/routes/operator.js";
import { sqliteState } from "../../src/state.js";
import { captureLogs, freshAddr, makeApp, testConfig } from "../helpers/app.js";
import { type MerchantRecord, merchantCallOf } from "../helpers/chain.js";
import { freshDatabase } from "../helpers/db.js";
import { deploymentV2, writeDeployments } from "../helpers/deployments.js";
import { KEY_ID, type SignedRequestOptions, VECTOR_KEYPAIR, operatorKey, operatorRequest } from "../helpers/operator.js";
import { type ErrorBody, type Relayer, advance, bootRelayer, drive, fakeNetwork, flush } from "../helpers/relayer.js";
import { tmpDir } from "../helpers/tmp.js";

const ROUTE = "/v1/operator/merchants/deregister";
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const TERRITORY = sha256("raiz/territory/la-candelaria");
/** Lo que el Pool tiene guardado de un comercio registrado. */
const RECORD: MerchantRecord = {
  territoryId: TERRITORY,
  name: "Panadería La Esquina",
  category: "panaderia",
  latE3: 4_597,
  lngE3: -74_072,
  consent: sha256("manifiesto de consentimiento de prueba, versión 1"),
};

/** La llave de registro de estos tests (solo de prueba): otra clave que la de invitaciones, que tiene otro propósito. */
const REGISTRY_KEYPAIR = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 0x52));
const REGISTRY_KEY_ID = "op-registro-2026-12";
/** `OPERATOR_KEYS` con dos llaves activas: la de invitaciones (`op-2026-12`) y la de registro. */
const KEYS_ENV = {
  OPERATOR_KEYS: JSON.stringify([
    operatorKey(),
    { id: REGISTRY_KEY_ID, publicKey: REGISTRY_KEYPAIR.publicKey(), purpose: "registry", status: "active" },
  ]),
};
const UNAUTHORIZED = { ok: false, error: { code: "OPERATOR_UNAUTHORIZED", message: OPERATOR_UNAUTHORIZED_MESSAGE, retryable: false } };

/** Un relayer con un despliegue de esquema 2 y un comercio ya registrado en el Pool, sobre una base en disco. */
async function v2Relayer() {
  const chain = fakeNetwork();
  const merchant = freshAddr();
  chain.merchants.set(merchant, RECORD);
  const deployment = deploymentV2();
  const config = testConfig({ ...KEYS_ENV, DEPLOYMENTS_FILE: writeDeployments(deployment.json) });
  const logs = captureLogs();
  const file = join(tmpDir(), "relayer.db");
  const boot = (): Promise<Relayer> => bootRelayer(file, chain, { config, logger: logs.logger });
  const relayer = await boot();
  const audience = operatorAudience(config.network, config.signerAccount);
  const rejections = (): Array<Record<string, unknown>> => logs.lines().filter((line) => line["msg"] === "petición de operador rechazada");
  return { chain, config, logs, boot, relayer, audience, deployment, merchant, rejections };
}

/** La baja, firmada con la llave de registro (o con lo que diga `over`). No espera: devuelve la promesa. */
function deregister(relayer: Relayer, audience: string, payload: unknown, over: Partial<SignedRequestOptions> = {}): Promise<LightMyRequestResponse> {
  return operatorRequest(relayer.app, "POST", ROUTE, payload, { audience, keypair: REGISTRY_KEYPAIR, keyId: REGISTRY_KEY_ID, ...over });
}

const lost = (request: Promise<unknown>): void => {
  request.catch(() => undefined);
};

const deregistrations = (relayer: Relayer) => relayer.state.audit.tail(50).filter((event) => event.kind === "merchant.deregistration_accepted");

describe("quién puede dar de baja un comercio", () => {
  it("[TM-OP-01] sin firma, con la llave de invitaciones o con una que no consta: 401, sin leer la cadena ni dar de baja nada", async () => {
    const { chain, relayer, audience, merchant, rejections } = await v2Relayer();
    const payload = { merchant };
    const attempts: Array<[string, () => Promise<LightMyRequestResponse>, string]> = [
      ["sin cabeceras", () => relayer.app.inject({ method: "POST", url: ROUTE, payload }), "missing_headers"],
      ["sin la firma", () => deregister(relayer, audience, payload, { omit: [OPERATOR_HEADERS.signature] }), "missing_headers"],
      ["con la llave de invitaciones", () => deregister(relayer, audience, payload, { keypair: VECTOR_KEYPAIR, keyId: KEY_ID }), "wrong_purpose"],
      ["con una llave que no consta", () => deregister(relayer, audience, payload, { keypair: Keypair.random(), keyId: "op-de-otro" }), "unknown_key"],
      ["con otra clave bajo el id de registro", () => deregister(relayer, audience, payload, { keypair: Keypair.random() }), "bad_signature"],
      ["firmada para otro comercio", () => deregister(relayer, audience, payload, { signed: { body: JSON.stringify({ merchant: freshAddr() }) } }), "bad_signature"],
    ];
    for (const [what, send, reason] of attempts) {
      const res = await drive(send());
      expect(res.statusCode, what).toBe(401);
      expect(res.json(), what).toEqual(UNAUTHORIZED);
      expect(rejections().at(-1), what).toMatchObject({ reason });
    }
    // El rechazo se audita como en las demás rutas firmadas: solo si nombra una llave que consta.
    const audited = relayer.state.audit.tail(50).filter((event) => event.kind === "operator.rejected");
    expect(audited.map((event) => [event.subject, event.detail["reason"], event.detail["route"]])).toEqual([
      [`key:${KEY_ID}`, "wrong_purpose", ROUTE],
      [`key:${REGISTRY_KEY_ID}`, "bad_signature", ROUTE],
      [`key:${REGISTRY_KEY_ID}`, "bad_signature", ROUTE],
    ]);
    // Nadie leyó la cadena, no salió ningún sobre y el comercio sigue registrado.
    expect(chain.simulations).toBe(0);
    expect(chain.seen()).toEqual([]);
    expect(relayer.jobs()).toEqual([]);
    expect(chain.merchants.has(merchant)).toBe(true);
    // Con la llave de registro, sí.
    expect((await drive(deregister(relayer, audience, payload))).statusCode).toBe(200);
  });

  it("con el esquema 1 la ruta no existe: 404, igual que una ruta que no existe, y la firma ni se mira", async () => {
    const config = testConfig(KEYS_ENV);
    const state = sqliteState(freshDatabase());
    state.operatorKeys.sync(config.operatorKeys);
    const logs = captureLogs();
    const app = await makeApp({ config, state, logger: logs.logger });
    const audience = operatorAudience(config.network, config.signerAccount);
    expect(app.hasRoute({ method: "POST", url: ROUTE })).toBe(false);

    const payload = { merchant: freshAddr() };
    const signed = await operatorRequest(app, "POST", ROUTE, payload, { audience, keypair: REGISTRY_KEYPAIR, keyId: REGISTRY_KEY_ID });
    const unsigned = await app.inject({ method: "POST", url: ROUTE, payload });
    const nowhere = await app.inject({ method: "POST", url: "/v1/operator/merchants/no-existe", payload });
    for (const res of [signed, unsigned, nowhere]) {
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ ok: false, error: { code: "NOT_FOUND", message: "Ruta no encontrada.", retryable: false, details: { method: "POST" } } });
    }
    expect(logs.lines().filter((line) => line["msg"] === "petición de operador rechazada")).toEqual([]);
    expect(state.operatorKeys.purgeNonces(Number.MAX_SAFE_INTEGER)).toBe(0);
  });

  it("con el esquema 2 la ruta existe, y la documentación la nombra y dice que la baja del propio comercio no pasa por el relayer", async () => {
    const { relayer } = await v2Relayer();
    expect(relayer.app.hasRoute({ method: "POST", url: ROUTE })).toBe(true);
    expect(relayer.app.hasRoute({ method: "GET", url: ROUTE })).toBe(false);
    for (const doc of ["docs/api.md", "README.md", "docs/operations.md"]) {
      const text = readFileSync(new URL(`../../${doc}`, import.meta.url), "utf8");
      expect(text.includes("`POST /v1/operator/merchants/deregister`"), `${doc} nombra la ruta`).toBe(true);
    }
    const api = readFileSync(new URL("../../docs/api.md", import.meta.url), "utf8");
    expect(api).toContain("La baja que pide el propio comercio no pasa por el relayer");
  });
});

describe("el cuerpo", () => {
  it("es estricto: un campo de más, sin merchant o un merchant que no es G… ni C… dan 400 sin leer la cadena ni firmar nada", async () => {
    const { chain, relayer, audience, merchant } = await v2Relayer();
    const bad: Array<[string, unknown]> = [
      ["un campo de más", { merchant, reason: "cerró" }],
      ["sin merchant", {}],
      ["merchant que no es una dirección", { merchant: "hola" }],
      ["merchant que es una clave secreta", { merchant: `S${"A".repeat(55)}` }],
      ["merchant que no es texto", { merchant: 7 }],
      ["con address en lugar de merchant", { address: merchant }],
      ["un arreglo", [{ merchant }]],
      ["JSON roto", '{"merchant":'],
    ];
    for (const [what, payload] of bad) {
      const res = await drive(deregister(relayer, audience, payload));
      expect(res.statusCode, what).toBe(400);
      expect(res.json<ErrorBody>().error.code, what).toBe("VALIDATION_ERROR");
    }
    expect(chain.simulations).toBe(0);
    expect(chain.seen()).toEqual([]);
    expect(relayer.jobs()).toEqual([]);
  });
});

describe("la baja", () => {
  it("un comercio que no existe: 404 MERCHANT_NOT_FOUND de la lectura previa, sin firmar nada ni dejar tarea", async () => {
    const { chain, relayer, audience } = await v2Relayer();
    const stranger = freshAddr();
    const res = await drive(deregister(relayer, audience, { merchant: stranger }));
    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error).toMatchObject({ code: "MERCHANT_NOT_FOUND", retryable: false, details: { merchant: stranger } });
    // Una sola lectura (`get_merchant`), ningún sobre, ninguna tarea, ningún evento de baja.
    expect(chain.simulated.map((tx) => merchantCallOf(tx))).toEqual([{ fn: "get_merchant", merchant: stranger }]);
    expect(chain.seen()).toEqual([]);
    expect(relayer.jobs()).toEqual([]);
    expect(deregistrations(relayer)).toEqual([]);
  });

  it("el camino feliz: deregister_merchant(cuenta del operador, comercio) en el Pool, firmado por la cuenta del operador, con su tarea y su evento en la auditoría", async () => {
    const { chain, config, relayer, audience, deployment, merchant, logs } = await v2Relayer();
    // La cabecera `idempotency-key` no la cubre la firma, y esta ruta no la lee (ni la valida).
    const res = await drive(deregister(relayer, audience, { merchant }, { headers: { "idempotency-key": "z".repeat(80) } }));
    expect(res.statusCode).toBe(200);
    const answer = res.json<{ ok: boolean; txHash: string; ledger: number; merchant: unknown }>();
    expect(answer).toEqual({ ok: true, txHash: answer.txHash, ledger: answer.ledger, merchant: { address: merchant } });

    // La lectura previa: get_merchant(comercio) en el Pool, desde la cuenta del operador.
    const operator = deployment.operator.publicKey();
    expect(config.signerAccount).toBe(operator);
    const [preread] = chain.simulated;
    expect(preread?.source).toBe(operator);
    expect(merchantCallOf(preread!)).toEqual({ fn: "get_merchant", merchant });

    // Un solo sobre: desde la cuenta del operador (nunca la del admin), a deregister_merchant del Pool,
    // con quien la pide (la cuenta del operador) y el comercio.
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
    expect(call.functionName.toString()).toBe("deregister_merchant");
    expect(call.args.map((arg) => arg.toXDR("base64"))).toEqual([
      Address.fromString(operator).toScVal().toXDR("base64"),
      Address.fromString(merchant).toScVal().toXDR("base64"),
    ]);
    expect(chain.merchantsRemoved).toEqual([{ fn: "deregister_merchant", caller: operator, merchant, hash: answer.txHash }]);
    expect(chain.merchants.has(merchant)).toBe(false);

    // El diario: una tarea de baja, sin llave, terminada con ese resultado.
    const [job, ...otherJobs] = relayer.jobs();
    expect(otherJobs).toEqual([]);
    expect(job).toMatchObject({ kind: "deregister-merchant", scope: "deregister-merchant", state: "succeeded", idempotencyKey: null });
    expect(JSON.parse(job!.payload)).toEqual({ input: { merchant } });
    expect(JSON.parse(job!.result ?? "null")).toEqual({ txHash: answer.txHash, ledger: answer.ledger });

    // La auditoría: un evento por baja aceptada, con la llave, la petición, el comercio y la tarea.
    const accepted = deregistrations(relayer);
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toMatchObject({
      actor: `operator:${REGISTRY_KEY_ID}`,
      subject: `merchant:${merchant}`,
      requestId: expect.any(String),
      detail: { jobId: job!.id },
    });
    expect(Object.keys(accepted[0]!.detail)).toEqual(["jobId"]);
    expect(relayer.state.audit.verify()).toMatchObject({ ok: true });
    // El comercio no es un dato de quien llama, pero va en el cuerpo: tampoco sale en los logs.
    expect(logs.text()).not.toContain(merchant);
  });

  it("darlo de baja otra vez responde 404 MERCHANT_NOT_FOUND: la baja no tiene llave, y la misma idempotency-key no repite la respuesta", async () => {
    const { chain, relayer, audience, merchant } = await v2Relayer();
    const key = { headers: { "idempotency-key": "baja-1" } };
    expect((await drive(deregister(relayer, audience, { merchant }, key))).statusCode).toBe(200);
    const again = await drive(deregister(relayer, audience, { merchant }, key));
    expect(again.statusCode).toBe(404);
    expect(again.json<ErrorBody>().error.code).toBe("MERCHANT_NOT_FOUND");
    expect(chain.seen()).toHaveLength(1);
    expect(relayer.jobs()).toHaveLength(1);
  });

  it("dos bajas a la vez del mismo comercio: un solo sobre; la otra responde 404 MERCHANT_NOT_FOUND al simular el suyo", async () => {
    const { chain, relayer, audience, merchant } = await v2Relayer();
    const answers = await drive(Promise.all([deregister(relayer, audience, { merchant }), deregister(relayer, audience, { merchant })]));
    expect(answers.map((res) => res.statusCode).sort()).toEqual([200, 404]);
    const notFound = answers.find((res) => res.statusCode === 404)!;
    expect(notFound.json<ErrorBody>().error.code).toBe("MERCHANT_NOT_FOUND");
    expect(chain.seen()).toHaveLength(1);
    expect(chain.merchantsRemoved).toHaveLength(1);
    // Las dos se aceptaron (las dos leyeron el comercio antes de que se aplicara la primera); una terminó sin firmar nada.
    expect(relayer.jobs().map((job) => job.state).sort()).toEqual(["failed", "succeeded"]);
    expect(deregistrations(relayer)).toHaveLength(2);
  });

  it("tras un corte con el sobre ya en la red, el reenvío firmado de nuevo no saca otro sobre y acaba en 404 MERCHANT_NOT_FOUND: la baja ya estaba hecha", async () => {
    const { chain, boot, relayer: first, audience, merchant } = await v2Relayer();
    chain.freezeAt = "send:after";
    lost(deregister(first, audience, { merchant }));
    await flush();
    expect(first.journal.pendingAttempt()).toBeDefined();
    expect(chain.sendAttempts).toHaveLength(1);
    first.kill();
    chain.freezeAt = undefined;

    // Segundo proceso, misma base. Mientras no se sepa qué pasó con el sobre, reintentable; después, 404.
    const second = await boot();
    let last = await drive(deregister(second, audience, { merchant }));
    for (let i = 0; i < 6 && last.statusCode !== 404; i += 1) {
      const { error } = last.json<ErrorBody>();
      expect(["TX_TIMEOUT", "TX_EXPIRED"], error.code).toContain(error.code);
      expect(error.retryable).toBe(true);
      await advance(5_000);
      last = await drive(deregister(second, audience, { merchant }));
    }
    expect(last.statusCode).toBe(404);
    expect(last.json<ErrorBody>().error.code).toBe("MERCHANT_NOT_FOUND");

    // Dado de baja una sola vez, sin dos sobres vivos a la vez y sin tareas abiertas.
    await advance(40_000);
    expect(chain.violations).toEqual([]);
    expect(chain.applied()).toHaveLength(1);
    expect(chain.merchantsRemoved).toHaveLength(1);
    expect(second.journal.pendingAttempt()).toBeUndefined();
    const jobs = second.jobs();
    expect(jobs.filter((job) => job.state === "succeeded")).toHaveLength(1);
    for (const job of jobs) expect(["succeeded", "failed", "aborted"]).toContain(job.state);
  });
});
