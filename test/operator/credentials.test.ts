/**
 * `POST /v1/operator/credentials/revoke` (R4): la revocación de una credencial
 * de residente de v2, firmada por el operador con una llave de propósito
 * `credentials`.
 *
 * Con el relayer y el servicio REALES (helpers/relayer.ts) sobre la red de
 * mentira, que conoce las reglas de Governance de v2: quién es la autoridad
 * emisora del territorio de una credencial y que solo se revoca la que existe
 * (helpers/chain.ts). Así se ve todo el camino: la firma, las lecturas previas,
 * el diario de tareas, el sobre que sale, lo que queda en la auditoría y el
 * listado de revocaciones aplicadas que sale de la base (para `audit
 * reconcile`), también cuando la tarea la cierra la recuperación tras un corte.
 *
 * La firma en sí se prueba en test/operator/auth.test.ts; el canje con el
 * esquema 2, en test/invites/redeemV2.test.ts.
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
import { OPERATOR_CHANGED_MESSAGE, TERRITORY_ADMIN_MESSAGE } from "../../src/stellar/reads.js";
import { captureLogs, freshAddr, makeApp, testConfig } from "../helpers/app.js";
import { type FakeChain, functionOf } from "../helpers/chain.js";
import { freshDatabase } from "../helpers/db.js";
import { deploymentV2, writeDeployments } from "../helpers/deployments.js";
import { KEY_ID, type SignedRequestOptions, VECTOR_KEYPAIR, issueCodes, operatorKey, operatorRequest } from "../helpers/operator.js";
import { type ErrorBody, type Relayer, advance, bootRelayer, drive, fakeNetwork, flush, redeem } from "../helpers/relayer.js";
import { tmpDir } from "../helpers/tmp.js";

const ROUTE = "/v1/operator/credentials/revoke";
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const TERRITORY = sha256("raiz/territory/la-candelaria");
const OTHER_TERRITORY = sha256("raiz/territory/getsemani");

/** Las llaves de estos tests (solo de prueba), cada una con su propósito. */
const CREDENTIALS_KEYPAIR = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 0x43));
const CREDENTIALS_KEY_ID = "op-credenciales-2026-12";
const REGISTRY_KEYPAIR = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 0x52));
const REGISTRY_KEY_ID = "op-registro-2026-12";
const RETIRED_KEYPAIR = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 0x72));
const RETIRED_KEY_ID = "op-credenciales-2026-06";
/** `OPERATOR_KEYS`: la de invitaciones (`op-2026-12`), la de registro, la de credenciales y una de credenciales retirada. */
const KEYS_ENV = {
  OPERATOR_KEYS: JSON.stringify([
    operatorKey(),
    { id: REGISTRY_KEY_ID, publicKey: REGISTRY_KEYPAIR.publicKey(), purpose: "registry", status: "active" },
    { id: CREDENTIALS_KEY_ID, publicKey: CREDENTIALS_KEYPAIR.publicKey(), purpose: "credentials", status: "active" },
    { id: RETIRED_KEY_ID, publicKey: RETIRED_KEYPAIR.publicKey(), purpose: "credentials", status: "retired" },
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

/** Una dirección nueva con una credencial que ya estaba en Governance: del territorio de la demo, emitida ayer. */
function resident(chain: FakeChain, territoryId: string = TERRITORY): { address: string; issuedAt: number } {
  const address = freshAddr();
  const issuedAt = chain.now() - 86_400;
  chain.credentials.set(address, { territoryId, issuedAt });
  return { address, issuedAt };
}

/** La revocación, firmada con la llave de credenciales (o con lo que diga `over`). No espera: devuelve la promesa. */
function revoke(relayer: Relayer, audience: string, payload: unknown, over: Partial<SignedRequestOptions> = {}): Promise<LightMyRequestResponse> {
  return operatorRequest(relayer.app, "POST", ROUTE, payload, { audience, keypair: CREDENTIALS_KEYPAIR, keyId: CREDENTIALS_KEY_ID, ...over });
}

const errorOf = (res: LightMyRequestResponse): ErrorBody["error"] => res.json<ErrorBody>().error;
const auditOf = (relayer: Relayer, kind: string) => relayer.state.audit.tail(1_000).filter((event) => event.kind === kind);
const errorLogs = (logs: { lines: () => Array<Record<string, unknown>> }): Array<Record<string, unknown>> =>
  logs.lines().filter((line) => Number(line["level"]) >= 50);

const lost = (request: Promise<unknown>): void => {
  request.catch(() => undefined);
};

/** Lo que una revocación rechazada antes de firmar deja sin tocar: ningún sobre, ninguna tarea, ningún evento de revocación, la credencial donde estaba. */
function expectNothingSigned(relayer: Relayer, chain: FakeChain): void {
  expect(chain.seen(), "ningún sobre").toEqual([]);
  expect(relayer.jobs(), "ninguna tarea").toEqual([]);
  expect(auditOf(relayer, "credential.revocation_accepted"), "ninguna revocación aceptada").toEqual([]);
  expect(chain.revoked, "nada revocado").toEqual([]);
}

describe("quién puede revocar una credencial", () => {
  it("[TM-V2-21] sin firma, con la llave de invitaciones o la de registro, con una retirada o con una que no consta: 401, sin leer la cadena ni registrar nada", async () => {
    const { chain, relayer, audience, rejections } = await v2Relayer();
    const { address } = resident(chain);
    const body = { resident: address };
    const attempts: Array<[string, () => Promise<LightMyRequestResponse>, string]> = [
      ["sin cabeceras", () => relayer.app.inject({ method: "POST", url: ROUTE, payload: body }), "missing_headers"],
      ["sin la firma", () => revoke(relayer, audience, body, { omit: [OPERATOR_HEADERS.signature] }), "missing_headers"],
      ["con la llave de invitaciones", () => revoke(relayer, audience, body, { keypair: VECTOR_KEYPAIR, keyId: KEY_ID }), "wrong_purpose"],
      ["con la llave de registro", () => revoke(relayer, audience, body, { keypair: REGISTRY_KEYPAIR, keyId: REGISTRY_KEY_ID }), "wrong_purpose"],
      ["con una llave de credenciales retirada", () => revoke(relayer, audience, body, { keypair: RETIRED_KEYPAIR, keyId: RETIRED_KEY_ID }), "retired_key"],
      ["con una llave que no consta", () => revoke(relayer, audience, body, { keypair: Keypair.random(), keyId: "op-de-otro" }), "unknown_key"],
      ["con otra clave bajo el id de credenciales", () => revoke(relayer, audience, body, { keypair: Keypair.random() }), "bad_signature"],
      ["firmada para otra ruta", () => revoke(relayer, audience, body, { signed: { path: "/v1/operator/territories" } }), "bad_signature"],
      ["firmada para otro residente", () => revoke(relayer, audience, body, { signed: { body: JSON.stringify({ resident: freshAddr() }) } }), "bad_signature"],
    ];
    for (const [what, send, reason] of attempts) {
      const res = await drive(send());
      expect(res.statusCode, what).toBe(401);
      expect(res.json(), what).toEqual(UNAUTHORIZED);
      expect(rejections().at(-1), what).toMatchObject({ reason });
    }
    // El rechazo se audita como en las demás rutas del operador: solo si nombra una llave que consta.
    const audited = auditOf(relayer, "operator.rejected");
    expect(audited.map((event) => [event.subject, event.detail["reason"], event.detail["route"]])).toEqual([
      [`key:${KEY_ID}`, "wrong_purpose", ROUTE],
      [`key:${REGISTRY_KEY_ID}`, "wrong_purpose", ROUTE],
      [`key:${RETIRED_KEY_ID}`, "retired_key", ROUTE],
      [`key:${CREDENTIALS_KEY_ID}`, "bad_signature", ROUTE],
      [`key:${CREDENTIALS_KEY_ID}`, "bad_signature", ROUTE],
      [`key:${CREDENTIALS_KEY_ID}`, "bad_signature", ROUTE],
    ]);
    // Nadie leyó la cadena, ni firmó, ni quedó ninguna tarea; la credencial sigue.
    expect(chain.simulations).toBe(0);
    expectNothingSigned(relayer, chain);
    expect(chain.credentials.has(address)).toBe(true);
    // Con la llave de credenciales, sí.
    expect((await drive(revoke(relayer, audience, body))).statusCode).toBe(200);
    expect(chain.credentials.has(address)).toBe(false);
  });

  it("y al revés: la llave de credenciales no sirve para las rutas de invitaciones ni para el alta de territorios", async () => {
    const { relayer, audience, rejections } = await v2Relayer();
    const issue = { territoryId: TERRITORY, expiresAt: Math.floor(Date.now() / 1000) + 86_400, codeHashes: ["ab".repeat(32)] };
    for (const [method, url, payload] of [
      ["POST", "/v1/operator/invites", issue],
      ["GET", "/v1/operator/invites", undefined],
      ["POST", "/v1/operator/invites/revoke", { all: true }],
      ["POST", "/v1/operator/territories", { territoryId: TERRITORY, name: "La Candelaria" }],
    ] as const) {
      const res = await drive(operatorRequest(relayer.app, method, url, payload, { audience, keypair: CREDENTIALS_KEYPAIR, keyId: CREDENTIALS_KEY_ID }));
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      expect(rejections().at(-1), `${method} ${url}`).toMatchObject({ reason: "wrong_purpose", keyId: CREDENTIALS_KEY_ID });
    }
    expect(relayer.state.invites.counts().issued).toBe(0);
    expect(relayer.jobs()).toEqual([]);
  });

  it("con el esquema 1 la ruta no existe: 404, igual que una ruta que no existe, y la firma ni se mira", async () => {
    const config = testConfig(KEYS_ENV);
    const state = sqliteState(freshDatabase());
    state.operatorKeys.sync(config.operatorKeys);
    const logs = captureLogs();
    const app = await makeApp({ config, state, logger: logs.logger });
    const audience = operatorAudience(config.network, config.signerAccount);
    expect(app.hasRoute({ method: "POST", url: ROUTE })).toBe(false);

    const body = { resident: freshAddr() };
    const signed = await operatorRequest(app, "POST", ROUTE, body, { audience, keypair: CREDENTIALS_KEYPAIR, keyId: CREDENTIALS_KEY_ID });
    const unsigned = await app.inject({ method: "POST", url: ROUTE, payload: body });
    const nowhere = await app.inject({ method: "POST", url: "/v1/operator/no-existe", payload: body });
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
    for (const doc of ["docs/api.md", "docs/operations.md", "README.md"]) {
      const text = readFileSync(new URL(`../../${doc}`, import.meta.url), "utf8");
      expect(text.includes("`POST /v1/operator/credentials/revoke`"), `${doc} nombra la ruta`).toBe(true);
    }
  });
});

describe("el cuerpo", () => {
  it("es estricto: un campo de más, sin resident, o un resident que no es una cuenta G… ni un contrato C…, dan 400 sin leer la cadena ni firmar nada", async () => {
    const { chain, relayer, audience } = await v2Relayer();
    const { address } = resident(chain);
    const bad: Array<[string, unknown]> = [
      ["un campo de más", { resident: address, territoryId: TERRITORY }],
      ["sin resident", {}],
      ["resident vacío", { resident: "" }],
      ["resident en minúsculas", { resident: address.toLowerCase() }],
      ["resident con un carácter de menos", { resident: address.slice(1) }],
      ["resident con la suma de control rota", { resident: `${address.slice(0, -1)}${address.endsWith("A") ? "B" : "A"}` }],
      ["una semilla secreta", { resident: Keypair.random().secret() }],
      ["una cuenta multiplexada (M…)", { resident: "MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAGZFQ" }],
      ["resident que no es texto", { resident: 7 }],
      ["un arreglo", [{ resident: address }]],
      ["JSON roto", '{"resident":'],
    ];
    for (const [what, payload] of bad) {
      const res = await drive(revoke(relayer, audience, payload));
      expect(res.statusCode, what).toBe(400);
      expect(errorOf(res).code, what).toBe("VALIDATION_ERROR");
    }
    expect(chain.simulations).toBe(0);
    expectNothingSigned(relayer, chain);
  });
});

describe("las lecturas previas de la revocación: rechazan sin firmar nada", () => {
  it("una dirección sin credencial: 404 NOT_A_RESIDENT, con una sola lectura (get_credential)", async () => {
    const { chain, relayer, audience } = await v2Relayer();
    const address = freshAddr();
    const res = await drive(revoke(relayer, audience, { resident: address }));
    expect(res.statusCode).toBe(404);
    expect(errorOf(res)).toMatchObject({ code: "NOT_A_RESIDENT", retryable: false, details: { resident: address } });
    expect(chain.simulated.map(functionOf)).toEqual(["get_credential"]);
    expectNothingSigned(relayer, chain);
  });

  it("[TM-V2-23] la credencial de un territorio con admin propio: 403 NOT_ISSUING_AUTHORITY, que dice que ahí revoca su admin; sin firmar nada ni error en el log", async () => {
    const { chain, config, logs, relayer, audience } = await v2Relayer();
    const { address } = resident(chain, OTHER_TERRITORY);
    chain.territoryAdmins.set(OTHER_TERRITORY, Keypair.random().publicKey());

    const res = await drive(revoke(relayer, audience, { resident: address }));
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({
      ok: false,
      error: {
        code: "NOT_ISSUING_AUTHORITY",
        message: TERRITORY_ADMIN_MESSAGE,
        retryable: false,
        details: {
          contract: "governance",
          contractCode: 201,
          contractId: config.contracts.governance,
          name: "Unauthorized",
          territoryId: OTHER_TERRITORY,
          reason: "territory_admin",
        },
      },
    });
    expect(chain.simulated.map(functionOf)).toEqual(["get_credential", "revoke_credential", "config"]);
    expectNothingSigned(relayer, chain);
    expect(chain.credentials.has(address)).toBe(true);
    expect(errorLogs(logs)).toEqual([]);
  });

  it("[TM-V2-23] si el operador de Governance ya no es la cuenta del relayer: 403 NOT_ISSUING_AUTHORITY, que lo dice, y un error en el log", async () => {
    const { chain, config, logs, relayer, audience } = await v2Relayer();
    const { address } = resident(chain);
    const newOperator = Keypair.random().publicKey();
    chain.governanceOperator = newOperator;

    const res = await drive(revoke(relayer, audience, { resident: address }));
    expect(res.statusCode).toBe(403);
    expect(errorOf(res)).toMatchObject({
      code: "NOT_ISSUING_AUTHORITY",
      message: OPERATOR_CHANGED_MESSAGE,
      details: { name: "Unauthorized", territoryId: TERRITORY, reason: "operator_changed" },
    });
    expectNothingSigned(relayer, chain);
    const errors = errorLogs(logs);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ contractId: config.contracts.governance, signerAccount: config.signerAccount, operator: newOperator });
  });
});

describe("la revocación", () => {
  it("[TM-V2-24] el camino feliz: revoke_credential(cuenta del operador, residente) en Governance, con su tarea en el diario y dos eventos en la auditoría", async () => {
    const { chain, config, relayer, audience, deployment } = await v2Relayer();
    const { address, issuedAt } = resident(chain);
    // La cabecera `idempotency-key` no la cubre la firma, y esta ruta no la lee (ni la valida).
    const res = await drive(revoke(relayer, audience, { resident: address }, { headers: { "idempotency-key": "z".repeat(80) } }));
    expect(res.statusCode).toBe(200);
    const answer = res.json<{ ok: boolean; txHash: string; ledger: number; credential: unknown }>();
    const credential = { resident: address, territoryId: TERRITORY, issuedAt };
    expect(answer).toEqual({ ok: true, txHash: answer.txHash, ledger: answer.ledger, credential });

    // Las lecturas previas, desde la cuenta del operador: la credencial y la misma llamada en Governance.
    // La tercera simulación es la del envío.
    const operator = deployment.operator.publicKey();
    expect(config.signerAccount).toBe(operator);
    expect(chain.simulated.map(functionOf)).toEqual(["get_credential", "revoke_credential", "revoke_credential"]);
    expect(chain.simulated.map((tx) => tx.source)).toEqual([operator, operator, operator]);

    // Un solo sobre: desde la cuenta del operador, a Governance, con revoke_credential y exactamente esos dos argumentos.
    const [sent, ...more] = chain.seen();
    expect(more).toEqual([]);
    expect(sent).toMatchObject({ hash: answer.txHash, state: "applied_ok", ledger: answer.ledger });
    const envelope = sent!.envelope;
    expect(envelope.source).toBe(operator);
    expect(envelope.source).not.toBe(deployment.admin.publicKey());
    const op = envelope.operations[0];
    if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw new Error("no es una llamada a un contrato");
    const call = op.func.invokeContract;
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(config.contracts.governance);
    expect(call.functionName.toString()).toBe("revoke_credential");
    expect(call.args.map((arg) => arg.toXDR("base64"))).toEqual([
      Address.fromString(operator).toScVal().toXDR("base64"),
      Address.fromString(address).toScVal().toXDR("base64"),
    ]);
    expect(chain.revoked).toEqual([{ resident: address, territoryId: TERRITORY, issuedAt, hash: answer.txHash }]);
    expect(chain.credentials.has(address)).toBe(false);

    // El diario: una tarea, con la credencial como llave, terminada con ese resultado.
    const [job, ...otherJobs] = relayer.jobs();
    expect(otherJobs).toEqual([]);
    expect(job).toMatchObject({
      kind: "revoke-credential",
      scope: "revoke-credential",
      state: "succeeded",
      idempotencyKey: `${address}:${TERRITORY}:${issuedAt}`,
    });
    // La carga lleva además el Governance contra el que se revoca: es lo que `audit reconcile` usa para contarla.
    expect(JSON.parse(job!.payload)).toEqual({ input: { ...credential, contract: config.contracts.governance } });
    expect(JSON.parse(job!.result ?? "null")).toEqual({ txHash: answer.txHash, ledger: answer.ledger });

    // La auditoría: al aceptarla, la llave, la petición, el residente, el territorio y la tarea;
    // al aplicarse, la transacción.
    const accepted = auditOf(relayer, "credential.revocation_accepted");
    expect(accepted).toMatchObject([
      { actor: `operator:${CREDENTIALS_KEY_ID}`, subject: `credential:${address}`, requestId: expect.any(String), detail: { jobId: job!.id, territoryId: TERRITORY } },
    ]);
    expect(Object.keys(accepted[0]!.detail).sort()).toEqual(["jobId", "territoryId"]);
    const applied = auditOf(relayer, "credential.revoked");
    expect(applied).toMatchObject([
      {
        actor: "relayer",
        subject: `credential:${address}`,
        requestId: null,
        detail: {
          jobId: job!.id,
          resident: address,
          territoryId: TERRITORY,
          issuedAt,
          txHash: answer.txHash,
          ledger: answer.ledger,
          contract: config.contracts.governance,
        },
      },
    ]);
    expect(applied[0]!.id).toBeGreaterThan(accepted[0]!.id);
    expect(relayer.state.audit.verify()).toMatchObject({ ok: true });

    // Y en el listado de revocaciones aplicadas.
    expect(relayer.state.revocations.listApplied()).toEqual([
      {
        auditId: applied[0]!.id,
        at: applied[0]!.at,
        jobId: job!.id,
        resident: address,
        territoryId: TERRITORY,
        issuedAt,
        txHash: answer.txHash,
        ledger: answer.ledger,
        contract: config.contracts.governance,
      },
    ]);
  });

  it("un contrato (C…) también puede tener credencial, y se revoca igual", async () => {
    const { chain, relayer, audience } = await v2Relayer();
    const contract = Address.contract(Buffer.alloc(32, 9)).toString();
    chain.credentials.set(contract, { territoryId: TERRITORY, issuedAt: chain.now() - 60 });
    const res = await drive(revoke(relayer, audience, { resident: contract }));
    expect(res.statusCode).toBe(200);
    expect(chain.revoked.map((change) => change.resident)).toEqual([contract]);
  });

  it("dos peticiones a la vez para la misma credencial, con firmas distintas: una sola tarea, un solo sobre y la misma respuesta", async () => {
    const { chain, relayer, audience } = await v2Relayer();
    const { address } = resident(chain);
    const [one, two] = await drive(Promise.all([revoke(relayer, audience, { resident: address }), revoke(relayer, audience, { resident: address })]));
    expect([one.statusCode, two.statusCode]).toEqual([200, 200]);
    expect(two.json()).toEqual(one.json());
    expect(chain.seen()).toHaveLength(1);
    expect(relayer.jobs()).toHaveLength(1);
    expect(auditOf(relayer, "credential.revocation_accepted")).toHaveLength(1);
    expect(auditOf(relayer, "credential.revoked")).toHaveLength(1);
  });

  it("repetida después de aplicarse: 404 NOT_A_RESIDENT sin firmar nada, porque la credencial ya no existe; la revocación sigue en el listado", async () => {
    const { chain, relayer, audience } = await v2Relayer();
    const { address } = resident(chain);
    const first = await drive(revoke(relayer, audience, { resident: address }));
    expect(first.statusCode).toBe(200);
    const again = await drive(revoke(relayer, audience, { resident: address }));
    expect(again.statusCode).toBe(404);
    expect(errorOf(again).code).toBe("NOT_A_RESIDENT");
    expect(chain.seen()).toHaveLength(1);
    expect(relayer.state.revocations.listApplied().map((row) => row.txHash)).toEqual([first.json<{ txHash: string }>().txHash]);
  });

  it("[TM-V2-25] revocar no toca la invitación que emitió la credencial: sigue canjeada, su código no vuelve a emitir y volver a emitir pide otro código", async () => {
    const { chain, relayer, audience } = await v2Relayer();
    chain.territories.set(TERRITORY, "La Candelaria");
    const {
      codes: [code, other],
      ids: [id, otherId],
    } = issueCodes(relayer.state, 2, { territoryId: TERRITORY });
    const address = freshAddr();

    const redeemed = await drive(redeem(relayer, code, address));
    expect(redeemed.statusCode).toBe(200);
    const canje = redeemed.json<{ txHash: string; ledger: number }>();
    const before = relayer.state.invites.get(id);
    expect(before).toMatchObject({ status: "redeemed", residentAddress: address, txHash: canje.txHash });

    const revoked = await drive(revoke(relayer, audience, { resident: address }));
    expect(revoked.statusCode).toBe(200);
    expect(chain.credentials.has(address)).toBe(false);

    // La invitación, tal cual estaba: canjeada, con la transacción de su canje.
    expect(relayer.state.invites.get(id)).toEqual(before);
    expect(auditOf(relayer, "invite.released")).toEqual([]);
    // El mismo código con la misma dirección responde por su canje y no emite otra credencial…
    const repeated = await drive(redeem(relayer, code, address));
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json()).toEqual(redeemed.json());
    expect(chain.credentials.has(address)).toBe(false);
    // …con otra dirección, ya está canjeado…
    expect(errorOf(await drive(redeem(relayer, code, freshAddr()))).code).toBe("INVITE_ALREADY_REDEEMED");
    expect(chain.issued).toHaveLength(1);
    // …y con otro código, la misma dirección vuelve a recibir credencial.
    const again = await drive(redeem(relayer, other, address));
    expect(again.statusCode).toBe(200);
    expect(chain.issued.map((change) => change.resident)).toEqual([address, address]);
    expect(chain.credentials.get(address)).toMatchObject({ territoryId: TERRITORY });
    expect(relayer.state.invites.get(otherId)).toMatchObject({ status: "redeemed", residentAddress: address });

    // Revocar la nueva es otra revocación, aunque el diario recuerde todavía la primera: otro sobre, otra tarea.
    const second = await drive(revoke(relayer, audience, { resident: address }));
    expect(second.statusCode).toBe(200);
    expect(second.json<{ txHash: string }>().txHash).not.toBe(revoked.json<{ txHash: string }>().txHash);
    expect(chain.revoked.map((change) => [change.resident, change.issuedAt])).toEqual([
      [address, chain.issued[0]?.issuedAt],
      [address, chain.issued[1]?.issuedAt],
    ]);
    expect(relayer.jobs().filter((job) => job.kind === "revoke-credential").map((job) => job.state)).toEqual(["succeeded", "succeeded"]);
  });
});

describe("el listado de revocaciones aplicadas (para `audit reconcile`)", () => {
  it("[TM-V2-24] una aplicada y una que falla: solo consta la aplicada, y sigue constando cuando el diario ya borró sus tareas", async () => {
    const { chain, relayer, audience } = await v2Relayer();
    const a = resident(chain);
    const b = resident(chain, OTHER_TERRITORY);

    const applied = await drive(revoke(relayer, audience, { resident: a.address }));
    expect(applied.statusCode).toBe(200);
    // La red aplica con fallo la segunda: la credencial sigue.
    chain.behavior = "fail";
    const failed = await drive(revoke(relayer, audience, { resident: b.address }));
    chain.behavior = "ok";
    expect(failed.statusCode).toBe(502);
    expect(errorOf(failed)).toMatchObject({ code: "TX_FAILED", retryable: false });
    expect(chain.applied("applied_fail")).toHaveLength(1);
    expect(chain.credentials.has(b.address)).toBe(true);
    // Las dos se aceptaron; solo una se aplicó.
    expect(auditOf(relayer, "credential.revocation_accepted").map((event) => event.subject)).toEqual([`credential:${a.address}`, `credential:${b.address}`]);
    expect(relayer.jobs().map((job) => [job.kind, job.state])).toEqual([
      ["revoke-credential", "succeeded"],
      ["revoke-credential", "failed"],
    ]);

    const expected = [
      {
        resident: a.address,
        territoryId: TERRITORY,
        issuedAt: a.issuedAt,
        txHash: applied.json<{ txHash: string }>().txHash,
        ledger: applied.json<{ ledger: number }>().ledger,
      },
    ];
    expect(relayer.state.revocations.listApplied()).toMatchObject(expected);
    expect(relayer.state.revocations.listApplied()).toHaveLength(1);
    expect(expected.map((row) => ({ resident: row.resident, territoryId: row.territoryId, issuedAt: row.issuedAt, hash: row.txHash }))).toEqual(chain.revoked);

    // El diario borra las tareas pasado su plazo; el listado sale de la auditoría, que no se borra.
    expect(relayer.journal.purgeExpired(Number.MAX_SAFE_INTEGER)).toBe(2);
    expect(relayer.jobs()).toEqual([]);
    expect(relayer.state.revocations.listApplied()).toMatchObject(expected);

    // Una segunda revocación aplicada sale después, y se pagina por el id de la auditoría.
    const c = resident(chain);
    expect((await drive(revoke(relayer, audience, { resident: c.address }))).statusCode).toBe(200);
    const all = relayer.state.revocations.listApplied();
    expect(all.map((row) => row.resident)).toEqual([a.address, c.address]);
    expect(relayer.state.revocations.listApplied({ limit: 1 }).map((row) => row.resident)).toEqual([a.address]);
    expect(relayer.state.revocations.listApplied({ after: all[0]!.auditId }).map((row) => row.resident)).toEqual([c.address]);
  });

  it("[TM-V2-24] si la tarea la cierra la recuperación tras un corte, la revocación aplicada también consta, una sola vez", async () => {
    const { chain, boot, relayer: first, audience } = await v2Relayer();
    const { address, issuedAt } = resident(chain);

    // El sobre se aplica y el relayer muere sin saberlo.
    chain.freezeAt = "poll";
    lost(revoke(first, audience, { resident: address }));
    await advance(8_000);
    expect(chain.revoked).toHaveLength(1);
    expect(first.journal.pendingAttempt()).toBeDefined();
    expect(auditOf(first, "credential.revoked")).toEqual([]);
    first.kill();
    chain.freezeAt = undefined;

    // El segundo proceso resuelve el sobre pendiente y cierra la tarea: el evento lo escribe el almacén, suscrito al diario.
    const second = await boot();
    for (let i = 0; i < 10 && second.jobs()[0]?.state !== "succeeded"; i += 1) await advance(5_000);
    expect(second.jobs()).toMatchObject([{ kind: "revoke-credential", state: "succeeded" }]);
    const [revocation] = chain.revoked;
    expect(second.state.revocations.listApplied()).toMatchObject([
      { resident: address, territoryId: TERRITORY, issuedAt, txHash: revocation?.hash, ledger: chain.get(revocation?.hash ?? "")?.ledger },
    ]);
    expect(auditOf(second, "credential.revoked")).toHaveLength(1);
    expect(second.state.audit.verify()).toMatchObject({ ok: true });

    // Reenviada ahora, la credencial ya no existe: 404, sin firmar nada más.
    const again = await drive(revoke(second, audience, { resident: address }));
    expect(errorOf(again).code).toBe("NOT_A_RESIDENT");
    await flush();
    expect(chain.applied()).toHaveLength(1);
    expect(auditOf(second, "credential.revoked")).toHaveLength(1);
    expect(chain.violations).toEqual([]);
  });
});
