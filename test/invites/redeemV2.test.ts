/**
 * El canje con un despliegue de esquema 2 (R4): la credencial se emite con
 * `Governance.issue_credential(issuer, resident, territory_id)`, firmada por la
 * cuenta del operador, en lugar de con `mint_resident`. Lo demás del canje no
 * cambia: pasos, códigos, diario, reserva y liberación del código.
 *
 * Con la app y el servicio REALES sobre una base en disco y la red de mentira
 * (helpers/chain.ts), que conoce las reglas de Governance de v2: quién es la
 * autoridad emisora de un territorio, una credencial por dirección mientras la
 * tenga, y que Governance no conoce el Pool. "Hubo una emisión" se le pregunta
 * a la red.
 *
 * Con el esquema 1 el canje es el de la 0.4.0: lo prueban, sin cambiar nada,
 * test/invites/redeem.test.ts y test/adversarial/canje.test.ts.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { operatorAudience } from "../../src/operator/auth.js";
import { OPERATOR_CHANGED_MESSAGE, TERRITORY_ADMIN_MESSAGE } from "../../src/stellar/reads.js";
import { captureLogs, freshAddr, testConfig } from "../helpers/app.js";
import { type FakeChain, functionOf } from "../helpers/chain.js";
import { deploymentV2, writeDeployments } from "../helpers/deployments.js";
import { OPERATOR_ENV, issueCodes, operatorRequest } from "../helpers/operator.js";
import { type ErrorBody, type Relayer, bootRelayer, deposit, drive, fakeNetwork, flush, freshAmount, redeem } from "../helpers/relayer.js";
import { tmpDir } from "../helpers/tmp.js";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** El territorio de la demo, dado de alta en el Pool en cada escena. */
const TERRITORY = sha256("raiz/territory/la-candelaria");
/** Otro territorio, que el Pool no conoce mientras el test no lo dé de alta. */
const OTHER_TERRITORY = sha256("raiz/territory/getsemani");

/** Un relayer de esquema 2 con la llave de invitaciones de prueba, sobre una red nueva en la que el territorio de la demo existe. */
async function v2Scene(env: Record<string, string> = {}) {
  const chain = fakeNetwork();
  const deployment = deploymentV2();
  const config = testConfig({ ...OPERATOR_ENV, DEPLOYMENTS_FILE: writeDeployments(deployment.json), ...env });
  const logs = captureLogs();
  const relayer = await bootRelayer(join(tmpDir(), "relayer.db"), chain, { config, logger: logs.logger });
  chain.territories.set(TERRITORY, "La Candelaria");
  const audience = operatorAudience(config.network, config.signerAccount);
  return { chain, config, deployment, logs, relayer, audience };
}

const errorOf = (res: LightMyRequestResponse): ErrorBody["error"] => res.json<ErrorBody>().error;
const quotaUsed = (relayer: Relayer, bucket: string): number =>
  relayer.db.prepare<{ used: number | null }>("SELECT sum(count) AS used FROM quota_windows WHERE bucket = ?").get([bucket])?.used ?? 0;
/** El cupo de credenciales del día. */
const mintQuotaUsed = (relayer: Relayer): number => quotaUsed(relayer, "mint:day");
/** Los canjes rechazados que lleva contados la IP. */
const failuresCounted = (relayer: Relayer): number => quotaUsed(relayer, "redeem:ip-fail");
const auditKinds = (relayer: Relayer): string[] => relayer.state.audit.tail(1_000).map((event) => event.kind);
const errorLogs = (logs: { lines: () => Array<Record<string, unknown>> }): Array<Record<string, unknown>> =>
  logs.lines().filter((line) => Number(line["level"]) >= 50);

/** Lo que una lectura previa que rechaza el canje deja sin tocar: ningún sobre, ninguna tarea, el código libre y los dos cupos como estaban. */
function expectNothingSpent(relayer: Relayer, chain: FakeChain, inviteId: number): void {
  expect(chain.seen(), "ningún sobre").toEqual([]);
  expect(relayer.jobs(), "ninguna tarea").toEqual([]);
  expect(relayer.state.invites.get(inviteId), "el código, libre").toMatchObject({ status: "issued", residentAddress: null, jobId: null });
  expect(mintQuotaUsed(relayer), "el cupo de credenciales del día").toBe(0);
  expect(failuresCounted(relayer), "los canjes rechazados de la IP").toBe(0);
  expect(auditKinds(relayer), "ninguna reserva").not.toContain("invite.reserved");
}

describe("el canje con el esquema 2", () => {
  it("[TM-V2-22] el camino feliz: issue_credential(cuenta del operador, dirección, territorio de la invitación) en Governance; lo demás del canje no cambia", async () => {
    const { chain, config, deployment, relayer } = await v2Scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1, { territoryId: TERRITORY });
    const address = freshAddr();

    const res = await drive(redeem(relayer, code, address));
    expect(res.statusCode).toBe(200);
    const [issued, ...more] = chain.issued;
    expect(more).toEqual([]);
    const applied = chain.get(issued?.hash ?? "");
    expect(res.json()).toEqual({ ok: true, txHash: issued?.hash, ledger: applied?.ledger, territoryId: TERRITORY });
    expect(issued).toEqual({ resident: address, territoryId: TERRITORY, issuedAt: applied?.closedAt, hash: applied?.hash });
    expect(chain.credentials.get(address)).toEqual({ territoryId: TERRITORY, issuedAt: applied?.closedAt });
    // Nada de `mint_resident`: la interfaz de v2 no lo tiene.
    expect(chain.minted).toEqual([]);

    // Las lecturas previas, desde la cuenta del operador: el territorio en el Pool y la misma llamada
    // en Governance. La tercera simulación es la del envío.
    const operator = deployment.operator.publicKey();
    expect(config.signerAccount).toBe(operator);
    expect(chain.simulated.map(functionOf)).toEqual(["get_territory", "issue_credential", "issue_credential"]);
    expect(chain.simulated.map((tx) => tx.source)).toEqual([operator, operator, operator]);

    // Un solo sobre: desde la cuenta del operador (nunca la del admin), a Governance, con
    // issue_credential y exactamente esos tres argumentos.
    const [sent, ...others] = chain.seen();
    expect(others).toEqual([]);
    const envelope = sent!.envelope;
    expect(envelope.source).toBe(operator);
    expect(envelope.source).not.toBe(deployment.admin.publicKey());
    const op = envelope.operations[0];
    if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw new Error("no es una llamada a un contrato");
    const call = op.func.invokeContract;
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(config.contracts.governance);
    expect(call.functionName.toString()).toBe("issue_credential");
    expect(call.args.map((arg) => arg.toXDR("base64"))).toEqual([
      Address.fromString(operator).toScVal().toXDR("base64"),
      Address.fromString(address).toScVal().toXDR("base64"),
      xdr.ScVal.scvBytes(Buffer.from(TERRITORY, "hex")).toXDR("base64"),
    ]);

    // La invitación, la tarea, el cupo y la auditoría, como con el esquema 1. La tarea guarda
    // además el Governance al que va la emisión.
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "redeemed", residentAddress: address, txHash: issued?.hash, ledger: applied?.ledger });
    expect(relayer.jobs()).toMatchObject([
      {
        kind: "redeem-invite",
        scope: "redeem-invite",
        state: "succeeded",
        idempotencyKey: `${id}:${address}`,
        payload: JSON.stringify({ input: { address, contract: config.contracts.governance, inviteId: id } }),
      },
    ]);
    expect(mintQuotaUsed(relayer)).toBe(1);
    expect(failuresCounted(relayer)).toBe(0);
    expect(auditKinds(relayer)).toEqual(["operator_key.added", "invites.issued", "invite.reserved", "invite.redeemed"]);

    // Repetir con la misma dirección devuelve lo mismo sin tocar la red; con otra, el código ya está canjeado.
    const simulations = chain.simulations;
    expect((await drive(redeem(relayer, code, address))).json()).toEqual(res.json());
    expect(chain.simulations).toBe(simulations);
    expect(errorOf(await drive(redeem(relayer, code, freshAddr()))).code).toBe("INVITE_ALREADY_REDEEMED");
    expect(chain.issued).toHaveLength(1);
    expect(chain.violations).toEqual([]);
  });

  it("los canjes aplicados se listan desde la tabla de invitaciones con su dirección, su territorio y su transacción (lo que cruza `audit reconcile`); uno que falla no consta", async () => {
    const { chain, relayer } = await v2Scene();
    chain.territories.set(OTHER_TERRITORY, "Getsemaní");
    const first = issueCodes(relayer.state, 1, { territoryId: TERRITORY });
    const second = issueCodes(relayer.state, 1, { territoryId: OTHER_TERRITORY });
    const third = issueCodes(relayer.state, 1, { territoryId: TERRITORY });
    const [a, b, c] = [freshAddr(), freshAddr(), freshAddr()];
    expect((await drive(redeem(relayer, first.codes[0], a))).statusCode).toBe(200);
    expect((await drive(redeem(relayer, second.codes[0], b))).statusCode).toBe(200);
    // La red aplica con fallo el tercero: no hay credencial y su código vuelve a quedar libre.
    chain.behavior = "fail";
    const failed = await drive(redeem(relayer, third.codes[0], c));
    chain.behavior = "ok";
    expect(errorOf(failed).code).toBe("TX_FAILED");
    expect(chain.applied("applied_fail")).toHaveLength(1);

    const listed = relayer.state.invites
      .list({ status: "redeemed" })
      .map((invite) => ({ resident: invite.residentAddress, territoryId: invite.territoryId, txHash: invite.txHash, ledger: invite.ledger }));
    expect(listed).toEqual(
      chain.issued.map((change) => ({ resident: change.resident, territoryId: change.territoryId, txHash: change.hash, ledger: chain.get(change.hash)?.ledger })),
    );
    expect(listed.map((row) => [row.resident, row.territoryId])).toEqual([
      [a, TERRITORY],
      [b, OTHER_TERRITORY],
    ]);
    expect(relayer.state.invites.get(third.ids[0])).toMatchObject({ status: "issued", residentAddress: null, txHash: null });
  });

  it("cada canje aplicado deja en `invite.redeemed` el Governance contra el que se emitió: es lo que `audit reconcile` usa para contarlo", async () => {
    const { chain, config, relayer } = await v2Scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1, { territoryId: TERRITORY });
    const address = freshAddr();
    expect((await drive(redeem(relayer, code, address))).statusCode).toBe(200);
    const [issued] = chain.issued;

    const redeemed = relayer.state.audit.tail(1_000).filter((event) => event.kind === "invite.redeemed");
    expect(redeemed).toMatchObject([{ actor: "relayer", subject: `invite:${id}` }]);
    expect(redeemed[0]?.detail).toEqual({
      jobId: relayer.jobs()[0]?.id,
      address,
      txHash: issued?.hash,
      ledger: chain.get(issued?.hash ?? "")?.ledger,
      contract: config.contracts.governance,
    });
    expect(relayer.state.audit.verify()).toMatchObject({ ok: true });
  });
});

describe("las lecturas previas del canje con el esquema 2: rechazan sin gastar el código ni el cupo", () => {
  it("[TM-V2-22] un territorio que no existe en el Pool: 404 TERRITORY_NOT_FOUND, antes de preguntar a Governance, que no conoce el Pool", async () => {
    const { chain, relayer } = await v2Scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1, { territoryId: OTHER_TERRITORY });
    const address = freshAddr();

    const res = await drive(redeem(relayer, code, address));
    expect(res.statusCode).toBe(404);
    expect(errorOf(res)).toMatchObject({ code: "TERRITORY_NOT_FOUND", retryable: false, details: { territoryId: OTHER_TERRITORY } });
    expect(chain.simulated.map(functionOf)).toEqual(["get_territory"]);
    expectNothingSpent(relayer, chain, id);

    // Dado de alta el territorio, el mismo código canjea.
    chain.territories.set(OTHER_TERRITORY, "Getsemaní");
    expect((await drive(redeem(relayer, code, address))).statusCode).toBe(200);
    expect(chain.issued).toMatchObject([{ resident: address, territoryId: OTHER_TERRITORY }]);
  });

  it("[TM-V2-22] una dirección que ya tiene credencial, de este u otro territorio: 409 ALREADY_RESIDENT, y el código sirve para otra persona", async () => {
    const { chain, relayer } = await v2Scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1, { territoryId: TERRITORY });
    const resident = freshAddr();
    chain.credentials.set(resident, { territoryId: OTHER_TERRITORY, issuedAt: chain.now() - 86_400 });

    const res = await drive(redeem(relayer, code, resident));
    expect(res.statusCode).toBe(409);
    expect(errorOf(res)).toMatchObject({
      code: "ALREADY_RESIDENT",
      retryable: false,
      details: { contract: "governance", contractCode: 202, name: "AlreadyResident" },
    });
    expect(chain.simulated.map(functionOf)).toEqual(["get_territory", "issue_credential"]);
    expectNothingSpent(relayer, chain, id);

    const other = freshAddr();
    expect((await drive(redeem(relayer, code, other))).statusCode).toBe(200);
    expect(chain.issued.map((change) => change.resident)).toEqual([other]);
  });

  it("[TM-V2-23] un territorio con admin propio: 403 NOT_ISSUING_AUTHORITY, que dice que ahí emite su admin, y gana a ALREADY_RESIDENT como en el contrato", async () => {
    const { chain, config, logs, relayer } = await v2Scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1, { territoryId: TERRITORY });
    chain.territoryAdmins.set(TERRITORY, Keypair.random().publicKey());
    const address = freshAddr();

    const res = await drive(redeem(relayer, code, address));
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
          territoryId: TERRITORY,
          reason: "territory_admin",
        },
      },
    });
    // El territorio, la emisión y, para saber por qué no, quién es el operador de Governance.
    expect(chain.simulated.map(functionOf)).toEqual(["get_territory", "issue_credential", "config"]);
    expectNothingSpent(relayer, chain, id);
    // Que el territorio tenga admin propio no es un fallo del relayer: el log no lo trata como error.
    expect(errorLogs(logs)).toEqual([]);

    // Ya residente y en un territorio con admin propio: el contrato mira primero la autoridad, y el relayer responde eso.
    const resident = freshAddr();
    chain.credentials.set(resident, { territoryId: TERRITORY, issuedAt: chain.now() - 3_600 });
    expect(errorOf(await drive(redeem(relayer, code, resident))).code).toBe("NOT_ISSUING_AUTHORITY");

    // Sin admin propio, la autoridad vuelve a ser el operador, y el mismo código canjea.
    chain.territoryAdmins.delete(TERRITORY);
    expect((await drive(redeem(relayer, code, address))).statusCode).toBe(200);
    expect(chain.issued.map((change) => change.resident)).toEqual([address]);
  });

  it("[TM-V2-23] si el operador de Governance ya no es la cuenta del relayer: 403 NOT_ISSUING_AUTHORITY, que lo dice, y un error en el log", async () => {
    const { chain, config, logs, relayer } = await v2Scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1, { territoryId: TERRITORY });
    const newOperator = Keypair.random().publicKey();
    chain.governanceOperator = newOperator;

    const res = await drive(redeem(relayer, code, freshAddr()));
    expect(res.statusCode).toBe(403);
    expect(errorOf(res)).toMatchObject({
      code: "NOT_ISSUING_AUTHORITY",
      message: OPERATOR_CHANGED_MESSAGE,
      retryable: false,
      details: { name: "Unauthorized", territoryId: TERRITORY, reason: "operator_changed" },
    });
    expectNothingSpent(relayer, chain, id);
    const errors = errorLogs(logs);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ contractId: config.contracts.governance, signerAccount: config.signerAccount, operator: newOperator });
  });
});

describe("el paso 7 con el esquema 2", () => {
  it("[TM-INV-02] un código revocado mientras su canje espera turno en la cola no llega a emitir la credencial: el sobre de issue_credential se descarta sin salir", async () => {
    // El depósito en la bóveda solo ocupa la cola: se encienden sus rutas por si el despliegue las trae apagadas.
    const { chain, relayer, audience, logs } = await v2Scene({ VAULT_ENDPOINTS_ENABLED: "true" });
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1, { territoryId: TERRITORY });
    const address = freshAddr();

    // Otra operación ocupa la cola: su llamada al RPC tarda en volver.
    chain.freezeAt = "getAccount";
    const slow = deposit(relayer, undefined, freshAmount());
    await flush();
    expect(chain.frozen).toBe(true);

    // El canje pasa sus lecturas previas, reserva su código y espera turno. No ha firmado nada.
    const original = redeem(relayer, code, address);
    await flush();
    expect(relayer.jobs()).toMatchObject([
      { kind: "vault-deposit", state: "accepted" },
      { kind: "redeem-invite", state: "accepted" },
    ]);
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "reserved", residentAddress: address });

    // El operador revoca ese código.
    const revoked = await operatorRequest(relayer.app, "POST", "/v1/operator/invites/revoke", { ids: [id] }, { audience });
    expect(revoked.json()).toEqual({ ok: true, revoked: 0, inFlight: 1, unchanged: [] });

    // La cola avanza y al canje le llega su turno: firma issue_credential, se relee la invitación y el sobre no sale.
    chain.release();
    const [, res] = await drive(Promise.all([slow, original]));
    expect(res.statusCode).toBe(410);
    expect(errorOf(res).code).toBe("INVITE_REVOKED");
    expect(chain.simulated.map(functionOf)).toEqual(["get_territory", "issue_credential", "deposit_idle_to_vault", "issue_credential"]);
    expect(chain.seen().map((tx) => tx.credential)).toEqual([undefined]);
    expect(chain.issued).toEqual([]);
    expect(chain.credentials.has(address)).toBe(false);
    expect(relayer.journal.attempts(2)).toEqual([]);
    expect(relayer.jobs()).toMatchObject([
      { kind: "vault-deposit", state: "succeeded" },
      { kind: "redeem-invite", state: "failed", idempotencyKey: null },
    ]);
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "revoked", residentAddress: null, jobId: null });
    const halted = logs.lines().filter((line) => String(line["msg"]).startsWith("canje detenido"));
    expect(halted).toMatchObject([{ jobId: 2, inviteId: id, code: "INVITE_REVOKED" }]);
    expect(chain.get(String(halted[0]?.["txHash"]))).toBeUndefined();
    expect(chain.violations).toEqual([]);
  });
});
