/**
 * Suite adversarial del canje de invitaciones: TM-INV-01 a 06, 10 y 11
 * (docs/threat-model.claims.json). Sale de la revisión adversarial del E1 y se
 * queda como suite permanente. Cada test afirma lo que dice la afirmación, en
 * un borde que los tests de test/invites no recorren. Hay cuatro grupos:
 *
 *  - "bordes que la revisión encontró rotos": los casos en que la afirmación
 *    no se cumplía, ya corregidos. Su nombre lleva la etiqueta de la afirmación
 *    entre corchetes, así que cuentan en `npm run claims`.
 *  - "lo que queda como límite": lo que el relayer no impide, y los documentos
 *    dicen con estas palabras: una vez firmado el sobre, el canje no se puede
 *    cortar.
 *  - "intentos que no rompieron la afirmación": lo que se probó sin encontrar
 *    nada. Su nombre lleva el identificador sin corchetes, a propósito: no
 *    cuentan como respaldo de ninguna afirmación en el informe.
 *  - "la red de mentira": el vigilante de helpers/chain.ts que los grupos de
 *    arriba dan por bueno (`chain.violations`), probado él solo: qué apunta
 *    como dos sobres vivos a la vez y qué no.
 *
 * El montaje es el de test/invites/redeem.test.ts: la app y el servicio REALES
 * sobre una base en disco y la red de mentira de helpers/chain.ts, que recuerda
 * a quién le emitió su credencial. "Hubo una emisión" se le pregunta a la red.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import type { InjectOptions, LightMyRequestResponse } from "fastify";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { INVITE_ALPHABET, formatInviteCode } from "../../src/invites/code.js";
import type { Logger } from "../../src/logger.js";
import { operatorAudience } from "../../src/operator/auth.js";
import { BARRIO, captureLogs, freshAddr, testConfig } from "../helpers/app.js";
import type { Behavior, FakeChain, FreezePoint } from "../helpers/chain.js";
import { KEY_ID, OPERATOR_ENV, issueCodes, operatorKey, operatorRequest } from "../helpers/operator.js";
import {
  CLIENT,
  type ErrorBody,
  type Relayer,
  advance,
  bootRelayer,
  deposit,
  drive,
  fakeNetwork,
  flush,
  freshAmount,
  redeem,
} from "../helpers/relayer.js";
import { tmpDir } from "../helpers/tmp.js";

const DAY = 86_400_000;
const REVOKE = "/v1/operator/invites/revoke";

interface Scene {
  chain: FakeChain;
  config: Config;
  file: string;
  relayer: Relayer;
  /** Lo que firma el operador en cada petición a este relayer. */
  audience: string;
}

/** Una red nueva y un relayer con la llave de prueba del operador activa. */
async function scene(env: Record<string, string> = {}, logger?: Logger): Promise<Scene> {
  const chain = fakeNetwork();
  const file = join(tmpDir(), "relayer.db");
  const config = testConfig({ ...OPERATOR_ENV, ...env });
  const relayer = await bootRelayer(file, chain, logger === undefined ? { config } : { config, logger });
  return { chain, config, file, relayer, audience: operatorAudience(config.network, config.adminPublicKey) };
}

const errorOf = (res: LightMyRequestResponse): ErrorBody["error"] => (res.json() as ErrorBody).error;
/** Canjes rechazados que lleva contados la IP (todas las IP juntas). */
const failuresCounted = (relayer: Relayer): number =>
  relayer.db.prepare<{ used: number | null }>("SELECT sum(count) AS used FROM quota_windows WHERE bucket = 'redeem:ip-fail'").get()?.used ?? 0;
/** Unidades gastadas del cupo de credenciales del día. */
const mintQuotaUsed = (relayer: Relayer): number =>
  relayer.db.prepare<{ used: number | null }>("SELECT sum(count) AS used FROM quota_windows WHERE bucket = 'mint:day'").get()?.used ?? 0;
/** Lo que la auditoría guarda de una invitación, en orden: qué pasó, con qué detalle y a raíz de qué petición. */
const inviteEvents = (relayer: Relayer, id: number) =>
  relayer.state.audit
    .tail(1_000)
    .filter((event) => event.subject === `invite:${id}`)
    .map(({ kind, detail, requestId }) => ({ kind, detail, requestId }));
/** El mismo código con el último símbolo cambiado: bien formado salvo por el control. */
const withWrongCheck = (code: string): string => {
  const next = INVITE_ALPHABET.charAt((INVITE_ALPHABET.indexOf(code.charAt(code.length - 1)) + 1) % INVITE_ALPHABET.length);
  return `${code.slice(0, -1)}${next}`;
};

/**
 * Apunta el SQL de todo lo que llega a CUALQUIER base de este proceso, hasta
 * `stop()`: cada sentencia que se ejecuta (`get`, `all`, `run`), cada una que
 * se prepara y cada `exec`, que es como se abren y se cierran las transacciones
 * (src/db/tx.ts). Son todas las puertas que usa el adaptador (src/db/open.ts),
 * y van por debajo de él: no depende de qué almacén haga la consulta.
 */
function recordSql(): { executed: string[]; stop: () => void } {
  type Method = (...args: unknown[]) => unknown;
  const executed: string[] = [];
  const undo: Array<() => void> = [];
  const wrap = <K extends string>(proto: Record<K, Method>, method: K, sqlOf: (self: unknown, args: unknown[]) => string): void => {
    const original = proto[method];
    proto[method] = function (this: unknown, ...args: unknown[]): unknown {
      executed.push(sqlOf(this, args));
      return original.apply(this, args);
    };
    undo.push(() => {
      proto[method] = original;
    });
  };
  const statement = StatementSync.prototype as unknown as Record<"get" | "all" | "run", Method>;
  for (const method of ["get", "all", "run"] as const) wrap(statement, method, (self) => (self as StatementSync).sourceSQL);
  const database = DatabaseSync.prototype as unknown as Record<"exec" | "prepare", Method>;
  for (const method of ["exec", "prepare"] as const) wrap(database, method, (_self, args) => String(args[0]));
  const stop = (): void => {
    for (const restore of undo.splice(0)) restore();
  };
  onTestFinished(stop);
  return { executed, stop };
}

describe("bordes que la revisión encontró rotos, ya corregidos", () => {
  it("[TM-INV-02] un código revocado cuando su canje todavía no ha firmado nada no llega a emitir la credencial", async () => {
    const logs = captureLogs("warn");
    const { chain, relayer, audience } = await scene({}, logs.logger);
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1);
    const address = freshAddr();

    // Otra operación ocupa la cola: su llamada al RPC tarda en volver.
    chain.freezeAt = "getAccount";
    const slow = deposit(relayer, undefined, freshAmount());
    await flush();
    expect(chain.frozen).toBe(true);

    // El canje pasa la lectura previa, reserva su código y espera turno. No ha firmado nada.
    const original = redeem(relayer, code, address);
    await flush();
    expect(relayer.jobs()).toMatchObject([
      { kind: "vault-deposit", state: "accepted" },
      { kind: "redeem-invite", state: "accepted" },
    ]);
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "reserved", residentAddress: address, revokedAt: null });

    // El operador revoca ese código por su API firmada.
    await advance(5_000);
    const revoked = await operatorRequest(relayer.app, "POST", REVOKE, { ids: [id] }, { audience });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toEqual({ ok: true, revoked: 0, inFlight: 1, unchanged: [] });

    // Medio minuto después sigue sin existir ningún sobre de ese canje: ni firmado ni en la red.
    await advance(30_000);
    expect(relayer.journal.attempts(2)).toEqual([]);
    expect(chain.seen()).toEqual([]);
    // Para cualquier otra dirección el código ya consta como revocado…
    const other = await redeem(relayer, code, freshAddr());
    expect(other.statusCode).toBe(410);
    expect(errorOf(other).code).toBe("INVITE_REVOKED");
    // …y llega otra petición con ese código, de la dirección que tenía el canje en curso.
    const late = redeem(relayer, code, address);
    await flush();

    // El RPC contesta, la cola avanza y al canje le llega su turno.
    chain.release();
    const [, first, second] = await drive(Promise.all([slow, original, late]));

    expect.soft(second.statusCode, "la petición que llegó después de la revocación").toBe(410);
    expect.soft(first.statusCode, "el canje que esperaba turno cuando se revocó").not.toBe(200);
    expect.soft(chain.minted.map((mint) => mint.address), "credenciales emitidas después de revocar").toEqual([]);
    expect.soft(relayer.state.invites.get(id)?.status, "cómo quedó la invitación").toBe("revoked");

    // Cómo se detuvo: las dos peticiones reciben el rechazo de un código revocado, y del canje no quedó
    // ningún sobre, ni en el diario ni en la red. El único que vio la red es el de la otra operación.
    for (const res of [first, second]) {
      expect(res.statusCode).toBe(410);
      expect(errorOf(res).code).toBe("INVITE_REVOKED");
    }
    expect(relayer.jobs()).toMatchObject([
      { kind: "vault-deposit", state: "succeeded" },
      { kind: "redeem-invite", state: "failed", idempotencyKey: null },
    ]);
    expect(relayer.journal.attempts(2)).toEqual([]);
    expect(chain.seen().map((tx) => tx.mint)).toEqual([undefined]);
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "revoked", jobId: null, residentAddress: null, revokedBy: KEY_ID });
    expect(chain.violations).toEqual([]);
    // El sobre llegó a firmarse en memoria, y ahí se quedó: el log dice que se descartó, y la red no conoce su hash.
    const halted = logs.lines().filter((line) => String(line["msg"]).startsWith("canje detenido"));
    expect(halted).toMatchObject([{ jobId: 2, inviteId: id, code: "INVITE_REVOKED" }]);
    const discarded = String(halted[0]?.["txHash"]);
    expect(discarded).toMatch(/^[0-9a-f]{64}$/);
    expect(chain.get(discarded)).toBeUndefined();

    // Lo que quedó en la auditoría de esa invitación: la reserva, el rechazo de la otra dirección, el
    // cierre de la tarea con la invitación ya revocada y un rechazo por cada petición que esperaba.
    const events = inviteEvents(relayer, id);
    expect(events.map(({ kind, detail }) => ({ kind, detail }))).toEqual([
      { kind: "invite.reserved", detail: { jobId: 2 } },
      { kind: "invite.rejected", detail: { reason: "INVITE_REVOKED" } },
      { kind: "invite.released", detail: { jobId: 2, reason: "INVITE_REVOKED", to: "revoked" } },
      { kind: "invite.rejected", detail: { reason: "INVITE_REVOKED" } },
      { kind: "invite.rejected", detail: { reason: "INVITE_REVOKED" } },
    ]);
    // Ningún rechazo está repetido: cada uno es de una petición distinta.
    const rejections = events.filter((event) => event.kind === "invite.rejected").map((event) => event.requestId);
    expect(new Set(rejections).size).toBe(3);
    expect(rejections).not.toContain(null);
    // Los cupos: un canje rechazado por cada una de esas tres peticiones, como cualquier rechazo por el
    // estado del código. La unidad del cupo del día que el canje consumió al aceptarse no se devuelve,
    // como la de cualquier tarea aceptada que termina sin aplicarse.
    expect(failuresCounted(relayer)).toBe(3);
    expect(mintQuotaUsed(relayer)).toBe(1);
  });

  it("[TM-INV-02] revocado con el sobre del canje firmado y sin salir: tras reiniciar, el relayer no lo manda y, cuando caduca, el código queda revocado", async () => {
    const { chain, config, file, relayer: first, audience } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(first.state, 1);
    const address = freshAddr();

    // El relayer firma el sobre del canje y se queda colgado antes de que salga: la red no lo ha visto.
    chain.freezeAt = "send:before";
    redeem(first, code, address).catch(() => undefined);
    await flush();
    const pending = first.journal.pendingAttempt();
    expect(pending).toBeDefined();

    // El operador revoca. Con el sobre ya firmado la invitación solo queda marcada.
    const revoked = await operatorRequest(first.app, "POST", REVOKE, { ids: [id] }, { audience });
    expect(revoked.json()).toEqual({ ok: true, revoked: 0, inFlight: 1, unchanged: [] });
    expect(first.state.invites.get(id)).toMatchObject({ status: "reserved", residentAddress: address, revokedBy: KEY_ID });

    // El proceso muere ahí y arranca otro, que hereda el sobre sin resultado.
    first.kill();
    chain.freezeAt = undefined;
    const second = await bootRelayer(file, chain, { config });
    expect(second.recovery.pending?.txHash).toBe(pending?.txHash);

    // Sin que nadie pida nada: no lo manda.
    await advance(10_000);
    expect(chain.sendAttempts).toEqual([]);

    // La dirección del canje vuelve a pedirlo: espera a que el sobre caduque y recibe el rechazo.
    const res = await drive(redeem(second, code, address));
    expect(res.statusCode).toBe(410);
    expect(errorOf(res).code).toBe("INVITE_REVOKED");
    expect(second.jobs()).toMatchObject([{ kind: "redeem-invite", state: "failed", idempotencyKey: null }]);
    expect(JSON.parse(second.jobs()[0]?.error ?? "null")).toMatchObject({ code: "TX_EXPIRED", details: { txHash: pending?.txHash } });
    expect(second.state.invites.get(id)).toMatchObject({ status: "revoked", jobId: null, residentAddress: null });

    await advance(60_000);
    expect(chain.seen()).toEqual([]);
    expect(chain.minted).toEqual([]);
  });

  it("[TM-INV-02] revocado con el sobre firmado y perdido por el camino: el relayer deja de reenviarlo por su cuenta y, cuando caduca, el código queda revocado", async () => {
    const { chain, relayer, audience } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1);
    const address = freshAddr();

    // La red no recibe nada: cada envío falla como un corte. El canje se rinde con su sobre en vuelo.
    chain.behavior = "never";
    const first = await drive(redeem(relayer, code, address));
    expect(first.statusCode).toBe(503);
    expect(errorOf(first).code).toBe("TX_TIMEOUT");
    const pending = relayer.journal.pendingAttempt();
    expect(pending).toBeDefined();
    expect(chain.get(pending?.txHash ?? "")?.state).toBe("lost");

    // El operador revoca, y justo después la red vuelve a recibir.
    const revoked = await operatorRequest(relayer.app, "POST", REVOKE, { ids: [id] }, { audience });
    expect(revoked.json()).toEqual({ ok: true, revoked: 0, inFlight: 1, unchanged: [] });
    const sentUntilRevoked = chain.sendAttempts.length;
    expect(sentUntilRevoked).toBeGreaterThan(0);
    chain.behavior = "ok";

    // La recuperación sigue preguntando por el sobre, pero ya no lo manda: caduca sin aplicarse.
    for (let i = 0; i < 120 && relayer.state.invites.get(id)?.status === "reserved"; i += 1) await advance(1_000);
    expect(chain.sendAttempts.length).toBe(sentUntilRevoked);
    expect(chain.get(pending?.txHash ?? "")?.state).toBe("lost");
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "revoked", jobId: null, residentAddress: null });
    expect(relayer.state.audit.tail(1)[0]).toMatchObject({ kind: "invite.released", detail: { reason: "TX_EXPIRED", to: "revoked" } });

    const retry = await drive(redeem(relayer, code, address));
    expect(retry.statusCode).toBe(410);
    expect(errorOf(retry).code).toBe("INVITE_REVOKED");
    await advance(60_000);
    expect(chain.sendAttempts.length).toBe(sentUntilRevoked);
    expect(chain.minted).toEqual([]);
  });

  it("[TM-INV-10] tras reiniciar con la llave retirada, el relayer no emite la credencial de un canje de esa llave que quedó firmado y sin salir", async () => {
    const { chain, file, relayer: first } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(first.state, 1);
    const address = freshAddr();

    // El relayer firma el sobre del canje y muere antes de que salga: la red no lo ha visto.
    chain.freezeAt = "send:before";
    redeem(first, code, address).catch(() => undefined);
    await flush();
    expect(first.journal.pendingAttempt()).toBeDefined();
    expect(first.state.invites.get(id)?.status).toBe("reserved");
    first.kill();
    chain.freezeAt = undefined;
    expect(chain.seen()).toEqual([]);

    // El procedimiento de llave comprometida (docs/operations.md): la llave pasa a "retired" y se reinicia.
    const retired = testConfig({ OPERATOR_KEYS: JSON.stringify([operatorKey({ status: "retired" })]) });
    const second = await bootRelayer(file, chain, { config: retired });
    expect(second.state.operatorKeys.get(KEY_ID)?.status).toBe("retired");
    expect(chain.seen()).toEqual([]);

    // Sin que nadie pida nada: diez segundos con la llave ya retirada.
    await advance(10_000);
    expect.soft(chain.sendAttempts.length, "sobres que el proceso nuevo mandó a la red por su cuenta").toBe(0);
    expect.soft(chain.minted.map((mint) => mint.address), "credenciales emitidas con la llave ya retirada").toEqual([]);

    // Y llega una petición con ese código.
    const res = await drive(redeem(second, code, address));
    await advance(60_000);
    expect.soft(res.statusCode, "la petición que llegó con la llave ya retirada").toBe(410);
    expect.soft(second.state.invites.get(id)?.status, "cómo quedó la invitación").not.toBe("redeemed");

    // Cómo terminó: el proceso nuevo solo preguntó por el sobre. Cuando caducó cerró la tarea, el código
    // volvió a quedar libre, y de una llave retirada ya no se canjea: eso es lo que recibió la petición.
    expect(errorOf(res).code).toBe("INVITE_ISSUER_RETIRED");
    expect(second.jobs()).toMatchObject([{ kind: "redeem-invite", state: "failed", idempotencyKey: null }]);
    expect(JSON.parse(second.jobs()[0]?.error ?? "null")).toMatchObject({ code: "TX_EXPIRED" });
    expect(second.state.invites.get(id)).toMatchObject({ status: "issued", issuerActive: false, jobId: null, residentAddress: null });
    expect(chain.seen()).toEqual([]);
    expect(chain.minted).toEqual([]);
  });

  it("[TM-INV-04] un código mal formado se rechaza sin ejecutar ninguna sentencia contra la base, una vez leída la sal del día", async () => {
    const { relayer } = await scene();
    const {
      codes: [code],
    } = issueCodes(relayer.state, 1);
    const typo = withWrongCheck(code);
    // La primera petición tras arrancar y la primera de cada día UTC leen de la base la sal del seudónimo de
    // la IP, sea cual sea el código: por eso la afirmación dice «sin buscarlo», no «sin consultar la base».
    // Esta la deja en memoria; lo que sigue ya no la lee.
    expect((await redeem(relayer, typo, freshAddr())).statusCode).toBe(400);

    const sql = recordSql();
    const res = await redeem(relayer, typo, freshAddr());
    sql.stop();

    expect(res.statusCode).toBe(400);
    expect(errorOf(res).code).toBe("INVITE_MALFORMED");
    expect(sql.executed).toEqual([]);

    // Control: el registro ve lo que hace un código bien formado, que sí se busca y abre transacciones.
    const lookup = recordSql();
    expect((await drive(redeem(relayer, code, freshAddr()))).statusCode).toBe(200);
    lookup.stop();
    expect(lookup.executed.some((statement) => statement.includes("FROM invites"))).toBe(true);
    expect(lookup.executed).toContain("BEGIN IMMEDIATE");
  });
});

describe("lo que queda como límite: una vez firmado el sobre, el canje no se puede cortar", () => {
  it("revocado con el sobre ya en la red: la revocación solo marca la invitación; si la red aplica el sobre, la credencial se emite y el código queda canjeado", async () => {
    const { chain, relayer, audience } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1);
    const address = freshAddr();

    // La red ya tiene el sobre; al relayer todavía no le ha vuelto la respuesta del envío.
    chain.freezeAt = "send:after";
    const original = redeem(relayer, code, address);
    await flush();
    expect(chain.seen()).toMatchObject([{ state: "waiting", mint: { address } }]);

    const revoked = await operatorRequest(relayer.app, "POST", REVOKE, { ids: [id] }, { audience });
    expect(revoked.json()).toEqual({ ok: true, revoked: 0, inFlight: 1, unchanged: [] });
    // Para cualquier otra dirección ya consta como revocado.
    const other = await redeem(relayer, code, freshAddr());
    expect(other.statusCode).toBe(410);
    expect(errorOf(other).code).toBe("INVITE_REVOKED");

    chain.release();
    const res = await drive(original);
    expect(res.statusCode).toBe(200);
    expect(chain.minted).toMatchObject([{ address }]);
    // Queda canjeada, y con la marca de quién la revocó y cuándo.
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "redeemed", residentAddress: address, revokedBy: KEY_ID });
    expect(relayer.state.invites.get(id)?.revokedAt).not.toBeNull();
    expect(chain.violations).toEqual([]);
  });

  it("revocado con el sobre ya en la red, y la red lo deja caducar: el relayer no firma otro, el código queda revocado y el reintento se rechaza", async () => {
    const { chain, relayer, audience } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1);
    const address = freshAddr();

    // La red recibe el sobre y no lo incluye nunca.
    chain.behavior = "expire";
    const original = redeem(relayer, code, address);
    await flush();
    expect(chain.seen()).toMatchObject([{ state: "waiting", mint: { address } }]);

    const revoked = await operatorRequest(relayer.app, "POST", REVOKE, { ids: [id] }, { audience });
    expect(revoked.json()).toEqual({ ok: true, revoked: 0, inFlight: 1, unchanged: [] });

    // La petición que esperaba se rinde sin poder decir qué pasó con su sobre: sigue en vuelo.
    const res = await drive(original);
    expect(res.statusCode).toBe(503);
    expect(errorOf(res)).toMatchObject({ code: "TX_TIMEOUT", retryable: true });
    // Con la prueba de que caducó, la tarea se cierra y el código queda revocado. Nadie firmó otro sobre.
    for (let i = 0; i < 120 && relayer.state.invites.get(id)?.status === "reserved"; i += 1) await advance(1_000);
    expect(relayer.jobs()).toMatchObject([{ kind: "redeem-invite", state: "failed", idempotencyKey: null }]);
    expect(JSON.parse(relayer.jobs()[0]?.error ?? "null")).toMatchObject({ code: "TX_EXPIRED" });
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "revoked", jobId: null, residentAddress: null });
    expect(chain.seen()).toMatchObject([{ state: "dropped", mint: { address } }]);

    // El reintento de la misma dirección ya no espera nada: recibe el rechazo, y cuenta como tal.
    const retry = await drive(redeem(relayer, code, address));
    expect(retry.statusCode).toBe(410);
    expect(errorOf(retry).code).toBe("INVITE_REVOKED");
    await advance(60_000);
    expect(chain.seen()).toHaveLength(1);
    expect(inviteEvents(relayer, id).map(({ kind, detail }) => ({ kind, detail }))).toEqual([
      { kind: "invite.reserved", detail: { jobId: 1 } },
      { kind: "invite.released", detail: { jobId: 1, reason: "TX_EXPIRED", to: "revoked" } },
      { kind: "invite.rejected", detail: { reason: "INVITE_REVOKED" } },
    ]);
    expect(failuresCounted(relayer)).toBe(1);
    expect(chain.minted).toEqual([]);
    expect(chain.violations).toEqual([]);
  });

  it("llave retirada con el sobre del canje ya en la red: tras reiniciar el relayer no lo reenvía, pero si la red lo aplica el canje queda hecho", async () => {
    const { chain, file, relayer: first } = await scene();
    const {
      codes: [code, idle],
      ids: [id],
    } = issueCodes(first.state, 2);
    const address = freshAddr();

    // El sobre llega a la red y el relayer muere sin saber qué pasó con él.
    chain.freezeAt = "send:after";
    redeem(first, code, address).catch(() => undefined);
    await flush();
    expect(chain.seen()).toMatchObject([{ state: "waiting", mint: { address } }]);
    first.kill();
    chain.freezeAt = undefined;

    const retired = testConfig({ OPERATOR_KEYS: JSON.stringify([operatorKey({ status: "retired" })]) });
    const second = await bootRelayer(file, chain, { config: retired });
    await advance(10_000);
    // El proceso nuevo no lo manda otra vez: el único envío es el del proceso anterior.
    expect(chain.sendAttempts).toHaveLength(1);
    // Pero el sobre ya estaba en la red, y la red lo aplica.
    expect(chain.minted).toMatchObject([{ address }]);

    const res = await drive(redeem(second, code, address));
    expect(res.statusCode).toBe(200);
    expect(second.state.invites.get(id)).toMatchObject({ status: "redeemed", residentAddress: address, issuerActive: false });
    // Lo que no tenía un sobre firmado ya no se canjea.
    const rest = await drive(redeem(second, idle, freshAddr()));
    expect(rest.statusCode).toBe(410);
    expect(errorOf(rest).code).toBe("INVITE_ISSUER_RETIRED");
    expect(chain.minted).toHaveLength(1);
  });

  it("los documentos lo dicen con esas palabras: la guía de operación, la referencia de la API y los límites del modelo de amenazas", () => {
    /** El documento con los saltos de línea plegados: la frase puede caer partida entre dos renglones. */
    const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8").replace(/\s+/g, " ");
    const WORDS = "na vez firmado el sobre, el canje no se puede cortar";
    expect(read("docs/operations.md")).toContain(WORDS);
    expect(read("docs/api.md")).toContain(WORDS);
    const model = read("docs/threat-model.md");
    const limits = model.slice(model.indexOf("## Límites"), model.indexOf("## Afirmaciones"));
    expect(limits).toContain(WORDS);
  });
});

/** Generador con semilla (mulberry32): el mismo número da siempre el mismo tráfico. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Semillas del tráfico al azar: 1…12. Con `CANJE_FUZZ_SEEDS=300` se prueban más. */
const FUZZ_SEEDS = Array.from({ length: Number(process.env["CANJE_FUZZ_SEEDS"] ?? 12) }, (_, i) => i + 1);

describe("intentos que no rompieron la afirmación", () => {
  // ─── Una sola emisión, pase lo que pase con el proceso y con la red ─────────

  type Mode = "normal" | "dies" | "zombie";
  interface Cell {
    where: string;
    freeze: FreezePoint | undefined;
    net: string;
    behavior: Behavior;
    how: string;
    mode: Mode;
  }

  const FREEZE_POINTS: Array<[string, FreezePoint]> = [
    ["aceptado y sin firmar", "getAccount"],
    ["firmado y sin salir", "send:before"],
    ["en la red, sin la respuesta del envío", "send:after"],
    ["en la red, sin la respuesta de la consulta", "poll"],
  ];
  const BEHAVIORS: Array<[string, Behavior]> = [
    ["aplica con éxito", "ok"],
    ["aplica con fallo", "fail"],
    ["nunca recibe el sobre", "never"],
    ["lo recibe y lo deja caducar", "expire"],
  ];
  const MODES: Array<[string, Mode]> = [
    ["el relayer muere ahí y arranca otro", "dies"],
    ["el RPC contesta a los 100 s, con la tarea ya dada por perdida", "zombie"],
  ];
  const CELLS: Cell[] = [
    ...BEHAVIORS.map(([net, behavior]): Cell => ({ where: "sin cortes", freeze: undefined, net, behavior, how: "todo responde", mode: "normal" })),
    ...FREEZE_POINTS.flatMap(([where, freeze]) =>
      BEHAVIORS.flatMap(([net, behavior]) => MODES.map(([how, mode]): Cell => ({ where, freeze, net, behavior, how, mode }))),
    ),
  ];

  /**
   * Dos direcciones insisten con el mismo código, cada 10 s, mientras el canje
   * de la primera se queda a medias en `cell.freeze`. A los 40 s la red vuelve a
   * la normalidad. Lo que tiene que ser verdad al final: la red emitió UNA
   * credencial, todos los 200 son de esa dirección y con ese hash, y la
   * invitación quedó canjeada para ella.
   */
  it.each(CELLS)(
    "TM-INV-01 y TM-INV-06: canje $where · la red $net · $how → dos direcciones insistiendo sacan una sola credencial",
    async (cell) => {
      const { chain, config, file, relayer: first } = await scene({ REDEEM_FAILURES_PER_IP_PER_HOUR: "1000", RATE_MINT_DAILY: "1000" });
      const {
        codes: [code],
        ids: [id],
      } = issueCodes(first.state, 1);
      const a = freshAddr();
      const b = freshAddr();
      let relayer = first;
      const granted: Array<{ address: string; txHash: string }> = [];
      const statuses: number[] = [];
      const send = (address: string): void => {
        redeem(relayer, code, address).then(
          (res) => {
            statuses.push(res.statusCode);
            if (res.statusCode === 200) granted.push({ address, txHash: (res.json() as { txHash: string }).txHash });
          },
          () => undefined,
        );
      };

      chain.behavior = cell.behavior;
      if (cell.freeze === "getAccount") {
        // La primera simulación es la lectura previa: lo que se cuelga es la secuencia que pide el envío.
        chain.onSimulate = (n) => {
          if (n === 1) chain.freezeAt = "getAccount";
        };
      } else {
        chain.freezeAt = cell.freeze;
      }
      send(a);
      await flush();
      if (cell.freeze === "poll") await advance(8_000);

      if (cell.mode === "dies") {
        first.kill();
        chain.onSimulate = undefined;
        chain.freezeAt = undefined;
        relayer = await bootRelayer(file, chain, { config });
      }

      let released = cell.mode !== "zombie";
      let roundsAfterRedeemed = 0;
      for (let elapsed = 0; elapsed < 300_000; elapsed += 10_000) {
        if (elapsed >= 40_000) chain.behavior = "ok";
        if (!released && elapsed >= 100_000) {
          chain.release();
          released = true;
        }
        send(b);
        send(a);
        await advance(10_000);
        if (released && relayer.state.invites.get(id)?.status === "redeemed" && (roundsAfterRedeemed += 1) >= 3) break;
      }
      await advance(20_000);

      const invite = relayer.state.invites.get(id);
      const seen = JSON.stringify({
        granted,
        statuses,
        minted: chain.minted,
        invite: { status: invite?.status, residentAddress: invite?.residentAddress, txHash: invite?.txHash },
        jobs: relayer.jobs().map((job) => job.state),
        violations: chain.violations,
      });
      expect(chain.minted.length, seen).toBe(1);
      const mint = chain.minted[0];
      expect([a, b], seen).toContain(mint?.address);
      for (const response of granted) expect(response, seen).toEqual({ address: mint?.address, txHash: mint?.hash });
      expect(granted.length, seen).toBeGreaterThan(0);
      expect(invite, seen).toMatchObject({ status: "redeemed", residentAddress: mint?.address, txHash: mint?.hash });
      expect(chain.violations, seen).toEqual([]);
    },
    60_000,
  );

  /**
   * Tráfico al azar durante 150 s: seis códigos y cinco direcciones que se
   * cruzan (la misma dirección con varios códigos, varias direcciones con el
   * mismo código), otras operaciones en la misma cola, la red cambiando de
   * humor, llamadas al RPC que tardan hasta dos minutos en volver y algún
   * reinicio. Después la red se normaliza y todos insisten. Lo que tiene que
   * cuadrar al final: cada credencial que emitió la red es de UNA invitación
   * canjeada, con ese hash y para esa dirección, y al revés.
   */
  it.each(FUZZ_SEEDS)(
    "TM-INV-01 y TM-INV-06: tráfico al azar con cortes, RPC lento y reinicios (semilla %i): cada código emite como mucho una credencial y el registro cuadra con la red",
    async (seed) => {
      const random = rng(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
      const { chain, config, file, relayer: first } = await scene({ REDEEM_FAILURES_PER_IP_PER_HOUR: "100000", RATE_MINT_DAILY: "1000" });
      let relayer = first;
      const issued = issueCodes(first.state, 6);
      const codes: readonly string[] = issued.codes;
      const ids: readonly number[] = issued.ids;
      const addresses = Array.from({ length: 5 }, () => freshAddr());
      const granted: Array<{ code: string; address: string; txHash: string }> = [];
      const fire = (code: string, address: string): void => {
        redeem(relayer, code, address).then(
          (res) => {
            if (res.statusCode === 200) granted.push({ code, address, txHash: (res.json() as { txHash: string }).txHash });
          },
          () => undefined,
        );
      };
      const points: FreezePoint[] = ["getAccount", "send:before", "send:after", "poll"];
      const behaviors: Behavior[] = ["ok", "ok", "fail", "never", "expire"];
      let restarts = 0;
      let releaseAt: number | undefined;

      for (let second = 0; second < 150; second += 1) {
        if (random() < 0.5) fire(pick(codes), pick(addresses));
        if (random() < 0.08) deposit(relayer, undefined, freshAmount()).catch(() => undefined);
        if (second < 90 && random() < 0.15) chain.behavior = pick(behaviors);
        if (second === 90) chain.behavior = "ok";
        if (second < 90 && chain.freezeAt === undefined && !chain.frozen && random() < 0.1) {
          chain.freezeAt = pick(points);
          releaseAt = second + 2 + Math.floor(random() * 110);
        }
        if (releaseAt !== undefined && second >= releaseAt) {
          chain.release();
          releaseAt = undefined;
        }
        if (second < 120 && random() < 0.02) {
          // SIGKILL: lo que el proceso tenía colgado en la red puede llegar después, ya sin él.
          relayer.kill();
          relayer = await bootRelayer(file, chain, { config });
          restarts += 1;
        }
        await advance(1_000);
      }

      // La red vuelve a la normalidad y todos insisten con lo suyo.
      chain.freezeAt = undefined;
      chain.release();
      for (let round = 0; round < 6; round += 1) {
        for (const code of codes) fire(code, pick(addresses));
        await advance(30_000);
      }
      await advance(120_000);

      const invites = ids.map((id) => relayer.state.invites.get(id));
      const redeemed = invites.filter((invite) => invite?.status === "redeemed");
      const seen = JSON.stringify({
        seed,
        restarts,
        minted: chain.minted,
        invites: invites.map((invite) => [invite?.id, invite?.status, invite?.residentAddress, invite?.txHash]),
        jobs: relayer.jobs().map((job) => `${job.kind}:${job.state}`),
        violations: chain.violations,
      });
      // Nunca hubo dos sobres que pudieran aplicarse a la vez. Un sobre ya caducado que una llamada
      // colgada entrega tarde no cuenta: la red lo rechaza, y el siguiente se firmó después de su maxTime.
      expect(chain.violations, seen).toEqual([]);
      // Cada credencial que emitió la red es de una sola invitación, canjeada con ese hash y para esa dirección.
      for (const mint of chain.minted) {
        const owners = invites.filter((invite) => invite?.txHash === mint.hash);
        expect(owners, seen).toHaveLength(1);
        expect(owners[0], seen).toMatchObject({ status: "redeemed", residentAddress: mint.address, territoryId: mint.territoryId });
      }
      // Cada invitación canjeada tiene su credencial en la red, y no hay más credenciales que invitaciones canjeadas.
      for (const invite of redeemed) expect(chain.minted.filter((mint) => mint.hash === invite?.txHash), seen).toHaveLength(1);
      expect(chain.minted.length, seen).toBe(redeemed.length);
      // Ninguna quedó a medias, ni una dirección recibió dos credenciales.
      expect(invites.filter((invite) => invite?.status === "reserved"), seen).toEqual([]);
      expect(new Set(chain.minted.map((mint) => mint.address)).size, seen).toBe(chain.minted.length);
      // Todo 200 que alguien recibió es el de la invitación de ese código, para esa dirección.
      for (const response of granted) {
        const invite = invites[codes.indexOf(response.code)];
        expect(invite, seen).toMatchObject({ status: "redeemed", residentAddress: response.address, txHash: response.txHash });
      }
      // Y el tráfico sirvió de algo: se emitió alguna.
      expect(chain.minted.length, seen).toBeGreaterThan(0);
    },
    60_000,
  );

  it("TM-INV-01: si no se puede saber qué pasó con el sobre (tarea en revisión), el código sigue reservado y nadie más lo canjea", async () => {
    const { chain, config, file, relayer: first } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(first.state, 1, { expiresInMs: 30 * DAY });
    const address = freshAddr();

    // El sobre llega a la red y se aplica; el relayer muere sin enterarse.
    chain.freezeAt = "send:after";
    redeem(first, code, address).catch(() => undefined);
    await flush();
    await advance(6_000);
    expect(chain.minted).toMatchObject([{ address }]);
    first.kill();
    chain.freezeAt = undefined;

    // Vuelve ocho días después: el RPC ya no conserva ese ledger y Horizon tampoco conoce el hash.
    vi.setSystemTime(Date.now() + 8 * DAY);
    chain.closeLedger();
    chain.oldestCloseTime = chain.now() - 3_600;
    chain.horizonKnowsTransactions = false;
    const second = await bootRelayer(file, chain, { config });
    await advance(30_000);
    expect(second.jobs()).toMatchObject([{ state: "needs_review" }]);
    expect(second.state.invites.get(id)).toMatchObject({ status: "reserved", residentAddress: address });

    const other = await drive(redeem(second, code, freshAddr()));
    expect(other.statusCode).toBe(409);
    expect(errorOf(other).code).toBe("INVITE_IN_USE");
    const same = await drive(redeem(second, code, address));
    expect(errorOf(same).code).toBe("TX_OUTCOME_UNKNOWN");
    await advance(120_000);
    expect(chain.minted).toHaveLength(1);
    expect(chain.seen()).toHaveLength(1);
  });

  it("TM-INV-01: borrada la tarea del diario (venció su plazo de idempotencia), el código canjeado sigue rechazado y no hay segunda emisión", async () => {
    const { chain, config, file, relayer: first } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(first.state, 1, { expiresInMs: 30 * DAY });
    const holder = freshAddr();
    const before = await drive(redeem(first, code, holder));
    expect(before.statusCode).toBe(200);
    first.kill();

    // Dos días después: el arranque purga la tarea, que respondía por su llave 24 h.
    vi.setSystemTime(Date.now() + 2 * DAY);
    const second = await bootRelayer(file, chain, { config });
    expect(second.jobs()).toEqual([]);
    expect(second.state.invites.get(id)).toMatchObject({ status: "redeemed", jobId: null, residentAddress: holder });

    const networkCalls = [chain.simulations, chain.sendAttempts.length, chain.accountReads];
    expect((await drive(redeem(second, code, holder))).json()).toEqual(before.json());
    const other = await drive(redeem(second, code, freshAddr()));
    expect(other.statusCode).toBe(409);
    expect(errorOf(other).code).toBe("INVITE_ALREADY_REDEEMED");
    expect([chain.simulations, chain.sendAttempts.length, chain.accountReads]).toEqual(networkCalls);
    expect(second.jobs()).toEqual([]);
    expect(chain.minted).toHaveLength(1);
  });

  // ─── Lo que deja de valer entre que la ruta mira el código y lo reserva ─────

  it("TM-INV-03: un código que vence mientras se hace la lectura previa no se reserva ni emite nada", async () => {
    const { chain, relayer } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1, { expiresInMs: 10 * 60_000 });
    const expiresAt = relayer.state.invites.get(id)?.expiresAt ?? 0;

    // Llega un milisegundo antes de vencer: la ruta lo ve vigente. Vence durante la lectura previa.
    vi.setSystemTime(expiresAt - 1);
    chain.onSimulate = (n) => {
      if (n === 1) vi.setSystemTime(expiresAt);
    };
    const res = await drive(redeem(relayer, code, freshAddr()));
    expect(chain.simulations).toBe(1);
    expect(res.statusCode).toBe(410);
    expect(errorOf(res).code).toBe("INVITE_EXPIRED");
    expect(relayer.jobs()).toEqual([]);
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "issued", jobId: null, residentAddress: null });
    expect(chain.seen()).toEqual([]);
    expect(chain.minted).toEqual([]);
  });

  it.each([
    ["TM-INV-02", "se revoca", "INVITE_REVOKED", (relayer: Relayer, id: number): unknown => relayer.state.invites.revoke({ ids: [id] }, { keyId: KEY_ID })],
    [
      "TM-INV-10",
      "pierde su llave (se retira)",
      "INVITE_ISSUER_RETIRED",
      (relayer: Relayer): unknown => relayer.state.operatorKeys.sync([operatorKey({ status: "retired" })]),
    ],
  ] as const)("%s: un código que %s mientras se hace la lectura previa no se reserva ni emite nada", async (_claim, _what, expected, invalidate) => {
    const { chain, relayer } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1);
    chain.onSimulate = (n) => {
      if (n === 1) invalidate(relayer, id);
    };

    const res = await drive(redeem(relayer, code, freshAddr()));
    expect(chain.simulations).toBe(1);
    expect(res.statusCode).toBe(410);
    expect(errorOf(res).code).toBe(expected);
    expect(relayer.jobs()).toEqual([]);
    expect(relayer.state.invites.get(id)).toMatchObject({ jobId: null, residentAddress: null });
    expect(chain.seen()).toEqual([]);
    expect(chain.minted).toEqual([]);
  });

  // ─── Revocación y retirada con el canje aceptado, y el relayer se reinicia ──

  it("TM-INV-02: revocado con el canje aceptado y sin firmar, si el relayer se reinicia el código queda revocado y se rechaza", async () => {
    const { chain, config, file, relayer: first } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(first.state, 1);
    const address = freshAddr();

    chain.onSimulate = (n) => {
      if (n === 1) chain.freezeAt = "getAccount";
    };
    redeem(first, code, address).catch(() => undefined);
    await flush();
    expect(first.jobs()).toMatchObject([{ state: "accepted" }]);
    expect(first.state.invites.revoke({ ids: [id] }, { keyId: KEY_ID })).toEqual({ revoked: [], inFlight: [id], unchanged: [] });
    first.kill();
    chain.onSimulate = undefined;
    chain.freezeAt = undefined;

    const second = await bootRelayer(file, chain, { config });
    expect(second.recovery).toMatchObject({ aborted: 1, completed: 0 });
    expect(second.state.invites.get(id)).toMatchObject({ status: "revoked", jobId: null, residentAddress: null });
    for (const who of [address, freshAddr()]) {
      const res = await drive(redeem(second, code, who));
      expect(res.statusCode).toBe(410);
      expect(errorOf(res).code).toBe("INVITE_REVOKED");
    }
    await advance(60_000);
    expect(chain.seen()).toEqual([]);
    expect(chain.minted).toEqual([]);
  });

  it("TM-INV-10: con el canje aceptado y sin firmar, reiniciar con la llave retirada deja el código rechazado", async () => {
    const { chain, file, relayer: first } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(first.state, 1);
    const address = freshAddr();

    chain.onSimulate = (n) => {
      if (n === 1) chain.freezeAt = "getAccount";
    };
    redeem(first, code, address).catch(() => undefined);
    await flush();
    expect(first.jobs()).toMatchObject([{ state: "accepted" }]);
    first.kill();
    chain.onSimulate = undefined;
    chain.freezeAt = undefined;

    const retired = testConfig({ OPERATOR_KEYS: JSON.stringify([operatorKey({ status: "retired" })]) });
    const second = await bootRelayer(file, chain, { config: retired });
    expect(second.recovery).toMatchObject({ aborted: 1, completed: 0 });
    expect(second.state.invites.get(id)).toMatchObject({ status: "issued", issuerActive: false });
    for (const who of [address, freshAddr()]) {
      const res = await drive(redeem(second, code, who));
      expect(res.statusCode).toBe(410);
      expect(errorOf(res).code).toBe("INVITE_ISSUER_RETIRED");
    }
    await advance(60_000);
    expect(chain.seen()).toEqual([]);
    expect(chain.minted).toEqual([]);
  });

  // ─── El endpoint anónimo ────────────────────────────────────────────────────

  it("TM-INV-11: ninguna variante de la petición anónima emite una credencial, con llaves de operador o sin ellas", async () => {
    const chain = fakeNetwork();
    const dir = tmpDir();
    const withKeys = await bootRelayer(join(dir, "con-llaves.db"), chain, { config: testConfig(OPERATOR_ENV) });
    const without = await bootRelayer(join(dir, "sin-llaves.db"), chain, { config: testConfig() });
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(withKeys.state, 1);
    const address = freshAddr();
    const body = { address, barrioId: BARRIO };

    const requests: InjectOptions[] = [
      { method: "POST", url: "/v1/mint-resident", payload: body },
      // Con un código válido metido donde la ruta vieja no lo espera.
      { method: "POST", url: "/v1/mint-resident", payload: { ...body, code } },
      { method: "POST", url: "/v1/mint-resident", payload: { ...body, code: formatInviteCode(code) } },
      { method: "POST", url: `/v1/mint-resident?code=${code}`, payload: body },
      { method: "POST", url: "/v1/mint-resident", headers: { "x-raiz-app-key": "la-clave-de-la-app-vieja" }, payload: body },
      { method: "POST", url: "/v1/mint-resident", headers: { "idempotency-key": "k-1" }, payload: body },
      { method: "POST", url: "/v1/mint-resident", headers: { "x-invite-code": code }, payload: body },
      // Otras formas de escribir la ruta, y otros métodos.
      { method: "POST", url: "/v1/mint-resident/", payload: body },
      { method: "POST", url: "//v1/mint-resident", payload: body },
      { method: "POST", url: "/v1/MINT-RESIDENT", payload: body },
      { method: "POST", url: "/v1/mint_resident", payload: body },
      { method: "POST", url: "/v1/mint-resident/redeem", payload: body },
      { method: "PUT", url: "/v1/mint-resident", payload: body },
      { method: "PATCH", url: "/v1/mint-resident", payload: body },
      { method: "GET", url: "/v1/mint-resident" },
      // El canje, con lo que mandaba la app vieja en vez de un código.
      { method: "POST", url: "/v1/invites/redeem", payload: body },
      { method: "POST", url: "/v1/invites/redeem", payload: { address, code: "" } },
      { method: "POST", url: "/v1/invites/redeem", payload: { address, code: null } },
      { method: "POST", url: "/v1/invites/redeem", payload: { address, code: BARRIO } },
      { method: "POST", url: "/v1/invites/redeem", payload: { address, code: [code] } },
      { method: "POST", url: "/v1/invites/redeem", payload: { address, code: { $ne: null } } },
      { method: "POST", url: "/v1/invites/redeem", payload: { address, code: true, barrioId: BARRIO } },
    ];
    for (const relayer of [withKeys, without]) {
      for (const request of requests) {
        const res = await relayer.app.inject({ ...request, headers: { ...CLIENT, ...(request.headers as Record<string, string> | undefined) } });
        const what = `${String(request.method)} ${String(request.url)} ${JSON.stringify(request.payload ?? null)}`;
        expect(res.statusCode, what).toBeGreaterThanOrEqual(400);
        expect(res.statusCode, what).toBeLessThan(500);
        expect((res.json() as { ok: boolean }).ok, what).toBe(false);
      }
    }

    await flush();
    expect(chain.simulations).toBe(0);
    expect(chain.seen()).toEqual([]);
    expect(chain.minted).toEqual([]);
    expect(withKeys.jobs()).toEqual([]);
    expect(without.jobs()).toEqual([]);
    expect(withKeys.state.invites.get(id)?.status).toBe("issued");
  });
});

describe("la red de mentira: cuándo apunta que hubo dos sobres vivos a la vez", () => {
  const signer = Keypair.random();
  /** Un sobre firmado con la secuencia que la cuenta tiene ahora en esa red. No se envía. */
  const envelope = (chain: FakeChain, maxTime: number) => {
    const tx = new TransactionBuilder(new Account(signer.publicKey(), chain.sequence.toString()), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
      timebounds: { minTime: 0, maxTime },
    })
      .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "1" }))
      .build();
    tx.sign(signer);
    return tx;
  };
  /** Una red que recibe los sobres y no los incluye nunca: siguen en espera hasta que caducan. */
  const idleNetwork = (): { chain: FakeChain; t0: number } => {
    const chain = fakeNetwork();
    chain.behavior = "expire";
    return { chain, t0: chain.now() };
  };

  it("llega un sobre nuevo mientras otro todavía puede aplicarse: lo apunta", async () => {
    const { chain, t0 } = idleNetwork();
    expect((await chain.sendTransaction(envelope(chain, t0 + 30))).status).toBe("PENDING");
    await advance(5_000);
    await chain.sendTransaction(envelope(chain, t0 + 35));
    expect(chain.violations).toHaveLength(1);
    expect(chain.violations[0]).toMatch(/^llegó [0-9a-f]{8} mientras [0-9a-f]{8} \(waiting\) todavía podía aplicarse$/);
  });

  it("una llamada colgada entrega tarde un sobre ya caducado, con el siguiente firmado después de su maxTime: no apunta nada", async () => {
    const { chain, t0 } = idleNetwork();
    const old = envelope(chain, t0 + 30);
    // El sobre viejo no llega a salir. Pasa su maxTime y solo entonces sale el siguiente.
    await advance(40_000);
    expect((await chain.sendTransaction(envelope(chain, t0 + 70))).status).toBe("PENDING");
    // Ahora la llamada colgada entrega el viejo: la red lo rechaza por caducado.
    const late = await chain.sendTransaction(old);
    expect(late.status).toBe("ERROR");
    expect(chain.seen().map((tx) => tx.state)).toEqual(["waiting", "rejected"]);
    expect(chain.violations).toEqual([]);
  });

  it("el sobre que llega tarde y caducado sí cuenta si el siguiente salió cuando él todavía podía aplicarse: lo apunta", async () => {
    const { chain, t0 } = idleNetwork();
    const old = envelope(chain, t0 + 30);
    // El siguiente sale a los 10 s: el viejo, que nadie ha visto, todavía podía llegar y aplicarse.
    await advance(10_000);
    await chain.sendTransaction(envelope(chain, t0 + 40));
    expect(chain.violations).toEqual([]);
    await advance(30_000);
    await chain.sendTransaction(old);
    expect(chain.violations).toHaveLength(1);
    expect(chain.violations[0]).toMatch(/^llegó [0-9a-f]{8} ya caducado, y [0-9a-f]{8} había salido cuando [0-9a-f]{8} todavía podía aplicarse$/);
  });
});
