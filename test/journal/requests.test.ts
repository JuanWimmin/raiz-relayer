/**
 * Idempotencia de punta a punta: la app y el servicio REALES, con el diario en
 * disco, contra una red de mentira que recuerda lo que pasó (helpers/chain.ts).
 * Aquí se ve lo que recibe quien llama: qué responde un reintento con la misma
 * llave, y que detrás de esa respuesta nunca hay un segundo sobre que no debía
 * existir.
 */
import { join } from "node:path";
import { Networks, Transaction } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { type CliIo, runCli } from "../../src/cli/run.js";
import { openDatabase } from "../../src/db/open.js";
import type { StoredError } from "../../src/journal/store.js";
import { createLogger } from "../../src/logger.js";
import { memoryState } from "../../src/state.js";
import { BARRIO, captureLogs, freshAddr, makeApp, testConfig } from "../helpers/app.js";
import type { Behavior, FakeChain } from "../helpers/chain.js";
import { CLIENT, type ErrorBody, type Relayer, advance, bootRelayer, deposit, drive, fakeNetwork, faucet, flush, freshAmount } from "../helpers/relayer.js";
import { realService } from "../helpers/stellar.js";
import { closing, tmpDir } from "../helpers/tmp.js";

const DAY_MS = 86_400_000;

interface OkBody {
  ok: true;
  txHash: string;
  ledger: number;
}

function setup(behavior: Behavior = "ok", env: Record<string, string> = {}) {
  const config = testConfig(env);
  const chain = fakeNetwork({ behavior, usdcIssuer: config.asset.issuer });
  const file = join(tmpDir(), "relayer.db");
  const boot = (): Promise<Relayer> => bootRelayer(file, chain, { config });
  return { config, chain, file, boot };
}

const errorOf = (job: { error: string | null } | undefined): StoredError => JSON.parse(job?.error ?? "null") as StoredError;

/**
 * El relayer estuvo apagado `ms`: pasa ese tiempo de golpe. Al volver, el RPC
 * solo conserva las transacciones de la última hora.
 */
function downtime(chain: FakeChain, ms: number): void {
  vi.setSystemTime(Date.now() + ms);
  chain.closeLedger();
  chain.oldestCloseTime = chain.now() - 3_600;
}

/** Lanza una petición que se va a quedar colgada (el proceso "muere" con ella) y espera a que llegue al punto. */
async function hang(chain: FakeChain, request: Promise<unknown>): Promise<void> {
  request.catch(() => undefined);
  await flush();
  expect(chain.frozen).toBe(true);
}

describe("reintento con la misma llave", () => {
  it("[TM-DUR-03] devuelve el resultado guardado, igual al primero, sin tocar la red", async () => {
    const { chain, boot } = setup();
    const relayer = await boot();
    const amount = freshAmount();

    const first = await drive(deposit(relayer, "k1", amount));
    expect(first.statusCode).toBe(200);
    const body = first.json<OkBody>();
    expect(chain.applied()).toMatchObject([{ hash: body.txHash, ledger: body.ledger }]);

    const second = await drive(deposit(relayer, "k1", amount));
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(body);
    // Ni se pidió la secuencia ni salió nada: no se construyó un segundo sobre.
    expect(chain.accountReads).toBe(1);
    expect(chain.sendAttempts).toHaveLength(1);
    expect(relayer.jobs().map((job) => [job.kind, job.state, job.idempotencyKey])).toEqual([["vault-deposit", "succeeded", "k1"]]);
  });

  it("[TM-DUR-02] también después de reiniciar: la respuesta del faucet vuelve entera, con importe, activo y método", async () => {
    const { chain, boot } = setup();
    const before = await boot();
    const address = freshAddr();
    const first = await drive(faucet(before, "k1", address));
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ ok: true, amountStroops: "200000000", method: "payment" });
    before.kill();

    const after = await boot();
    const again = await drive(faucet(after, "k1", address));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(chain.sendAttempts).toHaveLength(1);
    expect(after.recovery).toEqual({ aborted: 0, completed: 0, pending: undefined });
  });

  it("con otro cuerpo es IDEMPOTENCY_MISMATCH, antes y después de reiniciar, y no se envía nada", async () => {
    const { chain, boot } = setup();
    const before = await boot();
    expect((await drive(deposit(before, "k1", freshAmount()))).statusCode).toBe(200);

    const other = await drive(deposit(before, "k1", freshAmount()));
    expect(other.statusCode).toBe(422);
    expect(other.json<ErrorBody>().error.code).toBe("IDEMPOTENCY_MISMATCH");
    before.kill();

    const after = await boot();
    const afterRestart = await drive(deposit(after, "k1", freshAmount()));
    expect(afterRestart.statusCode).toBe(422);
    expect(chain.sendAttempts).toHaveLength(1);
    expect(after.jobs()).toHaveLength(1);
  });

  it("dos peticiones simultáneas con la misma llave: una sola tarea, un solo sobre, la misma respuesta", async () => {
    const { chain, boot } = setup();
    const relayer = await boot();
    const amount = freshAmount();
    const [a, b] = await Promise.all([drive(deposit(relayer, "k1", amount)), drive(deposit(relayer, "k1", amount))]);

    expect(a.statusCode).toBe(200);
    expect(b.json()).toEqual(a.json());
    expect(chain.seen()).toHaveLength(1);
    expect(relayer.jobs()).toHaveLength(1);
  });

  it("simultáneas con la misma llave y otro cuerpo: la segunda es IDEMPOTENCY_MISMATCH sin esperar a la primera", async () => {
    const { chain, boot } = setup();
    const relayer = await boot();
    let firstDone = false;
    const first = deposit(relayer, "k1", freshAmount()).finally(() => {
      firstDone = true;
    });
    const second = await drive(deposit(relayer, "k1", freshAmount()));
    expect(second.statusCode).toBe(422);
    expect(second.json<ErrorBody>().error.code).toBe("IDEMPOTENCY_MISMATCH");
    expect(firstDone).toBe(false);
    expect((await drive(first)).statusCode).toBe(200);
    expect(chain.seen()).toHaveLength(1);
  });

  it("vencido IDEMPOTENCY_TTL_MS la llave queda libre: la operación se ejecuta de nuevo", async () => {
    const { chain, boot } = setup("ok", { IDEMPOTENCY_TTL_MS: "60000" });
    const relayer = await boot();
    const amount = freshAmount();
    const first = (await drive(deposit(relayer, "k1", amount))).json<OkBody>();
    // El plazo se cuenta desde que la tarea terminó.
    const closedAt = relayer.jobs()[0]?.updatedAt ?? 0;

    // Dentro del plazo responde lo guardado…
    await advance(closedAt + 59_000 - Date.now());
    expect((await drive(deposit(relayer, "k1", amount))).json()).toEqual(first);
    expect(chain.seen()).toHaveLength(1);

    // …y pasado el plazo es una operación nueva.
    await advance(closedAt + 60_000 - Date.now());
    const later = await drive(deposit(relayer, "k1", amount));
    expect(later.statusCode).toBe(200);
    expect(later.json<OkBody>().txHash).not.toBe(first.txHash);
    expect(chain.applied()).toHaveLength(2);
    expect(relayer.jobs().map((job) => [job.state, job.idempotencyKey])).toEqual([
      ["succeeded", null],
      ["succeeded", "k1"],
    ]);
  });

  it("un fallo definitivo no se guarda como respuesta: la llave queda libre y el reintento es otra tarea", async () => {
    const { chain, boot } = setup("fail");
    const relayer = await boot();
    const amount = freshAmount();

    const first = await drive(deposit(relayer, "k1", amount));
    expect(first.statusCode).toBe(502);
    const firstError = first.json<ErrorBody>().error;
    expect(firstError).toMatchObject({ code: "TX_FAILED", retryable: false });
    expect(chain.applied("applied_fail").map((tx) => tx.hash)).toEqual([firstError.details?.["txHash"]]);

    const second = await drive(deposit(relayer, "k1", amount));
    expect(second.statusCode).toBe(502);
    expect(second.json<ErrorBody>().error.details?.["txHash"]).not.toBe(firstError.details?.["txHash"]);
    // Cada tarea, un sobre; cada sobre se aplicó (con fallo) una vez.
    expect(relayer.jobs().map((job) => [job.state, job.idempotencyKey, relayer.journal.attempts(job.id).map((a) => a.state)])).toEqual([
      ["failed", null, ["failed"]],
      ["failed", null, ["failed"]],
    ]);
    expect(chain.applied("applied_fail")).toHaveLength(2);
    expect(chain.violations).toEqual([]);
  });

  it("sin llave no hay nada que recordar: cada petición es una tarea, y la tarea guarda la entrada, no quién la pidió", async () => {
    const { chain, boot } = setup();
    const relayer = await boot();
    const [one, two] = [freshAmount(), freshAmount()];
    expect((await drive(deposit(relayer, undefined, one))).statusCode).toBe(200);
    expect((await drive(deposit(relayer, undefined, two))).statusCode).toBe(200);

    expect(chain.applied()).toHaveLength(2);
    const jobs = relayer.jobs();
    expect(jobs.map((job) => job.idempotencyKey)).toEqual([null, null]);
    expect(jobs[0]?.payload).toBe(JSON.stringify({ input: { amountStroops: one, barrioId: BARRIO } }));
    // Ni la IP ni su seudónimo acompañan a la tarea.
    const columns = relayer.db.prepare<{ name: string }>("SELECT name FROM pragma_table_info('jobs')").all([]);
    expect(columns.map((c) => c.name).sort()).toEqual(
      ["created_at", "error", "expires_at", "id", "idempotency_key", "kind", "payload", "request_hash", "result", "scope", "state", "updated_at"].sort(),
    );
  });

  it("con el estado en memoria (sin DATABASE_PATH en los tests) la idempotencia funciona igual", async () => {
    const config = testConfig();
    const chain = fakeNetwork({ usdcIssuer: config.asset.issuer });
    const state = memoryState();
    const logger = createLogger("silent");
    const service = realService(config, logger, chain, { journal: state.journal, horizon: chain.horizon });
    const app = await makeApp({ config, service, state, logger });
    const send = () =>
      app.inject({ method: "POST", url: "/v1/vault/deposit", headers: { ...CLIENT, "idempotency-key": "k1" }, payload: { barrioId: BARRIO, amountStroops: amount } });
    const amount = freshAmount();

    const first = await drive(send());
    expect(first.statusCode).toBe(200);
    expect((await drive(send())).json()).toEqual(first.json());
    expect(chain.seen()).toHaveLength(1);
  });
});

describe("escritura anticipada", () => {
  it("[TM-DUR-05] cada sobre está en el diario, como pendiente, en el instante en que sale a la red", async () => {
    const { chain, boot, config } = setup();
    const relayer = await boot();
    const atSend: Array<{ hash: string; pendingInJournal: string | undefined }> = [];
    chain.onSend = (hash) => atSend.push({ hash, pendingInJournal: relayer.journal.pendingAttempt()?.txHash });

    const res = await drive(deposit(relayer, "k1", freshAmount()));
    expect(res.statusCode).toBe(200);
    expect(atSend).toEqual([{ hash: res.json<OkBody>().txHash, pendingInJournal: res.json<OkBody>().txHash }]);

    // Lo guardado es el sobre firmado completo: se puede reenviar tal cual.
    const [attempt] = relayer.journal.attempts(relayer.jobs()[0]?.id ?? 0);
    const stored = new Transaction(attempt?.envelopeXdr ?? "", Networks.TESTNET);
    expect(Buffer.from(stored.hash()).toString("hex")).toBe(attempt?.txHash);
    expect(stored.source).toBe(config.signerAccount);
    expect(stored.signatures).toHaveLength(1);
    expect(attempt).toMatchObject({ state: "success", sourceSequence: "5001", maxTime: Math.floor(attempt!.createdAt / 1000) + 30 });
  });
});

describe("sobre en vuelo", () => {
  it("[TM-DUR-05] si la red no contesta al envío, la respuesta es TX_TIMEOUT con el hash y la tarea sigue en vuelo; el reintento no firma otro sobre y devuelve lo que pasó en la cadena", async () => {
    const { chain, boot } = setup("never");
    const relayer = await boot();
    const amount = freshAmount();

    const first = await drive(deposit(relayer, "k1", amount));
    expect(first.statusCode).toBe(503);
    const error = first.json<ErrorBody>().error;
    expect(error).toMatchObject({ code: "TX_TIMEOUT", retryable: true });
    const hash = String(error.details?.["txHash"]);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(relayer.jobs()).toMatchObject([{ state: "in_flight", idempotencyKey: "k1" }]);

    // La red vuelve. El reintento resuelve ESE sobre: se reenvía el mismo y se aplica.
    chain.behavior = "ok";
    const second = await drive(deposit(relayer, "k1", amount));
    expect(second.statusCode).toBe(200);
    expect(second.json<OkBody>().txHash).toBe(hash);

    expect(chain.seen().map((tx) => [tx.hash, tx.state])).toEqual([[hash, "applied_ok"]]);
    expect(chain.accountReads).toBe(1);
    expect(chain.violations).toEqual([]);
    expect(relayer.jobs()).toMatchObject([{ state: "succeeded" }]);
  });

  it("[TM-DUR-05] si el sobre nunca llega y caduca, el reintento recibe TX_EXPIRED (reintentable) y solo entonces se puede construir otro", async () => {
    const { chain, boot } = setup("never");
    const relayer = await boot();
    const amount = freshAmount();

    const first = await drive(deposit(relayer, "k1", amount));
    const hash = String(first.json<ErrorBody>().error.details?.["txHash"]);

    const second = await drive(deposit(relayer, "k1", amount));
    expect(second.statusCode).toBe(503);
    expect(second.json<ErrorBody>().error).toMatchObject({ code: "TX_EXPIRED", retryable: true, details: { txHash: hash } });
    // Mientras pudo aplicarse no se pidió otra secuencia ni salió otro sobre.
    expect(chain.accountReads).toBe(1);
    expect(chain.seen()).toHaveLength(1);
    expect(relayer.jobs()).toMatchObject([{ state: "failed", idempotencyKey: null }]);

    chain.behavior = "ok";
    const third = await drive(deposit(relayer, "k1", amount));
    expect(third.statusCode).toBe(200);
    expect(third.json<OkBody>().txHash).not.toBe(hash);
    expect(chain.applied()).toHaveLength(1);
    expect(chain.violations).toEqual([]);
  });

  it("[TM-DUR-05] a la cabeza de otra tarea: si el sobre anterior todavía puede aplicarse, esa tarea no firma nada", async () => {
    const { chain, boot } = setup("expire");
    const before = await boot();
    const [amountA, amountB] = [freshAmount(), freshAmount()];
    chain.freezeAt = "send:after";
    await hang(chain, deposit(before, "kA", amountA));
    before.kill();

    // El proceso nuevo arranca con el RPC caído: no puede asentar el sobre heredado.
    chain.down = true;
    const after = await boot();
    expect(after.recovery.pending).toMatchObject({ state: "pending" });
    await advance(12_000);
    chain.down = false;

    const blocked = await drive(deposit(after, "kB", amountB));
    expect(blocked.statusCode).toBe(503);
    expect(blocked.json<ErrorBody>().error).toMatchObject({
      code: "TX_TIMEOUT",
      retryable: true,
      details: { txHash: null, stage: "pending" },
    });
    // Para B no se pidió la secuencia ni se construyó nada.
    expect(chain.accountReads).toBe(1);
    expect(chain.seen()).toHaveLength(1);

    // Cuando el sobre anterior caduca (con prueba), B ya puede pasar.
    await advance(26_000);
    expect(after.jobs()[0]).toMatchObject({ state: "failed", idempotencyKey: null });
    chain.behavior = "ok";
    const retried = await drive(deposit(after, "kB", amountB));
    expect(retried.statusCode).toBe(200);
    expect(after.jobs().map((job) => [job.idempotencyKey ?? errorOf(job).code, job.state])).toEqual([
      ["TX_EXPIRED", "failed"],
      ["TX_TIMEOUT", "failed"],
      ["kB", "succeeded"],
    ]);
    expect(chain.applied()).toHaveLength(1);
    expect(chain.violations).toEqual([]);
  });

  it("[TM-DUR-05] a la cabeza de otra tarea: si el sobre anterior ya se aplicó, se asienta primero y después se firma", async () => {
    const { chain, boot } = setup("ok");
    const before = await boot();
    const [amountA, amountB] = [freshAmount(), freshAmount()];
    chain.freezeAt = "send:after";
    await hang(chain, deposit(before, "kA", amountA));
    before.kill();

    chain.down = true;
    const after = await boot();
    await advance(12_000);
    chain.down = false;

    const resB = await drive(deposit(after, "kB", amountB));
    expect(resB.statusCode).toBe(200);
    const [jobA, jobB] = after.jobs();
    expect(jobA).toMatchObject({ state: "succeeded", idempotencyKey: "kA" });
    expect(jobB).toMatchObject({ state: "succeeded", idempotencyKey: "kB" });
    // Dos operaciones, dos sobres, cada uno aplicado una vez y en orden.
    expect(chain.applied().map((tx) => tx.sequence)).toEqual([5_001n, 5_002n]);
    expect(chain.violations).toEqual([]);

    // Quien pidió A y se quedó sin respuesta recibe ahora lo que pasó, sin que salga nada más.
    const resA = await drive(deposit(after, "kA", amountA));
    expect(resA.statusCode).toBe(200);
    expect(resA.json<OkBody>().txHash).toBe(chain.applied()[0]?.hash);
    expect(chain.seen()).toHaveLength(2);
  });

  it("[TM-DUR-02] con la base ocupada por otra conexión no se registra la tarea: la petición falla sin consumir cupo y sin tocar la red, y al liberarse el reintento se ejecuta una vez", async () => {
    const chain = fakeNetwork({ behavior: "ok" });
    const file = join(tmpDir(), "relayer.db");
    // Espera corta ante bloqueos: el test no tiene por qué tardar los 5 s por defecto.
    const relayer = await bootRelayer(file, chain, { busyTimeoutMs: 50 });
    const amount = freshAmount();
    const quotasBefore = relayer.state.quotas.size();

    // Otra conexión a mitad de una escritura: tiene el bloqueo y no lo suelta.
    const other = closing(openDatabase(file));
    other.exec("BEGIN IMMEDIATE");
    const blocked = await drive(deposit(relayer, "k1", amount));
    expect(blocked.statusCode).toBe(500);
    expect(blocked.json<ErrorBody>().error.code).toBe("INTERNAL");
    expect(relayer.jobs()).toEqual([]);
    expect(relayer.state.quotas.size()).toBe(quotasBefore);
    expect(chain.accountReads).toBe(0);
    expect(chain.sendAttempts).toEqual([]);

    other.exec("ROLLBACK");
    const retry = await drive(deposit(relayer, "k1", amount));
    expect(retry.statusCode).toBe(200);
    expect(chain.applied()).toHaveLength(1);
    expect(relayer.jobs()).toMatchObject([{ state: "succeeded", idempotencyKey: "k1" }]);
  });

  it("[TM-DUR-03] si la base no dejó cerrar una tarea que terminó sin enviar nada, su llave no queda tomada hasta el reinicio: el reintento la cierra y el siguiente se ejecuta, una sola vez", async () => {
    const logs = captureLogs();
    const chain = fakeNetwork({ behavior: "ok" });
    const file = join(tmpDir(), "relayer.db");
    const relayer = await bootRelayer(file, chain, { busyTimeoutMs: 50, logger: logs.logger });
    const amount = freshAmount();

    // La petición espera a la red con la tarea ya aceptada…
    chain.freezeAt = "getAccount";
    const first = deposit(relayer, "k1", amount);
    await flush();
    expect(relayer.jobs()).toMatchObject([{ state: "accepted", idempotencyKey: "k1" }]);
    // …otra conexión toma la base y no la suelta, y la red se cae: la tarea
    // termina con un error y no se puede anotar.
    const other = closing(openDatabase(file));
    other.exec("BEGIN IMMEDIATE");
    chain.down = true;
    chain.release();
    const failed = await drive(first);
    expect(failed.statusCode).toBe(500);
    other.exec("ROLLBACK");
    expect(relayer.jobs()).toMatchObject([{ state: "accepted", idempotencyKey: "k1" }]);
    expect(chain.sendAttempts).toEqual([]);

    // El reintento no ejecuta nada: cierra la tarea, que no dejó nada en vuelo, y lo dice.
    const closingRetry = await drive(deposit(relayer, "k1", amount));
    expect(closingRetry.statusCode).toBe(503);
    expect(closingRetry.json<ErrorBody>().error).toMatchObject({ code: "TX_TIMEOUT", retryable: true, details: { txHash: null } });
    expect(relayer.jobs()).toMatchObject([{ state: "failed", idempotencyKey: null }]);
    expect(chain.sendAttempts).toEqual([]);
    expect(logs.lines().some((line) => line["msg"] === "la tarea había quedado abierta sin nada en vuelo: se cierra y su llave queda libre")).toBe(true);

    // Con la red de vuelta, el siguiente se ejecuta.
    chain.down = false;
    const done = await drive(deposit(relayer, "k1", amount));
    expect(done.statusCode).toBe(200);
    expect(chain.applied()).toHaveLength(1);
    expect(chain.violations).toEqual([]);
    expect(relayer.jobs()).toMatchObject([{ state: "failed" }, { state: "succeeded", idempotencyKey: "k1" }]);
  });

  it("[TM-DUR-05] una operación que no quedó registrada en el diario no se firma", async () => {
    const { chain, boot } = setup();
    const relayer = await boot();

    // El servicio real, llamado sin la capa HTTP: nadie registró la tarea.
    await expect(relayer.service.vaultDeposit({ barrioId: BARRIO, amountStroops: 5n })).rejects.toMatchObject({
      code: "INTERNAL",
      message: "La operación no quedó registrada en el diario de tareas: no se firma.",
    });
    expect(chain.accountReads).toBe(0);
    expect(chain.sendAttempts).toEqual([]);
    expect(relayer.jobs()).toEqual([]);
  });

  it("[TM-DUR-05] con la cola llena no se puede encolar la consulta por el sobre pendiente: se avisa, la respuesta no cambia y el vigilante lo resuelve después", async () => {
    const logs = captureLogs();
    const config = testConfig({ QUEUE_CAP: "1" });
    const chain = fakeNetwork({ behavior: "never" });
    const relayer = await bootRelayer(join(tmpDir(), "relayer.db"), chain, { config, logger: logs.logger });
    const amount = freshAmount();

    // El envío falla una y otra vez; la tarea termina con su sobre sin resultado y la única plaza de la cola ocupada por ella.
    const res = await drive(deposit(relayer, "k1", amount));
    expect(res.statusCode).toBe(503);
    const hash = String(res.json<ErrorBody>().error.details?.["txHash"]);
    expect(res.json<ErrorBody>().error.code).toBe("TX_TIMEOUT");
    expect(relayer.journal.pendingAttempt()?.txHash).toBe(hash);
    expect(logs.lines().some((line) => line["msg"] === "no se pudo resolver ahora el sobre pendiente; se reintenta más tarde")).toBe(true);

    // Nadie más pregunta. El vigilante insiste hasta que el sobre vence, con prueba.
    await advance(60_000);
    expect(relayer.jobs()).toMatchObject([{ state: "failed", idempotencyKey: null }]);
    expect(errorOf(relayer.jobs()[0])).toMatchObject({ code: "TX_EXPIRED", details: { txHash: hash } });

    chain.behavior = "ok";
    const retry = await drive(deposit(relayer, "k1", amount));
    expect(retry.statusCode).toBe(200);
    expect(chain.applied()).toHaveLength(1);
    expect(chain.violations).toEqual([]);
  });

  it("[TM-DUR-05] una tarea que rebasó el tiempo de la cola ya no puede firmar: su sobre no llega a existir", async () => {
    const { chain, boot } = setup();
    const relayer = await boot();
    chain.freezeAt = "getAccount";
    const slow = await drive(deposit(relayer, "k1", freshAmount()));

    expect(slow.statusCode).toBe(503);
    expect(slow.json<ErrorBody>().error).toMatchObject({ code: "TX_TIMEOUT", details: { txHash: null } });
    expect(relayer.jobs()).toMatchObject([{ state: "failed", idempotencyKey: null }]);

    // El RPC por fin contesta y la tarea zombi sigue: construye, firma… y el diario le dice que no.
    chain.release();
    await flush();
    expect(chain.accountReads).toBe(1);
    expect(chain.sendAttempts).toEqual([]);
    expect(relayer.journal.attempts(relayer.jobs()[0]?.id ?? 0)).toEqual([]);
  });

  it("[TM-DUR-05] si rebasó el tiempo de la cola con su sobre ya enviado, se responde con ese hash y la tarea se cierra con lo que diga la red", async () => {
    const { chain, boot } = setup();
    const relayer = await boot();
    const amount = freshAmount();
    chain.freezeAt = "send:after";
    const slow = await drive(deposit(relayer, "k1", amount));

    expect(slow.statusCode).toBe(503);
    const error = slow.json<ErrorBody>().error;
    expect(error.code).toBe("TX_TIMEOUT");
    const hash = String(error.details?.["txHash"]);
    // Mientras el relayer esperaba una respuesta que no llegaba, la red aplicó el sobre.
    expect(chain.get(hash)?.state).toBe("applied_ok");

    // Nadie más pregunta: el vigilante ya lo tenía en cola y lo asienta solo.
    await flush();
    expect(relayer.jobs()).toMatchObject([{ state: "succeeded", idempotencyKey: "k1" }]);
    const retry = await drive(deposit(relayer, "k1", amount));
    expect(retry.statusCode).toBe(200);
    expect(retry.json<OkBody>().txHash).toBe(hash);

    // La tarea zombi despierta tarde y no cambia nada.
    chain.release();
    await advance(5_000);
    expect(chain.seen()).toHaveLength(1);
    expect(chain.accountReads).toBe(1);
    expect(relayer.jobs()).toMatchObject([{ state: "succeeded" }]);
    expect(chain.violations).toEqual([]);
  });

  it("[TM-DUR-05] el primer envío de una tarea que la cola ya dio por perdida vuelve tarde y con error, cuando la recuperación ya reenvió ese sobre y la red lo aplicó: no se da por rechazado", async () => {
    // El sobre vale 120 s: sigue vigente cuando la cola da la tarea por perdida, a los 90 s.
    const { chain, boot } = setup("ok", { TX_TIMEOUT_SECONDS: "120" });
    const relayer = await boot();
    const amount = freshAmount();
    // El primer envío se queda colgado antes de llegar a la red.
    chain.freezeAt = "send:before";
    const slow = await drive(deposit(relayer, "k1", amount));
    expect(slow.statusCode).toBe(503);
    const hash = String(slow.json<ErrorBody>().error.details?.["txHash"]);
    expect(relayer.journal.pendingAttempt()?.txHash).toBe(hash);

    // En cuanto la cola queda libre, la recuperación pregunta por él, ve que la red no lo
    // conoce y que no ha caducado, y lo reenvía. La red lo aplica en su siguiente ledger…
    expect(chain.sendAttempts).toEqual([hash]);
    for (let i = 0; i < 30 && chain.get(hash)?.state !== "applied_ok"; i += 1) await advance(1_000);
    expect(chain.get(hash)?.state).toBe("applied_ok");
    // …y el diario aún no lo sabe: la recuperación duerme entre una consulta y la siguiente.
    expect(relayer.journal.pendingAttempt()?.txHash).toBe(hash);

    // Justo ahora vuelve aquel primer envío. La secuencia ya está gastada: ERROR txBadSeq.
    // Para la tarea es "rechazado en el primer envío", pero ya no es la única que envía ese sobre.
    chain.release();
    await flush();
    expect(chain.sendAttempts).toEqual([hash, hash]);
    expect(relayer.journal.attempts(1)).toMatchObject([{ txHash: hash, state: "pending" }]);

    // La recuperación lo asienta con lo que dice la red, y el reintento lo devuelve.
    await advance(10_000);
    expect(relayer.journal.attempts(1)).toMatchObject([{ txHash: hash, state: "success" }]);
    expect(relayer.jobs()).toMatchObject([{ state: "succeeded", idempotencyKey: "k1" }]);
    const retry = await drive(deposit(relayer, "k1", amount));
    expect(retry.statusCode).toBe(200);
    expect(retry.json<OkBody>().txHash).toBe(hash);
    // Nadie pidió otra secuencia ni firmó otro sobre: una sola aplicación.
    expect(chain.accountReads).toBe(1);
    expect(chain.seen().map((tx) => tx.hash)).toEqual([hash]);
    expect(chain.violations).toEqual([]);
  });

  it("[TM-DUR-03] si esa tarea perdida ve que su sobre falló en la cadena, la tarea queda cerrada: no se queda abierta sin nadie que la corra", async () => {
    const { chain, boot } = setup("fail");
    const relayer = await boot();
    const amount = freshAmount();
    // La consulta por el hash se queda colgada hasta después de que la cola se rinda…
    chain.freezeAt = "poll";
    const request = deposit(relayer, "k1", amount);
    await advance(10_000);
    // …y, con el sobre ya aplicado (con fallo), el RPC deja de contestar a todos los demás.
    chain.down = true;
    const slow = await drive(request);
    expect(slow.statusCode).toBe(503);
    const hash = String(slow.json<ErrorBody>().error.details?.["txHash"]);
    expect(chain.get(hash)?.state).toBe("applied_fail");
    expect(relayer.journal.pendingAttempt()?.txHash).toBe(hash);

    // La consulta colgada por fin contesta: FAILED. Lo ve la tarea perdida, antes que la recuperación.
    chain.release();
    await flush();
    expect(relayer.journal.attempts(1)).toMatchObject([{ txHash: hash, state: "failed" }]);
    expect(relayer.jobs()).toMatchObject([{ state: "failed", idempotencyKey: null }]);
    expect(errorOf(relayer.jobs()[0])).toMatchObject({ code: "TX_FAILED", retryable: false, details: { txHash: hash } });
    expect(relayer.journal.counts()).toMatchObject({ inFlight: 0 });
  });
});

describe("después de un reinicio", () => {
  it("[TM-DUR-03] la tarea que no llegó a firmar nada se aborta (RELAYER_RESTARTED) y su llave queda libre para reintentar", async () => {
    const { chain, boot } = setup();
    const before = await boot();
    const amount = freshAmount();
    chain.freezeAt = "getAccount";
    await hang(chain, deposit(before, "k1", amount));
    expect(before.jobs()).toMatchObject([{ state: "accepted" }]);
    before.kill();

    const after = await boot();
    expect(after.recovery).toEqual({ aborted: 1, completed: 0, pending: undefined });
    expect(after.jobs()).toMatchObject([{ state: "aborted", idempotencyKey: null }]);
    expect(errorOf(after.jobs()[0])).toMatchObject({ code: "RELAYER_RESTARTED", retryable: true });

    const retry = await drive(deposit(after, "k1", amount));
    expect(retry.statusCode).toBe(200);
    expect(chain.applied()).toHaveLength(1);
  });

  it("[TM-DUR-05] más tiempo caído que la historia del RPC, con la secuencia sin consumir: caducó, y se prueba sin Horizon", async () => {
    const { chain, boot } = setup("expire");
    const before = await boot();
    const amount = freshAmount();
    chain.freezeAt = "send:after";
    await hang(chain, deposit(before, "k1", amount));
    before.kill();

    // La red nunca lo incluyó. Ocho días después el RPC solo recuerda la última
    // hora, y Horizon no sabe nada de ese hash.
    await advance(60_000);
    downtime(chain, 8 * DAY_MS);
    chain.horizonKnowsTransactions = false;
    chain.behavior = "ok";

    const after = await boot();
    await flush();
    expect(after.jobs()).toMatchObject([{ state: "failed", idempotencyKey: null }]);
    expect(errorOf(after.jobs()[0]).code).toBe("TX_EXPIRED");
    expect(after.journal.attempts(after.jobs()[0]?.id ?? 0)).toMatchObject([{ state: "expired" }]);

    const retry = await drive(deposit(after, "k1", amount));
    expect(retry.statusCode).toBe(200);
    expect(chain.applied()).toHaveLength(1);
    expect(chain.violations).toEqual([]);
  });

  it("[TM-DUR-05] si nadie puede decir qué pasó, la tarea queda en revisión: no se repite, no bloquea a las demás, el health lo dice y la cierra quien opera", async () => {
    const { chain, boot, file } = setup("ok");
    const before = await boot();
    const amount = freshAmount();
    chain.freezeAt = "send:after";
    await hang(chain, deposit(before, "k1", amount));
    before.kill();

    // La red sí aplicó el sobre. Pero el relayer vuelve ocho días después, el RPC
    // ya no conserva esa transacción y Horizon tampoco.
    await advance(6_000);
    const [applied] = chain.applied();
    expect(applied).toBeDefined();
    downtime(chain, 8 * DAY_MS);
    chain.horizonKnowsTransactions = false;

    const after = await boot();
    await flush();
    const [job] = after.jobs();
    expect(job).toMatchObject({ state: "needs_review", idempotencyKey: "k1" });

    // El reintento no ejecuta nada: dice que no se sabe, con el hash para comprobarlo.
    const retry = await drive(deposit(after, "k1", amount));
    expect(retry.statusCode).toBe(503);
    expect(retry.json<ErrorBody>().error).toMatchObject({
      code: "TX_OUTCOME_UNKNOWN",
      retryable: false,
      details: { txHash: applied?.hash, jobId: job?.id },
    });
    expect(chain.accountReads).toBe(1);

    const health = await drive(after.app.inject({ method: "GET", url: "/v1/health" }));
    expect(health.json()).toMatchObject({ ok: true, jobs: { inFlight: 0, needsReview: 1 } });

    // Otra operación pasa con normalidad: el sobre en duda ya no puede aplicarse.
    expect((await drive(deposit(after, "k2", freshAmount()))).statusCode).toBe(200);

    // Quien opera lo comprueba en un explorador y la cierra.
    const out: string[] = [];
    const io: CliIo = { env: {}, out: (line) => out.push(line), err: (line) => out.push(line) };
    expect(runCli(["jobs", "settle", String(job?.id), "--applied", "--ledger", String(applied?.ledger), "--db", file], io)).toBe(0);

    const settled = await drive(deposit(after, "k1", amount));
    expect(settled.statusCode).toBe(200);
    expect(settled.json()).toEqual({ ok: true, txHash: applied?.hash, ledger: applied?.ledger });
    expect(chain.applied()).toHaveLength(2);
    expect(chain.violations).toEqual([]);
  });
});
