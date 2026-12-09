/**
 * La recuperación (src/journal/resolve.ts): qué se concluye de un sobre que
 * quedó sin resultado, regla por regla, y con qué prueba. Lo que se comprueba
 * en casi todos los tests es lo mismo desde dos lados: que con la prueba se
 * asienta, y que sin ella el sobre sigue pendiente y nadie firma.
 */
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder, rpc as sdkRpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { isRelayerError } from "../../src/errors.js";
import {
  RETENTION_MARGIN_SECONDS,
  type ChainHistory,
  type ResolverRpc,
  createResolver,
  historyCovers,
} from "../../src/journal/resolve.js";
import { Journal, type StoredError, encodePayload } from "../../src/journal/store.js";
import { captureLogs } from "../helpers/app.js";
import { fakeClock, freshDatabase } from "../helpers/db.js";

type GetRes = sdkRpc.Api.GetTransactionResponse;
type SendRes = sdkRpc.Api.SendTransactionResponse;
const GetTxStatus = sdkRpc.Api.GetTransactionStatus;

/** Momento en que se firma el sobre de cada test (ms) y lo mismo en segundos. */
const T0 = 1_800_000_000_000;
const S0 = T0 / 1000;
const MAX_TIME = S0 + 30;
const DAY = 86_400;
/** Historia del RPC que empieza una semana antes de firmar: cubre la vida del sobre. */
const COVERS = S0 - 7 * DAY;
/** Historia que empieza después de firmar: no puede decir si el sobre se aplicó. */
const TOO_SHORT = S0 + 600;
/** Un cierre de ledger posterior al `maxTime` del sobre, y el número de ese ledger. */
const AFTER_MAX = MAX_TIME + 60;
const LEDGER = 2_000;

/** Nivel `error` de pino. */
const LOG_ERROR = 50;

const admin = Keypair.random();
const signer = Keypair.random();

const CONFIG = {
  networkPassphrase: Networks.TESTNET,
  adminPublicKey: admin.publicKey(),
  jobDeadlineMs: 70_000,
  rpcRequestTimeoutMs: 15_000,
  submitAttempts: 5,
  submitBackoffMs: 3_000,
};

/** Un sobre real, firmado, con la cuenta admin como origen. */
function envelope(opts: { accountSequence?: string; maxTime?: number; passphrase?: string } = {}) {
  const maxTime = opts.maxTime ?? MAX_TIME;
  const tx = new TransactionBuilder(new Account(admin.publicKey(), opts.accountSequence ?? "5000"), {
    fee: "1000",
    networkPassphrase: opts.passphrase ?? Networks.TESTNET,
    timebounds: { minTime: 0, maxTime },
  })
    .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "1" }))
    .build();
  tx.sign(signer);
  return { hash: Buffer.from(tx.hash()).toString("hex"), envelopeXdr: tx.toXDR(), sequence: tx.sequence, maxTime };
}

interface NotFoundOpts {
  latestClose?: number | string | undefined;
  latestLedger?: number | undefined;
  oldestClose?: number | string | undefined;
}

const notFound = (o: NotFoundOpts = {}): GetRes =>
  ({
    status: GetTxStatus.NOT_FOUND,
    txHash: "",
    latestLedger: "latestLedger" in o ? o.latestLedger : LEDGER,
    latestLedgerCloseTime: o.latestClose,
    oldestLedger: 1,
    oldestLedgerCloseTime: o.oldestClose,
  }) as unknown as GetRes;

/** El caso que más se repite: ya venció y la historia del RPC cubre la vida del sobre. */
const expiredCovered = (): GetRes => notFound({ latestClose: AFTER_MAX, oldestClose: COVERS });
/** Ya venció, pero la historia del RPC empieza después de que el sobre naciera. */
const expiredNotCovered = (o: NotFoundOpts = {}): GetRes => notFound({ latestClose: AFTER_MAX, oldestClose: TOO_SHORT, ...o });
/** Todavía puede aplicarse. */
const stillValid = (): GetRes => notFound({ latestClose: MAX_TIME - 20, oldestClose: COVERS });

const success = (ledger = 4_365_434): GetRes =>
  ({ status: GetTxStatus.SUCCESS, txHash: "", ledger, latestLedger: ledger, latestLedgerCloseTime: S0 + 5 }) as unknown as GetRes;

const failed = (ledger = 4_365_435): GetRes =>
  ({
    status: GetTxStatus.FAILED,
    txHash: "",
    ledger,
    latestLedger: ledger,
    latestLedgerCloseTime: S0 + 5,
    resultXdr: new xdr.TransactionResult({
      feeCharged: 100n,
      result: xdr.TransactionResultResult.txFailed([]),
      ext: xdr.TransactionResultExt.v0(),
    }),
  }) as unknown as GetRes;

const sendPending = (): SendRes => ({ status: "PENDING", hash: "", latestLedger: LEDGER, latestLedgerCloseTime: S0 });

/** RPC con guion: `gets` se consume en orden y, agotada, se repite `getDefault`. Un Error se lanza como corte de red. */
class ScriptRpc implements ResolverRpc {
  gets: Array<GetRes | Error> = [];
  getDefault: GetRes | Error = new Error("ScriptRpc: getTransaction sin guion");
  asked: string[] = [];
  sent: string[] = [];
  /** Respuestas de `sendTransaction`, en orden; agotadas, se repite `sendResult`. */
  sends: Array<SendRes | Error> = [];
  sendResult: SendRes | Error = sendPending();
  health: { status: string; latestLedger?: number; latestLedgerCloseTime?: string | number } | Error = new Error("getHealth caído");
  healthCalls = 0;
  /** Latencia simulada de cada llamada: avanza el reloj falso. */
  latencyMs = 0;
  tick: (ms: number) => void = () => undefined;

  async getTransaction(hash: string): Promise<GetRes> {
    this.tick(this.latencyMs);
    this.asked.push(hash);
    const next = this.gets.shift() ?? this.getDefault;
    if (next instanceof Error) throw next;
    return next;
  }
  async sendTransaction(tx: { toXDR(): string }): Promise<SendRes> {
    this.tick(this.latencyMs);
    this.sent.push(tx.toXDR());
    const next = this.sends.shift() ?? this.sendResult;
    if (next instanceof Error) throw next;
    return next;
  }
  async getHealth(): Promise<{ status: string; latestLedger?: number; latestLedgerCloseTime?: string | number }> {
    this.tick(this.latencyMs);
    this.healthCalls += 1;
    if (this.health instanceof Error) throw this.health;
    return this.health;
  }
}

function setup(opts: { envelope?: ReturnType<typeof envelope> } = {}) {
  const clock = fakeClock(T0);
  const journal = new Journal(freshDatabase(), { now: clock.now });
  const rpc = new ScriptRpc();
  rpc.tick = clock.advance;
  const history = {
    accountSequence: vi.fn<ChainHistory["accountSequence"]>(async () => {
      throw new Error("nadie debería leer la cuenta en este test");
    }),
    transaction: vi.fn<ChainHistory["transaction"]>(async () => {
      throw new Error("nadie debería preguntar a Horizon en este test");
    }),
  };
  const logs = captureLogs();
  const sleeps: number[] = [];
  const resolver = createResolver({
    journal,
    rpc,
    history,
    config: CONFIG,
    logger: logs.logger,
    now: clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.advance(ms);
    },
  });

  // Una tarea con su sobre firmado en T0 y sin resultado.
  const env = opts.envelope ?? envelope();
  const jobId = journal.accept({
    kind: "faucet",
    scope: "faucet",
    idempotencyKey: "k1",
    requestHash: "h1",
    payload: encodePayload({ address: "GABC" }, { method: "payment" }),
    ttlMs: DAY * 1000,
  });
  journal.forJob(jobId).signed(env);

  const job = () => journal.get(jobId);
  const attempt = () => journal.attempts(jobId)[0];
  const jobError = (): StoredError => JSON.parse(job()?.error ?? "null") as StoredError;
  return { clock, journal, rpc, history, logs, sleeps, resolver, env, jobId, job, attempt, jobError };
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("se esperaba un rechazo");
}

/** El error con el que la cabeza de una tarea se niega a firmar. */
function expectSigningBlocked(e: unknown): void {
  expect(isRelayerError(e)).toBe(true);
  expect(e).toMatchObject({ code: "TX_TIMEOUT", retryable: true, details: { txHash: null, stage: "pending" } });
}

describe("historyCovers", () => {
  it("la historia cubre la vida del sobre si empieza al menos una hora antes de que se firmara", () => {
    expect(RETENTION_MARGIN_SECONDS).toBe(3_600);
    const attempt = { createdAt: T0 };
    expect(historyCovers(S0 - RETENTION_MARGIN_SECONDS, attempt)).toBe(true);
    expect(historyCovers(S0 - RETENTION_MARGIN_SECONDS + 1, attempt)).toBe(false);
    expect(historyCovers(S0 + 1, attempt)).toBe(false);
  });

  it("sin el dato no cubre", () => {
    expect(historyCovers(undefined, { createdAt: T0 })).toBe(false);
  });
});

describe("clearBeforeSigning: la cabeza de cada tarea", () => {
  it("sin sobre pendiente no toca la red", async () => {
    const { resolver, journal, rpc, env } = setup();
    journal.resolve(env.hash, { state: "success", ledger: 1 });
    await resolver.clearBeforeSigning();
    expect(rpc.asked).toEqual([]);
    expect(rpc.healthCalls).toBe(0);
  });

  it("[regla 1] si la red ya lo aplicó, lo asienta con UNA consulta y deja firmar", async () => {
    const { resolver, rpc, env, job, attempt } = setup();
    rpc.gets = [success(4_400_001)];
    await resolver.clearBeforeSigning();

    expect(rpc.asked).toEqual([env.hash]);
    expect(attempt()).toMatchObject({ state: "success", ledger: 4_400_001 });
    expect(job()?.state).toBe("succeeded");
    expect(JSON.parse(job()?.result ?? "null")).toEqual({ txHash: env.hash, ledger: 4_400_001, method: "payment" });
  });

  it("[regla 1] si se aplicó con fallo, la tarea queda fallida y deja firmar", async () => {
    const { resolver, rpc, job, attempt, jobError } = setup();
    rpc.gets = [failed(4_400_002)];
    await resolver.clearBeforeSigning();

    expect(attempt()).toMatchObject({ state: "failed", ledger: 4_400_002, txResult: "txFailed" });
    expect(job()).toMatchObject({ state: "failed", idempotencyKey: null });
    expect(jobError()).toMatchObject({ code: "TX_FAILED", retryable: false });
  });

  it("[regla 3] vencido y con la historia del RPC cubriendo su vida: caducó, y deja firmar", async () => {
    const { resolver, rpc, job, attempt, jobError, history } = setup();
    rpc.gets = [expiredCovered()];
    await resolver.clearBeforeSigning();

    expect(attempt()?.state).toBe("expired");
    expect(job()).toMatchObject({ state: "failed", idempotencyKey: null });
    expect(jobError()).toMatchObject({ code: "TX_EXPIRED", retryable: true });
    expect(history.accountSequence).not.toHaveBeenCalled();
  });

  it("[TM-DUR-05] mientras el sobre todavía puede aplicarse no deja firmar, y no reenvía ni insiste", async () => {
    const { resolver, rpc, job, attempt } = setup();
    rpc.getDefault = stillValid();
    expectSigningBlocked(await rejection(resolver.clearBeforeSigning()));

    expect(rpc.asked).toHaveLength(1);
    expect(rpc.sent).toEqual([]);
    expect(attempt()?.state).toBe("pending");
    expect(job()?.state).toBe("in_flight");
  });

  it("[TM-DUR-05] vencido pero con una historia que no cubre su vida: una sola consulta no basta, no deja firmar", async () => {
    const { resolver, rpc, attempt, history } = setup();
    rpc.getDefault = expiredNotCovered();
    expectSigningBlocked(await rejection(resolver.clearBeforeSigning()));

    expect(rpc.asked).toHaveLength(1);
    expect(attempt()?.state).toBe("pending");
    // Leer la cuenta y preguntar a Horizon queda para `settle`, fuera del turno de esta tarea.
    expect(history.accountSequence).not.toHaveBeenCalled();
    expect(history.transaction).not.toHaveBeenCalled();
  });

  it("[TM-DUR-05] con el RPC caído no deja firmar", async () => {
    const { resolver, rpc, attempt, logs } = setup();
    rpc.getDefault = new Error("ECONNREFUSED 10.0.0.7:443");
    expectSigningBlocked(await rejection(resolver.clearBeforeSigning()));

    expect(rpc.asked).toHaveLength(1);
    expect(attempt()?.state).toBe("pending");
    expect(logs.lines().some((l) => l["msg"] === "hay un sobre anterior sin resultado y todavía no se puede asentar: no se firma nada nuevo")).toBe(true);
  });

  it("[TM-DUR-05] una respuesta sin la hora de la red no prueba nada: no deja firmar ni hace más llamadas", async () => {
    const { resolver, rpc, attempt } = setup();
    rpc.getDefault = notFound({ oldestClose: COVERS });
    rpc.health = { status: "healthy", latestLedger: LEDGER, latestLedgerCloseTime: String(AFTER_MAX) };
    expectSigningBlocked(await rejection(resolver.clearBeforeSigning()));

    expect(rpc.asked).toHaveLength(1);
    expect(rpc.healthCalls).toBe(0);
    expect(attempt()?.state).toBe("pending");
  });
});

describe("settle: insistir hasta saber", () => {
  it("sin sobre pendiente responde enseguida, sin tocar la red", async () => {
    const { resolver, journal, rpc, env } = setup();
    journal.resolve(env.hash, { state: "expired" });
    await expect(resolver.settle()).resolves.toEqual({ pending: false });
    expect(rpc.asked).toEqual([]);
  });

  it("[regla 1] aplicado: la tarea queda con el resultado que tuvo en la cadena", async () => {
    const { resolver, rpc, env, job, logs } = setup();
    rpc.gets = [success(4_400_010)];
    await expect(resolver.settle()).resolves.toEqual({ pending: false });

    expect(job()?.state).toBe("succeeded");
    expect(JSON.parse(job()?.result ?? "null")).toMatchObject({ txHash: env.hash, ledger: 4_400_010 });
    expect(logs.lines().find((l) => l["msg"] === "recuperación: sobre pendiente asentado")).toMatchObject({
      txHash: env.hash,
      attempt: "success",
      job: "succeeded",
      proof: "getTransaction",
    });
  });

  it("[regla 1] aplicado con fallo: la tarea queda fallida con TX_FAILED", async () => {
    const { resolver, rpc, job, jobError } = setup();
    rpc.gets = [failed()];
    await expect(resolver.settle()).resolves.toEqual({ pending: false });
    expect(job()?.state).toBe("failed");
    expect(jobError()).toMatchObject({ code: "TX_FAILED", details: { txResult: "txFailed" } });
  });

  it("[TM-DUR-05] [regla 2] mientras puede aplicarse reenvía EL MISMO sobre, una sola vez, y sigue preguntando hasta que aparece", async () => {
    const { resolver, rpc, env, job, sleeps } = setup();
    rpc.gets = [stillValid(), stillValid(), stillValid(), success(4_400_020)];
    await expect(resolver.settle()).resolves.toEqual({ pending: false });

    // Byte a byte el sobre que se firmó: nada se construye ni se firma aquí.
    expect(rpc.sent).toEqual([env.envelopeXdr]);
    expect(rpc.asked).toEqual([env.hash, env.hash, env.hash, env.hash]);
    expect(sleeps).toEqual([3_000, 3_000, 3_000]);
    expect(job()?.state).toBe("succeeded");
  });

  it("[regla 2] que el reenvío falle no cambia nada: se sigue preguntando", async () => {
    const { resolver, rpc, job } = setup();
    rpc.sendResult = new Error("socket hang up");
    rpc.gets = [stillValid(), success()];
    await expect(resolver.settle()).resolves.toEqual({ pending: false });
    expect(rpc.sent).toHaveLength(1);
    expect(job()?.state).toBe("succeeded");
  });

  it("[regla 2] un reenvío que no llegó (corte de red, o el RPC pide reintentar más tarde) se repite en la pasada siguiente; en cuanto llega, ya no", async () => {
    const { resolver, rpc, env, job } = setup();
    rpc.sends = [
      new Error("socket hang up"),
      { status: "TRY_AGAIN_LATER", hash: "", latestLedger: LEDGER, latestLedgerCloseTime: S0 },
      sendPending(),
    ];
    rpc.gets = [stillValid(), stillValid(), stillValid(), stillValid(), stillValid(), success()];
    await expect(resolver.settle()).resolves.toEqual({ pending: false });

    // Tres envíos, siempre del mismo sobre: los dos que no llegaron y el que sí. En las dos pasadas siguientes, ninguno.
    expect(rpc.sent).toEqual([env.envelopeXdr, env.envelopeXdr, env.envelopeXdr]);
    expect(rpc.asked).toHaveLength(6);
    expect(job()?.state).toBe("succeeded");
  });

  it("[regla 2] lo que conteste la red al reenvío no prueba nada: un ERROR no asienta el sobre", async () => {
    const { resolver, rpc, attempt } = setup();
    rpc.sendResult = {
      status: "ERROR",
      hash: "",
      latestLedger: LEDGER,
      latestLedgerCloseTime: S0,
      errorResult: new xdr.TransactionResult({
        feeCharged: 100n,
        result: xdr.TransactionResultResult.txBadSeq(),
        ext: xdr.TransactionResultExt.v0(),
      }),
    };
    rpc.gets = [stillValid()];
    rpc.getDefault = new Error("RPC caído");
    await expect(resolver.settle()).resolves.toEqual({ pending: true });
    expect(attempt()?.state).toBe("pending");
  });

  it("[reglas 2 y 3] si la red nunca lo recibe, se espera a que venza y solo entonces se declara caducado", async () => {
    const { resolver, rpc, job, attempt, jobError } = setup();
    // El último cierre va llegando a `maxTime`: igual a `maxTime` todavía no es prueba.
    rpc.gets = [
      notFound({ latestClose: MAX_TIME - 6, oldestClose: COVERS }),
      notFound({ latestClose: MAX_TIME, oldestClose: COVERS }),
      notFound({ latestClose: MAX_TIME + 1, oldestClose: COVERS }),
    ];
    await expect(resolver.settle()).resolves.toEqual({ pending: false });

    expect(rpc.asked).toHaveLength(3);
    expect(attempt()).toMatchObject({ state: "expired", txResult: "txTooLate" });
    expect(job()).toMatchObject({ state: "failed", idempotencyKey: null });
    expect(jobError()).toMatchObject({ code: "TX_EXPIRED", retryable: true });
  });

  it("[reglas 2 y 3] un sobre cuyo reenvío está vetado no se reenvía: solo se pregunta por él y, cuando vence, se declara caducado", async () => {
    const { resolver, journal, rpc, env, jobId, job, attempt, jobError, logs, sleeps } = setup();
    const asked: Array<[number, string]> = [];
    journal.guardResend((a) => {
      asked.push([a.jobId, a.txHash]);
      return false;
    });
    rpc.gets = [stillValid(), stillValid(), notFound({ latestClose: MAX_TIME + 1, oldestClose: COVERS })];
    await expect(resolver.settle()).resolves.toEqual({ pending: false });

    // Nada sale a la red: las tres llamadas son consultas por el hash.
    expect(rpc.sent).toEqual([]);
    expect(rpc.asked).toEqual([env.hash, env.hash, env.hash]);
    expect(sleeps).toEqual([3_000, 3_000]);
    // El veto se pregunta cada vez que tocaría reenviar, con el sobre que quedó pendiente.
    expect(asked).toEqual([
      [jobId, env.hash],
      [jobId, env.hash],
    ]);
    // Y se cierra con la misma prueba que cualquier sobre vencido.
    expect(attempt()).toMatchObject({ state: "expired", txResult: "txTooLate" });
    expect(job()).toMatchObject({ state: "failed", idempotencyKey: null });
    expect(jobError()).toMatchObject({ code: "TX_EXPIRED", retryable: true });
    // Se avisa una vez, no en cada consulta.
    const warned = logs.lines().filter((l) => String(l["msg"]).startsWith("recuperación: el sobre pendiente no se reenvía"));
    expect(warned).toMatchObject([{ jobId, txHash: env.hash }]);
  });

  it("[regla 1] que el reenvío esté vetado no impide asentar lo que diga la red: si el sobre ya había salido y se aplicó, consta como aplicado", async () => {
    const { resolver, journal, rpc, env, job } = setup();
    journal.guardResend(() => false);
    rpc.gets = [stillValid(), success(4_400_030)];
    await expect(resolver.settle()).resolves.toEqual({ pending: false });

    expect(rpc.sent).toEqual([]);
    expect(job()?.state).toBe("succeeded");
    expect(JSON.parse(job()?.result ?? "null")).toMatchObject({ txHash: env.hash, ledger: 4_400_030 });
  });

  it("[TM-DUR-05] [regla 2] vetado y sin prueba de que venció, el sobre sigue pendiente pasada tras pasada, y nadie firma", async () => {
    const { resolver, journal, rpc, attempt } = setup();
    journal.guardResend(() => false);
    rpc.getDefault = stillValid();
    await expect(resolver.settle()).resolves.toEqual({ pending: true });
    await expect(resolver.settle()).resolves.toEqual({ pending: true });

    expect(rpc.sent).toEqual([]);
    expect(attempt()?.state).toBe("pending");
    expectSigningBlocked(await rejection(resolver.clearBeforeSigning()));
  });

  it("[regla 2] el veto se pregunta justo antes de reenviar: si deja de vetarse, el sobre se reenvía, y una vez entregado no se pregunta más", async () => {
    const { resolver, journal, rpc, env, job } = setup();
    let calls = 0;
    journal.guardResend(() => (calls += 1) > 1);
    rpc.gets = [stillValid(), stillValid(), stillValid(), success()];
    await expect(resolver.settle()).resolves.toEqual({ pending: false });

    expect(rpc.sent).toEqual([env.envelopeXdr]);
    expect(calls).toBe(2);
    expect(job()?.state).toBe("succeeded");
  });

  it("[TM-DUR-05] una hora que no es un número positivo vale lo mismo que ninguna: no prueba que el sobre venciera", async () => {
    for (const bogus of ["0", "-5", "mañana", Number.NaN]) {
      const { resolver, rpc, attempt } = setup();
      rpc.getDefault = notFound({ latestClose: bogus, oldestClose: COVERS });
      await expect(resolver.settle()).resolves.toEqual({ pending: true });
      expect(attempt()?.state).toBe("pending");
      // Se intentó suplir con `getHealth` (que en este test no contesta) y no se concluyó nada.
      expect(rpc.healthCalls).toBeGreaterThan(0);
    }
  });

  it("[regla 3] las horas llegan como texto (así las manda el RPC) y se comparan como números", async () => {
    const { resolver, rpc, attempt } = setup();
    rpc.gets = [notFound({ latestClose: String(AFTER_MAX), oldestClose: String(COVERS) })];
    await expect(resolver.settle()).resolves.toEqual({ pending: false });
    expect(attempt()?.state).toBe("expired");
  });

  it("[regla 4] la historia no alcanza y la secuencia de la cuenta es menor que la del sobre: nunca se consumió, caducó", async () => {
    const { resolver, rpc, history, env, attempt, job, logs } = setup();
    rpc.gets = [expiredNotCovered({ latestLedger: LEDGER })];
    // La cuenta sigue en 5000 y el sobre llevaba la 5001, leída en el mismo ledger que probó el vencimiento.
    history.accountSequence.mockResolvedValue({ sequence: "5000", ledger: LEDGER });
    await expect(resolver.settle()).resolves.toEqual({ pending: false });

    expect(env.sequence).toBe("5001");
    expect(history.accountSequence).toHaveBeenCalledWith(admin.publicKey());
    expect(history.transaction).not.toHaveBeenCalled();
    expect(attempt()?.state).toBe("expired");
    expect(job()?.state).toBe("failed");
    expect(logs.lines().find((l) => l["msg"] === "recuperación: sobre pendiente asentado")).toMatchObject({
      proof: "la secuencia del sobre nunca se consumió",
    });
  });

  it("[TM-DUR-05] [regla 4] una secuencia leída en un ledger anterior al vencimiento no prueba nada: sigue pendiente", async () => {
    const { resolver, rpc, history, attempt, logs } = setup();
    rpc.getDefault = expiredNotCovered({ latestLedger: LEDGER });
    // Réplica atrasada: muestra la secuencia de antes aunque el sobre se hubiera aplicado después.
    history.accountSequence.mockResolvedValue({ sequence: "5000", ledger: LEDGER - 1 });
    await expect(resolver.settle()).resolves.toEqual({ pending: true });

    expect(attempt()?.state).toBe("pending");
    expect(history.transaction).not.toHaveBeenCalled();
    expect(
      logs.lines().find((l) => String(l["msg"]).startsWith("recuperación: la secuencia de la cuenta se leyó en un ledger anterior")),
    ).toMatchObject({ readAtLedger: LEDGER - 1, expiredAtLedger: LEDGER });
  });

  it("[regla 4] la secuencia sí se consumió y Horizon conoce el hash: vale lo que diga Horizon", async () => {
    for (const [successful, state, jobState] of [
      [true, "success", "succeeded"],
      [false, "failed", "failed"],
    ] as const) {
      const { resolver, rpc, history, env, attempt, job } = setup();
      rpc.gets = [expiredNotCovered()];
      history.accountSequence.mockResolvedValue({ sequence: "5001", ledger: LEDGER });
      history.transaction.mockResolvedValue({ successful, ledger: 3_900_000 });
      await expect(resolver.settle()).resolves.toEqual({ pending: false });

      expect(history.transaction).toHaveBeenCalledWith(env.hash);
      expect(attempt()).toMatchObject({ state, ledger: 3_900_000 });
      expect(job()?.state).toBe(jobState);
    }
  });

  it("[TM-DUR-05] [regla 5] secuencia consumida y nadie conoce el hash: no se supone nada, la tarea queda en revisión", async () => {
    const { resolver, rpc, history, env, attempt, job, jobError, jobId, logs } = setup();
    rpc.gets = [expiredNotCovered()];
    history.accountSequence.mockResolvedValue({ sequence: "5007", ledger: LEDGER + 3 });
    history.transaction.mockResolvedValue(undefined);
    await expect(resolver.settle()).resolves.toEqual({ pending: false });

    expect(attempt()?.state).toBe("unknown");
    expect(job()).toMatchObject({ state: "needs_review", idempotencyKey: "k1", result: null });
    expect(jobError()).toMatchObject({ code: "TX_OUTCOME_UNKNOWN", retryable: false, details: { txHash: env.hash, jobId } });
    const line = logs.lines().find((l) => l["level"] === LOG_ERROR);
    expect(line).toMatchObject({ jobId, txHash: env.hash, proof: "ni el RPC ni Horizon conocen el hash" });
    expect(String(line?.["msg"])).toContain("raiz-relayer jobs settle");
  });

  it("[regla 4] si la cuenta ya no existe, la secuencia no dice nada: decide Horizon", async () => {
    const { resolver, rpc, history, job } = setup();
    rpc.gets = [expiredNotCovered()];
    history.accountSequence.mockResolvedValue({ sequence: undefined, ledger: LEDGER });
    history.transaction.mockResolvedValue({ successful: true, ledger: 3_900_001 });
    await expect(resolver.settle()).resolves.toEqual({ pending: false });
    expect(job()?.state).toBe("succeeded");
  });

  it("[TM-DUR-05] [regla 4] sin número de ledger no se sabe de cuándo es la secuencia: no se usa como prueba, decide Horizon", async () => {
    const { resolver, rpc, history, job } = setup();
    rpc.gets = [expiredNotCovered({ latestLedger: undefined })];
    history.accountSequence.mockResolvedValue({ sequence: "5000", ledger: LEDGER });
    history.transaction.mockResolvedValue(undefined);
    await expect(resolver.settle()).resolves.toEqual({ pending: false });

    // Con la secuencia sin consumir habría dicho "caducó"; sin poder situar la lectura, no lo dice.
    expect(job()?.state).toBe("needs_review");
  });

  it("[TM-DUR-05] [regla 4] si no se puede leer la cuenta o Horizon no contesta, no se concluye nada", async () => {
    const cases: Array<(h: ReturnType<typeof setup>["history"]) => void> = [
      (h) => h.accountSequence.mockRejectedValue(new Error("ECONNRESET")),
      (h) => {
        h.accountSequence.mockResolvedValue({ sequence: "5001", ledger: LEDGER });
        h.transaction.mockRejectedValue(new Error("Horizon 503"));
      },
    ];
    for (const arrange of cases) {
      const { resolver, rpc, history, attempt, job } = setup();
      rpc.getDefault = expiredNotCovered();
      arrange(history);
      await expect(resolver.settle()).resolves.toEqual({ pending: true });
      expect(attempt()?.state).toBe("pending");
      expect(job()?.state).toBe("in_flight");
    }
  });

  it("[regla 4] si el sobre guardado no se puede leer, la cuenta que se mira es la del admin", async () => {
    const foreign = envelope({ passphrase: Networks.PUBLIC });
    const { resolver, rpc, history, attempt } = setup({ envelope: foreign });
    rpc.gets = [expiredNotCovered()];
    history.accountSequence.mockResolvedValue({ sequence: "5000", ledger: LEDGER });
    await expect(resolver.settle()).resolves.toEqual({ pending: false });
    expect(history.accountSequence).toHaveBeenCalledWith(admin.publicKey());
    expect(attempt()?.state).toBe("expired");
  });

  it("[regla 4] la cuenta que se lee es el origen del sobre guardado", async () => {
    const other = Keypair.random();
    const tx = new TransactionBuilder(new Account(other.publicKey(), "77"), {
      fee: "1000",
      networkPassphrase: Networks.TESTNET,
      timebounds: { minTime: 0, maxTime: MAX_TIME },
    })
      .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "1" }))
      .build();
    tx.sign(signer);
    const env = { hash: Buffer.from(tx.hash()).toString("hex"), envelopeXdr: tx.toXDR(), sequence: tx.sequence, maxTime: MAX_TIME };
    const { resolver, rpc, history } = setup({ envelope: env });
    rpc.gets = [expiredNotCovered()];
    history.accountSequence.mockResolvedValue({ sequence: "77", ledger: LEDGER });
    await resolver.settle();
    expect(history.accountSequence).toHaveBeenCalledWith(other.publicKey());
  });
});

describe("settle: la hora de la red (D-18)", () => {
  it("[D-18] si `getTransaction` no trae la hora del último ledger, se pide a `getHealth`", async () => {
    const { resolver, rpc, attempt } = setup();
    rpc.gets = [notFound({ oldestClose: COVERS }), notFound({ oldestClose: COVERS })];
    rpc.health = { status: "healthy", latestLedger: LEDGER, latestLedgerCloseTime: String(AFTER_MAX) };
    await expect(resolver.settle()).resolves.toEqual({ pending: false });

    expect(rpc.healthCalls).toBe(1);
    expect(attempt()?.state).toBe("expired");
  });

  it("[TM-DUR-05] con la hora de `getHealth` se vuelve a preguntar por el hash: si se aplicó entre las dos llamadas, consta como aplicado", async () => {
    const { resolver, rpc, attempt, job } = setup();
    // 1.ª consulta: todavía no está. Después, `getHealth` ya ve un cierre
    // posterior a `maxTime`. Si se concluyera con esas dos respuestas, un sobre
    // aplicado en medio se daría por caducado.
    rpc.gets = [notFound({ oldestClose: COVERS }), success(4_400_030)];
    rpc.health = { status: "healthy", latestLedger: LEDGER, latestLedgerCloseTime: String(AFTER_MAX) };
    await expect(resolver.settle()).resolves.toEqual({ pending: false });

    expect(rpc.asked).toHaveLength(2);
    expect(attempt()).toMatchObject({ state: "success", ledger: 4_400_030 });
    expect(job()?.state).toBe("succeeded");
  });

  it("[TM-DUR-05] la hora de `getHealth` solo vale si quien dice NOT_FOUND ya vio ese ledger: una réplica atrasada, o una respuesta sin número de ledger, no prueba nada", async () => {
    // Detrás de un balanceador: un nodo al día contesta `getHealth` y otro, atrasado,
    // `getTransaction`. El atrasado todavía no sabe si el sobre se aplicó.
    for (const latestLedger of [LEDGER - 1, undefined]) {
      const { resolver, rpc, history, attempt, job } = setup();
      rpc.getDefault = notFound({ oldestClose: COVERS, latestLedger });
      rpc.health = { status: "healthy", latestLedger: LEDGER, latestLedgerCloseTime: String(AFTER_MAX) };
      await expect(resolver.settle()).resolves.toEqual({ pending: true });

      expect(rpc.healthCalls).toBeGreaterThan(0);
      expect(attempt()?.state).toBe("pending");
      expect(job()?.state).toBe("in_flight");
      expect(rpc.sent).toEqual([]);
      expect(history.accountSequence).not.toHaveBeenCalled();
    }
    // Tampoco si es `getHealth` quien no dice de qué ledger habla.
    const { resolver, rpc, attempt } = setup();
    rpc.getDefault = notFound({ oldestClose: COVERS });
    rpc.health = { status: "healthy", latestLedgerCloseTime: String(AFTER_MAX) };
    await expect(resolver.settle()).resolves.toEqual({ pending: true });
    expect(attempt()?.state).toBe("pending");
  });

  it("[regla 4] el ledger que prueba el vencimiento puede ser el de `getHealth`", async () => {
    const { resolver, rpc, history, attempt } = setup();
    const caughtUp = () => notFound({ oldestClose: TOO_SHORT, latestLedger: LEDGER + 50 });
    rpc.gets = [caughtUp(), caughtUp()];
    rpc.health = { status: "healthy", latestLedger: LEDGER + 50, latestLedgerCloseTime: String(AFTER_MAX) };
    history.accountSequence.mockResolvedValueOnce({ sequence: "5000", ledger: LEDGER + 49 });
    await expect(resolver.settle()).resolves.toEqual({ pending: true });
    expect(attempt()?.state).toBe("pending");

    rpc.gets = [caughtUp(), caughtUp()];
    history.accountSequence.mockResolvedValueOnce({ sequence: "5000", ledger: LEDGER + 50 });
    await expect(resolver.settle()).resolves.toEqual({ pending: false });
    expect(attempt()?.state).toBe("expired");
  });

  it("[TM-DUR-05] sin la hora de la red en ninguna respuesta no se concluye nada: reintenta con espera y se rinde", async () => {
    const { resolver, rpc, attempt, sleeps } = setup();
    rpc.getDefault = notFound({ oldestClose: COVERS });
    rpc.health = { status: "healthy", latestLedger: LEDGER };
    await expect(resolver.settle()).resolves.toEqual({ pending: true });

    expect(attempt()?.state).toBe("pending");
    expect(rpc.sent).toEqual([]);
    expect(sleeps).toEqual([3_000, 3_000, 3_000, 3_000]);
  });

  it("[TM-DUR-05] si `getHealth` falla tampoco se concluye nada", async () => {
    const { resolver, rpc, attempt } = setup();
    rpc.getDefault = notFound({ oldestClose: COVERS });
    rpc.health = new Error("ETIMEDOUT");
    await expect(resolver.settle()).resolves.toEqual({ pending: true });
    expect(rpc.healthCalls).toBe(CONFIG.submitAttempts);
    expect(attempt()?.state).toBe("pending");
  });
});

describe("settle: cuando no se puede preguntar", () => {
  it("[TM-DUR-05] con el RPC caído reintenta con espera, se rinde tras `submitAttempts` y el sobre sigue pendiente", async () => {
    const { resolver, rpc, attempt, job, sleeps } = setup();
    rpc.getDefault = new Error("ECONNREFUSED");
    await expect(resolver.settle()).resolves.toEqual({ pending: true });

    expect(rpc.asked).toHaveLength(CONFIG.submitAttempts);
    expect(sleeps).toEqual([3_000, 3_000, 3_000, 3_000]);
    expect(attempt()?.state).toBe("pending");
    expect(job()?.state).toBe("in_flight");
  });

  it("un corte pasajero no agota los reintentos: al volver la red se asienta", async () => {
    const { resolver, rpc, job } = setup();
    rpc.gets = [new Error("ECONNRESET"), new Error("ECONNRESET"), success()];
    await expect(resolver.settle()).resolves.toEqual({ pending: false });
    expect(job()?.state).toBe("succeeded");
  });

  it("la red dice que se aplicó pero no dice en qué ledger: no se anota todavía, y se avisa", async () => {
    const { resolver, rpc, attempt, job, logs } = setup();
    rpc.getDefault = { ...success(), ledger: undefined } as unknown as GetRes;
    await expect(resolver.settle()).resolves.toEqual({ pending: true });

    expect(attempt()?.state).toBe("pending");
    expect(job()?.state).toBe("in_flight");
    expect(logs.text()).toContain("la red dice que el sobre se aplicó pero no dice en qué ledger");
    // En cuanto la respuesta trae el ledger, se asienta.
    rpc.getDefault = success();
    await expect(resolver.settle()).resolves.toEqual({ pending: false });
    expect(job()?.state).toBe("succeeded");
  });

  it("un estado que el SDK no conoce no prueba nada", async () => {
    const { resolver, rpc, attempt } = setup();
    rpc.getDefault = { status: "ARCHIVED", latestLedger: LEDGER, latestLedgerCloseTime: AFTER_MAX } as unknown as GetRes;
    await expect(resolver.settle()).resolves.toEqual({ pending: true });
    expect(attempt()?.state).toBe("pending");
  });

  it("respeta el presupuesto de una tarea: no empieza una llamada que no quepa entera", async () => {
    // Sobre con un `maxTime` lejano (reloj de la máquina adelantado al firmar):
    // durante todo el presupuesto la respuesta es "todavía puede aplicarse".
    const env = envelope({ maxTime: MAX_TIME + 86_400 });
    const { resolver, rpc, clock, attempt } = setup({ envelope: env });
    rpc.getDefault = notFound({ latestClose: S0 + 100, oldestClose: COVERS });
    rpc.latencyMs = CONFIG.rpcRequestTimeoutMs;
    await expect(resolver.settle()).resolves.toEqual({ pending: true });

    // Termina dentro del plazo de una tarea, sin dejar una llamada colgando más allá.
    expect(clock.now() - T0).toBeLessThanOrEqual(CONFIG.jobDeadlineMs);
    expect(rpc.sent).toHaveLength(1);
    expect(attempt()?.state).toBe("pending");
  });

  it("si el reenvío se come el presupuesto, la pasada termina ahí con el sobre pendiente", async () => {
    const { resolver, rpc, clock, attempt, sleeps } = setup();
    rpc.getDefault = stillValid();
    // Dos llamadas de 35 s: la consulta deja presupuesto para el reenvío, y el reenvío lo agota.
    rpc.latencyMs = 35_000;
    await expect(resolver.settle()).resolves.toEqual({ pending: true });

    expect(rpc.asked).toHaveLength(1);
    expect(rpc.sent).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(clock.now() - T0).toBe(CONFIG.jobDeadlineMs);
    expect(attempt()?.state).toBe("pending");
  });

  it("[TM-DUR-05] sin presupuesto para las lecturas de respaldo no se empiezan: el sobre sigue pendiente y se decide en otra pasada", async () => {
    const { resolver, rpc, history, attempt } = setup();
    rpc.getDefault = expiredNotCovered();
    // La consulta tarda 56 s: quedan 14 s, menos que el timeout de una llamada.
    rpc.latencyMs = 56_000;
    await expect(resolver.settle()).resolves.toEqual({ pending: true });

    expect(rpc.asked).toHaveLength(1);
    expect(history.accountSequence).not.toHaveBeenCalled();
    expect(history.transaction).not.toHaveBeenCalled();
    expect(attempt()?.state).toBe("pending");
  });

  it("el error JSON-RPC del nodo (el SDK lo rechaza como objeto plano) llega al log con su mensaje, no como \"[object Object]\"", async () => {
    const { resolver, rpc, attempt, logs } = setup();
    rpc.getTransaction = async (hash) => {
      rpc.asked.push(hash);
      return Promise.reject({ code: -32603, message: "internal error: node is catching up" });
    };
    await expect(resolver.settle()).resolves.toEqual({ pending: true });

    expect(rpc.asked).toHaveLength(CONFIG.submitAttempts);
    expect(attempt()?.state).toBe("pending");
    expect(logs.text()).toContain("internal error: node is catching up");
    expect(logs.text()).not.toContain("[object Object]");
  });

  it("de un rechazo solo va al log su mensaje: un objeto sin mensaje no se vuelca (podría llevar dentro la petición, con el sobre)", async () => {
    const { resolver, rpc, env, logs } = setup();
    const rejections: unknown[] = ["corte a secas", { config: { data: env.envelopeXdr } }];
    rpc.getTransaction = async (hash) => {
      rpc.asked.push(hash);
      return Promise.reject(rejections[rpc.asked.length - 1] ?? rejections[1]);
    };
    await expect(resolver.settle()).resolves.toEqual({ pending: true });

    expect(rpc.asked).toHaveLength(CONFIG.submitAttempts);
    expect(logs.text()).toContain("corte a secas");
    expect(logs.text()).not.toContain(env.envelopeXdr);
  });

  it("un sobre guardado que no corresponde a su hash en esta red no se reenvía, y se avisa", async () => {
    const foreign = envelope({ passphrase: Networks.PUBLIC });
    const { resolver, rpc, attempt, logs } = setup({ envelope: foreign });
    rpc.gets = [stillValid(), expiredCovered()];
    await expect(resolver.settle()).resolves.toEqual({ pending: false });

    expect(rpc.sent).toEqual([]);
    expect(attempt()?.state).toBe("expired");
    expect(logs.lines().some((l) => l["level"] === LOG_ERROR && String(l["msg"]).includes("no corresponde a su hash"))).toBe(true);
  });

  it("ningún log lleva el sobre: solo el hash y el número de tarea", async () => {
    const { resolver, rpc, env, logs } = setup();
    rpc.gets = [stillValid(), new Error("ECONNRESET"), expiredNotCovered()];
    rpc.getDefault = expiredNotCovered();
    await resolver.settle();
    expect(logs.text()).toContain(env.hash);
    expect(logs.text()).not.toContain(env.envelopeXdr);
  });
});
