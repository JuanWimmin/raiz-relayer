/**
 * `POST /v1/operator/territories` (R5): el alta de un territorio en el Pool de
 * v2, firmada por el operador con una llave de propósito `registry`.
 *
 * Con el relayer y el servicio REALES (helpers/relayer.ts) sobre la red de
 * mentira, que conoce la regla del Pool: un territorio se registra una sola vez
 * (helpers/chain.ts). Así se ve todo el camino: la firma, la lectura previa,
 * el diario de tareas, el sobre que sale y lo que queda en la auditoría; y un
 * reenvío después de que el relayer se cayera a mitad del alta.
 *
 * La firma en sí y las rutas de invitaciones se prueban en
 * test/operator/auth.test.ts y test/operator/routes.test.ts.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { OPERATOR_HEADERS, operatorAudience } from "../../src/operator/auth.js";
import { OPERATOR_UNAUTHORIZED_MESSAGE } from "../../src/routes/operator.js";
import { sqliteState } from "../../src/state.js";
import { captureLogs, makeApp, testConfig } from "../helpers/app.js";
import { type FakeChain, territoryCallOf } from "../helpers/chain.js";
import { freshDatabase } from "../helpers/db.js";
import { deploymentV2, writeDeployments } from "../helpers/deployments.js";
import { KEY_ID, type SignedRequestOptions, VECTOR_KEYPAIR, operatorKey, operatorRequest } from "../helpers/operator.js";
import { type ErrorBody, type Relayer, advance, bootRelayer, drive, fakeNetwork, flush } from "../helpers/relayer.js";
import { tmpDir } from "../helpers/tmp.js";

const ROUTE = "/v1/operator/territories";
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** El identificador de un territorio por la convención de 4.6. */
const territoryId = (slug: string): string => sha256(`raiz/territory/${slug}`);
/** El territorio de los vectores de los contratos. */
const TERRITORY = territoryId("la-candelaria");
const NAME = "La Candelaria";
const body = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ territoryId: TERRITORY, name: NAME, ...over });
/** La llave con la que el diario recuerda un alta: el territorio y el hash de su nombre. */
const naturalKey = (id: string, name: string): string => `${id}:${sha256(name)}`;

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

/** Un relayer con un despliegue de esquema 2, el servicio real y la red de mentira, sobre una base en disco. */
async function v2Relayer(env: Record<string, string> = {}) {
  const chain = fakeNetwork();
  const deployment = deploymentV2();
  const config = testConfig({ ...KEYS_ENV, DEPLOYMENTS_FILE: writeDeployments(deployment.json), ...env });
  const logs = captureLogs();
  const file = join(tmpDir(), "relayer.db");
  const boot = (): Promise<Relayer> => bootRelayer(file, chain, { config, logger: logs.logger });
  const relayer = await boot();
  const audience = operatorAudience(config.network, config.signerAccount);
  const rejections = (): Array<Record<string, unknown>> => logs.lines().filter((line) => line["msg"] === "petición de operador rechazada");
  return { chain, config, logs, boot, relayer, audience, deployment, rejections };
}

/** El alta, firmada con la llave de registro (o con lo que diga `over`). No espera: devuelve la promesa. */
function register(relayer: Relayer, audience: string, payload: unknown, over: Partial<SignedRequestOptions> = {}): Promise<LightMyRequestResponse> {
  return operatorRequest(relayer.app, "POST", ROUTE, payload, { audience, keypair: REGISTRY_KEYPAIR, keyId: REGISTRY_KEY_ID, ...over });
}

const lost = (request: Promise<unknown>): void => {
  request.catch(() => undefined);
};

describe("quién puede dar de alta un territorio", () => {
  it("[TM-OP-01] sin firma, con la llave de invitaciones o con una que no consta: 401, sin leer la cadena ni registrar nada", async () => {
    const { chain, relayer, audience, rejections } = await v2Relayer();
    const attempts: Array<[string, () => Promise<LightMyRequestResponse>, string]> = [
      ["sin cabeceras", () => relayer.app.inject({ method: "POST", url: ROUTE, payload: body() }), "missing_headers"],
      ["sin la firma", () => register(relayer, audience, body(), { omit: [OPERATOR_HEADERS.signature] }), "missing_headers"],
      ["con la llave de invitaciones", () => register(relayer, audience, body(), { keypair: VECTOR_KEYPAIR, keyId: KEY_ID }), "wrong_purpose"],
      ["con una llave que no consta", () => register(relayer, audience, body(), { keypair: Keypair.random(), keyId: "op-de-otro" }), "unknown_key"],
      ["con otra clave bajo el id de registro", () => register(relayer, audience, body(), { keypair: Keypair.random() }), "bad_signature"],
    ];
    for (const [what, send, reason] of attempts) {
      const res = await drive(send());
      expect(res.statusCode, what).toBe(401);
      expect(res.json(), what).toEqual(UNAUTHORIZED);
      expect(rejections().at(-1), what).toMatchObject({ reason });
    }
    // El rechazo se audita como en las rutas de invitaciones: solo si nombra una llave que consta.
    const audited = relayer.state.audit.tail(50).filter((event) => event.kind === "operator.rejected");
    expect(audited.map((event) => [event.subject, event.detail["reason"], event.detail["route"]])).toEqual([
      [`key:${KEY_ID}`, "wrong_purpose", ROUTE],
      [`key:${REGISTRY_KEY_ID}`, "bad_signature", ROUTE],
    ]);
    // Nadie leyó la cadena ni quedó ninguna tarea.
    expect(chain.simulations).toBe(0);
    expect(chain.seen()).toEqual([]);
    expect(relayer.jobs()).toEqual([]);
    // Con la llave de registro, sí.
    expect((await drive(register(relayer, audience, body()))).statusCode).toBe(200);
  });

  it("y al revés: la llave de registro no sirve para las rutas de invitaciones", async () => {
    const { relayer, audience, rejections } = await v2Relayer();
    const issue = { territoryId: TERRITORY, expiresAt: Math.floor(Date.now() / 1000) + 86_400, codeHashes: ["ab".repeat(32)] };
    for (const [method, url, payload] of [
      ["POST", "/v1/operator/invites", issue],
      ["GET", "/v1/operator/invites", undefined],
      ["POST", "/v1/operator/invites/revoke", { all: true }],
    ] as const) {
      const res = await drive(operatorRequest(relayer.app, method, url, payload, { audience, keypair: REGISTRY_KEYPAIR, keyId: REGISTRY_KEY_ID }));
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      expect(rejections().at(-1), `${method} ${url}`).toMatchObject({ reason: "wrong_purpose", keyId: REGISTRY_KEY_ID });
    }
    expect(relayer.state.invites.counts().issued).toBe(0);
  });

  it("con el esquema 1 la ruta no existe: 404, igual que una ruta que no existe, y la firma ni se mira", async () => {
    const config = testConfig(KEYS_ENV);
    const state = sqliteState(freshDatabase());
    state.operatorKeys.sync(config.operatorKeys);
    const logs = captureLogs();
    const app = await makeApp({ config, state, logger: logs.logger });
    const audience = operatorAudience(config.network, config.signerAccount);
    expect(app.hasRoute({ method: "POST", url: ROUTE })).toBe(false);

    const signed = await operatorRequest(app, "POST", ROUTE, body(), { audience, keypair: REGISTRY_KEYPAIR, keyId: REGISTRY_KEY_ID });
    const unsigned = await app.inject({ method: "POST", url: ROUTE, payload: body() });
    const nowhere = await app.inject({ method: "POST", url: "/v1/operator/no-existe", payload: body() });
    for (const res of [signed, unsigned, nowhere]) {
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ ok: false, error: { code: "NOT_FOUND", message: "Ruta no encontrada.", retryable: false, details: { method: "POST" } } });
    }
    expect(logs.lines().filter((line) => line["msg"] === "petición de operador rechazada")).toEqual([]);
    expect(state.operatorKeys.purgeNonces(Number.MAX_SAFE_INTEGER)).toBe(0);
  });

  it("con el esquema 2 la ruta existe, y la documentación la nombra", async () => {
    const { relayer } = await v2Relayer();
    expect(relayer.app.hasRoute({ method: "POST", url: ROUTE })).toBe(true);
    expect(relayer.app.hasRoute({ method: "GET", url: ROUTE })).toBe(false);
    for (const doc of ["docs/api.md", "README.md"]) {
      const text = readFileSync(new URL(`../../${doc}`, import.meta.url), "utf8");
      expect(text.includes("`POST /v1/operator/territories`"), `${doc} nombra la ruta`).toBe(true);
    }
  });
});

describe("el cuerpo", () => {
  it("es estricto: un campo de más, o un territoryId o un name mal formados, dan 400 sin leer la cadena ni firmar nada", async () => {
    const { chain, relayer, audience } = await v2Relayer();
    const bad: Array<[string, unknown]> = [
      ["un campo de más", body({ slug: "la-candelaria" })],
      ["sin name", { territoryId: TERRITORY }],
      ["sin territoryId", { name: NAME }],
      ["territoryId en mayúsculas", body({ territoryId: TERRITORY.toUpperCase() })],
      ["territoryId de 63", body({ territoryId: TERRITORY.slice(1) })],
      ["territoryId de 65", body({ territoryId: `${TERRITORY}0` })],
      ["territoryId que no es hex", body({ territoryId: "zz".repeat(32) })],
      ["territoryId que no es texto", body({ territoryId: 7 })],
      ["name vacío", body({ name: "" })],
      ["name de un carácter", body({ name: "A" })],
      ["name de 41 caracteres", body({ name: "a".repeat(41) })],
      ["name de 41 caracteres de cuatro bytes", body({ name: "🌳".repeat(41) })],
      ["name con un sustituto suelto (no es UTF-8)", body({ name: "La \ud800Candelaria" })],
      ["name que no es texto", body({ name: 12 })],
      ["un arreglo", [body()]],
      ["JSON roto", '{"territoryId":'],
    ];
    for (const [what, payload] of bad) {
      const res = await drive(register(relayer, audience, payload));
      expect(res.statusCode, what).toBe(400);
      expect(res.json<ErrorBody>().error.code, what).toBe("VALIDATION_ERROR");
    }
    expect(chain.simulations).toBe(0);
    expect(chain.seen()).toEqual([]);
    expect(relayer.jobs()).toEqual([]);
  });

  it("el nombre sigue las reglas del contrato: de 2 a 40 caracteres, contados como puntos de código y no como bytes, y tal cual llega", async () => {
    const { chain, relayer, audience } = await v2Relayer();
    const names = [
      "Lo",
      "ñ".repeat(40), // 80 bytes
      "🌳".repeat(40), // 160 bytes: el máximo del contrato
      "  La Candelaria  ", // el contrato no recorta, y el relayer tampoco
    ];
    for (const [i, name] of names.entries()) {
      const id = territoryId(`borde-${i}`);
      const res = await drive(register(relayer, audience, { territoryId: id, name }));
      expect(res.statusCode, name).toBe(200);
      expect(res.json(), name).toMatchObject({ territory: { id, name } });
    }
    expect(chain.registered.map((territory) => territory.name)).toEqual(names);
  });
});

describe("el alta", () => {
  it("un territorio que ya existe: 409 TERRITORY_EXISTS de la lectura previa, sin firmar nada", async () => {
    const { chain, relayer, audience } = await v2Relayer();
    chain.territories.set(TERRITORY, NAME);

    const res = await drive(register(relayer, audience, body()));
    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().error).toMatchObject({ code: "TERRITORY_EXISTS", retryable: false, details: { territoryId: TERRITORY } });
    // Una sola lectura (`get_territory`), ningún sobre, ninguna tarea, ningún evento de alta.
    expect(chain.simulated.map((tx) => territoryCallOf(tx)?.fn)).toEqual(["get_territory"]);
    expect(chain.seen()).toEqual([]);
    expect(relayer.jobs()).toEqual([]);
    expect(relayer.state.audit.tail(50).filter((event) => event.kind === "territory.registration_accepted")).toEqual([]);
  });

  it("el camino feliz: register_territory(id, nombre) en el Pool, firmado por la cuenta del operador, con su tarea en el diario y su evento en la auditoría", async () => {
    const { chain, config, relayer, audience, deployment, logs } = await v2Relayer();
    // La cabecera `idempotency-key` no la cubre la firma, y esta ruta no la lee (ni la valida).
    const res = await drive(register(relayer, audience, body(), { headers: { "idempotency-key": "z".repeat(80) } }));
    expect(res.statusCode).toBe(200);
    const answer = res.json<{ ok: boolean; txHash: string; ledger: number; territory: unknown }>();
    expect(answer).toEqual({ ok: true, txHash: answer.txHash, ledger: answer.ledger, territory: { id: TERRITORY, name: NAME } });

    // La lectura previa: get_territory(id) en el Pool, desde la cuenta del operador.
    const operator = deployment.operator.publicKey();
    expect(config.signerAccount).toBe(operator);
    const [preread] = chain.simulated;
    expect(preread?.source).toBe(operator);
    expect(territoryCallOf(preread!)).toEqual({ fn: "get_territory", id: TERRITORY, name: undefined });

    // Un solo sobre: su origen es la cuenta del operador (nunca la del admin), y llama a
    // register_territory(id, nombre) en el Pool con exactamente esos dos argumentos.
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
    expect(call.functionName.toString()).toBe("register_territory");
    expect(call.args.map((arg) => arg.toXDR("base64"))).toEqual([
      xdr.ScVal.scvBytes(Buffer.from(TERRITORY, "hex")).toXDR("base64"),
      xdr.ScVal.scvString(NAME).toXDR("base64"),
    ]);
    expect(chain.registered).toEqual([{ id: TERRITORY, name: NAME, hash: answer.txHash }]);

    // El diario: una tarea, con la llave natural del alta, terminada con ese resultado.
    const [job, ...otherJobs] = relayer.jobs();
    expect(otherJobs).toEqual([]);
    expect(job).toMatchObject({
      kind: "register-territory",
      scope: "register-territory",
      state: "succeeded",
      idempotencyKey: naturalKey(TERRITORY, NAME),
    });
    expect(JSON.parse(job!.payload)).toEqual({ input: { territoryId: TERRITORY, name: NAME } });
    expect(JSON.parse(job!.result ?? "null")).toEqual({ txHash: answer.txHash, ledger: answer.ledger });
    expect(relayer.journal.attempts(job!.id)).toMatchObject([{ txHash: answer.txHash, state: "success" }]);

    // La auditoría: un evento por alta aceptada, con la llave, la petición, el territorio y la tarea; sin el nombre.
    const accepted = relayer.state.audit.tail(50).filter((event) => event.kind === "territory.registration_accepted");
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toMatchObject({
      actor: `operator:${REGISTRY_KEY_ID}`,
      subject: `territory:${TERRITORY}`,
      requestId: expect.any(String),
      detail: { jobId: job!.id },
    });
    expect(Object.keys(accepted[0]!.detail)).toEqual(["jobId"]);
    expect(JSON.stringify(relayer.state.audit.tail(50))).not.toContain(NAME);
    expect(relayer.state.audit.verify()).toMatchObject({ ok: true });
    // Ni el nombre en los logs.
    expect(logs.text()).not.toContain(NAME);
  });

  it("dos peticiones a la vez para el mismo alta, con firmas distintas: una sola tarea y un solo sobre", async () => {
    const { chain, relayer, audience } = await v2Relayer();
    const [one, two] = await drive(Promise.all([register(relayer, audience, body()), register(relayer, audience, body())]));
    expect([one.statusCode, two.statusCode]).toEqual([200, 200]);
    expect(two.json()).toEqual(one.json());
    expect(chain.seen()).toHaveLength(1);
    expect(relayer.jobs()).toHaveLength(1);
  });

  it("el mismo territorio con otro nombre no es la misma alta: la lectura previa ve que ya existe y responde 409", async () => {
    const { chain, relayer, audience } = await v2Relayer();
    expect((await drive(register(relayer, audience, body()))).statusCode).toBe(200);
    const other = await drive(register(relayer, audience, body({ name: "Candelaria" })));
    expect(other.statusCode).toBe(409);
    expect(other.json<ErrorBody>().error.code).toBe("TERRITORY_EXISTS");
    expect(chain.seen()).toHaveLength(1);
  });
});

// ── El reenvío tras un corte ─────────────────────────────────────────────────

interface Scene {
  chain: FakeChain;
  relayer: Relayer;
  /** La petición original: la que se queda sin respuesta. */
  send: () => Promise<LightMyRequestResponse>;
}

/** Cómo llevar al primer proceso hasta cada punto de caída. Al volver, el proceso está a punto de morir. */
const CRASH_POINTS: Array<[name: string, reach: (scene: Scene) => Promise<void>]> = [
  [
    "con la tarea aceptada y nada firmado",
    async ({ chain, relayer, send }) => {
      // La primera simulación es la lectura previa; después, la cuenta para construir el sobre no llega.
      chain.onSimulate = (n) => {
        if (n === 1) chain.freezeAt = "getAccount";
      };
      lost(send());
      await flush();
      expect(relayer.jobs()).toMatchObject([{ state: "accepted" }]);
      expect(relayer.journal.attempts(1)).toEqual([]);
    },
  ],
  [
    "con el sobre firmado y anotado, sin enviar",
    async ({ chain, relayer, send }) => {
      chain.freezeAt = "send:before";
      lost(send());
      await flush();
      expect(relayer.journal.pendingAttempt()).toBeDefined();
      expect(chain.sendAttempts).toEqual([]);
    },
  ],
  [
    "con el sobre ya en la red y la respuesta perdida",
    async ({ chain, relayer, send }) => {
      chain.freezeAt = "send:after";
      lost(send());
      await flush();
      expect(relayer.journal.pendingAttempt()).toBeDefined();
      expect(chain.sendAttempts).toHaveLength(1);
    },
  ],
  [
    "con el sobre aplicado sin que el relayer lo sepa",
    async ({ chain, relayer, send }) => {
      chain.freezeAt = "poll";
      lost(send());
      await advance(8_000);
      expect(chain.registered).toHaveLength(1);
      expect(relayer.journal.pendingAttempt()).toBeDefined();
    },
  ],
  [
    "con el alta terminada y la respuesta perdida",
    async ({ relayer, send }) => {
      await drive(send());
      expect(relayer.jobs()).toMatchObject([{ state: "succeeded" }]);
    },
  ],
];

describe("el reenvío tras un corte", () => {
  it.each(CRASH_POINTS)("[TM-DUR-03] [TM-OP-02] caída %s: el mismo envío da 401; reenviado con otra firma, un solo registro y ninguna tarea huérfana", async (_crash, reach) => {
    const { chain, boot, relayer: first, audience, rejections } = await v2Relayer();
    const original = { nonce: "AAECAwQFBgcICQoLDA0ODw", now: Date.now() };

    // ── Primer proceso: llega al punto y muere ──────────────────────────────
    await reach({ chain, relayer: first, send: () => register(first, audience, body(), original) });
    first.kill();
    chain.freezeAt = undefined;
    chain.onSimulate = undefined;

    // ── Segundo proceso: misma base, memoria nueva ──────────────────────────
    const second = await boot();

    // El mismo envío, byte a byte (mismo nonce, misma firma): el nonce ya se gastó.
    const replayed = await drive(register(second, audience, body(), original));
    expect(replayed.statusCode).toBe(401);
    expect(replayed.json()).toEqual(UNAUTHORIZED);
    expect(rejections().at(-1)).toMatchObject({ reason: "replayed_nonce", keyId: REGISTRY_KEY_ID });

    // Reenviado con una firma nueva: lo que pasó con esa alta, hasta que la red lo confirma.
    let last = await drive(register(second, audience, body()));
    for (let i = 0; i < 6 && last.statusCode !== 200; i += 1) {
      // Mientras tanto, "todavía no se sabe" (TX_TIMEOUT) o "no se aplicó" (TX_EXPIRED): reintentable.
      const { error } = last.json<ErrorBody>();
      expect(["TX_TIMEOUT", "TX_EXPIRED"], error.code).toContain(error.code);
      expect(error.retryable).toBe(true);
      await advance(5_000);
      last = await drive(register(second, audience, body()));
    }
    expect(last.statusCode).toBe(200);
    const answer = last.json<{ txHash: string; ledger: number; territory: unknown }>();
    expect(answer.territory).toEqual({ id: TERRITORY, name: NAME });
    expect(chain.get(answer.txHash)).toMatchObject({ state: "applied_ok", ledger: answer.ledger });
    // Otro reenvío dice lo mismo.
    expect((await drive(register(second, audience, body()))).json()).toEqual(last.json());

    // Registrado una sola vez, sin dos sobres vivos a la vez, y sin tareas abiertas.
    await advance(40_000);
    expect(chain.violations).toEqual([]);
    expect(chain.applied()).toHaveLength(1);
    expect(chain.registered).toEqual([{ id: TERRITORY, name: NAME, hash: answer.txHash }]);
    expect(second.journal.pendingAttempt()).toBeUndefined();
    const jobs = second.jobs();
    expect(jobs.filter((job) => job.state === "succeeded")).toMatchObject([{ idempotencyKey: naturalKey(TERRITORY, NAME) }]);
    for (const job of jobs.filter((j) => j.state !== "succeeded")) {
      expect(["failed", "aborted"]).toContain(job.state);
      expect(job.idempotencyKey).toBeNull();
    }
  });

  it("pasado el plazo de la idempotencia el diario ya no lo recuerda, y el reenvío responde 409 TERRITORY_EXISTS: la señal de que ya estaba", async () => {
    const { chain, relayer, audience } = await v2Relayer({ IDEMPOTENCY_TTL_MS: "1000" });
    const first = await drive(register(relayer, audience, body()));
    expect(first.statusCode).toBe(200);
    await advance(5_000);

    const again = await drive(register(relayer, audience, body()));
    expect(again.statusCode).toBe(409);
    expect(again.json<ErrorBody>().error.code).toBe("TERRITORY_EXISTS");
    expect(chain.seen()).toHaveLength(1);
    expect(chain.registered).toHaveLength(1);
  });
});
