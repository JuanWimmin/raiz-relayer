/**
 * El bucle de envío (src/stellar/submit.ts) frente a lo que puede pasar ENTRE el
 * relayer y el nodo. Los tres primeros vienen de la revisión adversarial de
 * TM-DUR-05; los de txTooLate y txInsufficientFee, de extender después la misma
 * regla a esas dos respuestas. Con el código anterior a cada cambio, fallaban.
 *
 * Todo corre con la app, el servicio y el diario REALES sobre una base en disco
 * y la red de mentira de test/helpers/chain.ts con sus reglas intactas: cada
 * sobre se aplica como mucho una vez, en su secuencia y antes de su `maxTime`, y
 * a cada envío contesta en el orden de stellar-core, salvo el baneo, que no
 * modela: un nodo al día que ya aplicó el sobre lo tiene baneado 10 ledgers y
 * contestaría TRY_AGAIN_LATER. Lo que reciben aquí las segundas entregas es lo
 * que contesta un nodo que no lo tiene baneado (pasado ese tiempo, o uno que
 * aún no ha visto el sobre, tras un failover). Las dos subclases de aquí no
 * tocan esas reglas ni mienten: solo cambian cómo le llega al relayer la
 * respuesta de un envío.
 */
import { join } from "node:path";
import type { Transaction, rpc as sdkRpc } from "@stellar/stellar-sdk";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it, onTestFinished } from "vitest";
import { txResultCodeName } from "../../src/errors.js";
import { freshAddr, testConfig } from "../helpers/app.js";
import { FakeChain } from "../helpers/chain.js";
import { OPERATOR_ENV, issueCodes } from "../helpers/operator.js";
import { type ErrorBody, type Relayer, advance, bootRelayer, deposit, drive, fakeTime, freshAmount, redeem } from "../helpers/relayer.js";
import { tmpDir } from "../helpers/tmp.js";

type SendRes = sdkRpc.Api.SendTransactionResponse;

const KEY = "operacion-1";

/**
 * Algo entre el relayer y el nodo (un balanceador que reintenta, un proveedor
 * de RPC con failover) entrega DOS veces el mismo POST de `sendTransaction`: el
 * primer nodo aceptó el sobre, su respuesta no volvió a tiempo y la petición se
 * repite. El relayer hizo una sola llamada y solo ve la respuesta de la segunda
 * entrega. Cada respuesta de la red es cierta.
 */
class RedeliveringChain extends FakeChain {
  /** Si se define, el siguiente envío se entrega otra vez pasado ese tiempo. */
  redeliverAfterMs: number | undefined;
  /** Si es `true`, cuando llega la segunda entrega la cola del nodo está llena (`congested`). */
  congestedOnRedelivery = false;
  /** Lo que contestó la red a la segunda entrega: lo único que ve el relayer. */
  redelivered: SendRes | undefined;

  override async sendTransaction(tx: Transaction): Promise<SendRes> {
    const first = await super.sendTransaction(tx);
    if (this.redeliverAfterMs === undefined) return first;
    const wait = this.redeliverAfterMs;
    this.redeliverAfterMs = undefined;
    await new Promise<void>((resolve) => setTimeout(resolve, wait));
    this.congested = this.congestedOnRedelivery;
    try {
      const again = await super.sendTransaction(tx);
      this.redelivered = again;
      return again;
    } finally {
      this.congested = false;
    }
  }
}

/** El nombre del resultado de una respuesta ERROR (`txTooLate`…), o su estado si no es un ERROR. */
const answerName = (res: SendRes | undefined): string | undefined =>
  res?.status === "ERROR" && res.errorResult !== undefined ? txResultCodeName(res.errorResult) : res?.status;

/**
 * La red acepta el sobre y lo dice con una palabra que el SDK 17 no tiene en su
 * lista (un RPC más nuevo que el SDK, o un intermediario que no sigue la
 * especificación). El SDK no valida `status`: lo pasa tal cual.
 */
class OddStatusChain extends FakeChain {
  /** Si se define, el siguiente envío aceptado se anuncia con este estado en vez de PENDING. */
  oddStatus: string | undefined;

  override async sendTransaction(tx: Transaction): Promise<SendRes> {
    const answer = await super.sendTransaction(tx);
    if (this.oddStatus === undefined || answer.status !== "PENDING") return answer;
    const status = this.oddStatus;
    this.oddStatus = undefined;
    return { ...answer, status } as unknown as SendRes;
  }
}

/** Como `fakeNetwork` (helpers/relayer.ts), para una subclase de la red. */
function networkOf<T extends FakeChain>(make: () => T): T {
  fakeTime();
  const chain = make();
  onTestFinished(() => chain.stop());
  return chain;
}

/**
 * Sobres que el diario da por no aplicados (rechazado o caducado) y la red
 * aplicó. «No se aplicó» solo puede constar de un sobre que de verdad no se
 * aplicó.
 */
function falselyNotApplied(relayer: Relayer, chain: FakeChain): Array<{ job: number; n: number; journal: string; chain: string | undefined }> {
  return relayer
    .jobs()
    .flatMap((job) => relayer.journal.attempts(job.id).map((a) => ({ job: job.id, n: a.n, journal: a.state, chain: chain.get(a.txHash)?.state })))
    .filter((s) => (s.journal === "rejected" || s.journal === "expired") && (s.chain === "applied_ok" || s.chain === "applied_fail"));
}

const errorCode = (res: LightMyRequestResponse): string | undefined => (res.json() as Partial<ErrorBody>).error?.code;

describe("el envío no da por rechazado un sobre que la red pudo aceptar", () => {
  it("[TM-DUR-05] un txBadSeq en el primer envío no prueba nada si el POST se entregó dos veces por el camino: una petición, un sobre, una aplicación", async () => {
    const chain = networkOf(() => new RedeliveringChain());
    const relayer = await bootRelayer(join(tmpDir(), "relayer.db"), chain, { config: testConfig() });

    // La segunda entrega llega 6 s después de la primera (menos que el timeout del RPC, 15 s):
    // entre las dos cerró un ledger, el sobre ya se aplicó y la red contesta, con razón, txBadSeq.
    chain.redeliverAfterMs = 6_000;
    const res = await drive(deposit(relayer, KEY, freshAmount()));
    await advance(40_000);

    const [only, ...others] = relayer.journal.attempts(1);
    expect(others, "un solo sobre firmado").toEqual([]);
    expect(only?.state).toBe("success");
    expect(chain.get(only?.txHash ?? "")?.state).toBe("applied_ok");
    // Quien llamaba recibe el hash del sobre que se aplicó, el único.
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ txHash: only?.txHash });
    expect(chain.violations).toEqual([]);
    expect(falselyNotApplied(relayer, chain), "el diario da por «rechazado» un sobre que la red aplicó").toEqual([]);
    expect(chain.applied(), "una petición, una aplicación en la cadena").toHaveLength(1);
  });

  it("[TM-DUR-05] un txTooLate en el primer envío tampoco prueba nada: el POST repetido llegó pasado el maxTime de un sobre que ya había entrado. Una petición, un sobre, una aplicación", async () => {
    // Un ledger por segundo, para que el maxTime del sobre quede atrás en cuanto pase.
    const chain = networkOf(() => new RedeliveringChain({ ledgerEveryMs: 1_000 }));
    // Sobres que caducan a los 20 s: el mínimo que admite TX_TIMEOUT_SECONDS. El timeout del RPC
    // sube a 30 s para que la segunda entrega llegue antes de que el cliente se rinda (y el de la
    // cola, a lo que exige la regla de JOB_TIMEOUT_MS: 70 + 30 + 5 s).
    const relayer = await bootRelayer(join(tmpDir(), "relayer.db"), chain, {
      config: testConfig({ TX_TIMEOUT_SECONDS: "20", RPC_REQUEST_TIMEOUT_MS: "30000", JOB_TIMEOUT_MS: "105000" }),
    });

    // La segunda entrega llega 22 s después de la primera (menos que el timeout del RPC, 30 s). Entre
    // las dos el sobre se aplicó y su maxTime pasó: stellar-core mira el maxTime antes que la
    // secuencia, así que la red contesta txTooLate, no txBadSeq.
    chain.redeliverAfterMs = 22_000;
    const res = await drive(deposit(relayer, KEY, freshAmount()));
    await advance(40_000);

    expect(answerName(chain.redelivered), "lo que vio el relayer").toBe("txTooLate");
    const [only, ...others] = relayer.journal.attempts(1);
    expect(others, "un solo sobre firmado").toEqual([]);
    expect(only?.state).toBe("success");
    expect(chain.get(only?.txHash ?? "")?.state).toBe("applied_ok");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ txHash: only?.txHash });
    expect(chain.violations).toEqual([]);
    expect(falselyNotApplied(relayer, chain), "el diario da por «rechazado» un sobre que la red aplicó").toEqual([]);
    expect(chain.applied(), "una petición, una aplicación en la cadena").toHaveLength(1);
  });

  it("[TM-DUR-05] un txInsufficientFee en el primer envío tampoco prueba nada: el POST repetido llegó con la cola del nodo llena, y el sobre ya había entrado. Una petición, un sobre, una aplicación", async () => {
    const chain = networkOf(() => new RedeliveringChain());
    const relayer = await bootRelayer(join(tmpDir(), "relayer.db"), chain, { config: testConfig() });

    // La segunda entrega llega 6 s después de la primera, como en el caso de txBadSeq, pero con la
    // cola del nodo llena: stellar-core mira el límite de la cola antes de validar el sobre, así que
    // la red contesta txInsufficientFee aunque el sobre ya se aplicó.
    chain.redeliverAfterMs = 6_000;
    chain.congestedOnRedelivery = true;
    const res = await drive(deposit(relayer, KEY, freshAmount()));
    await advance(40_000);

    expect(answerName(chain.redelivered), "lo que vio el relayer").toBe("txInsufficientFee");
    const [only, ...others] = relayer.journal.attempts(1);
    expect(others, "un solo sobre firmado").toEqual([]);
    expect(only?.state).toBe("success");
    expect(chain.get(only?.txHash ?? "")?.state).toBe("applied_ok");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ txHash: only?.txHash });
    expect(chain.violations).toEqual([]);
    expect(falselyNotApplied(relayer, chain), "el diario da por «rechazado» un sobre que la red aplicó").toEqual([]);
    expect(chain.applied(), "una petición, una aplicación en la cadena").toHaveLength(1);
  });

  it("[TM-DUR-05] con la cola llena de verdad el sobre no entró, y aun así no se da por rechazado: la petición acaba en TX_TIMEOUT y el reintento con la misma llave aplica la operación una sola vez", async () => {
    const chain = networkOf(() => new FakeChain());
    const relayer = await bootRelayer(join(tmpDir(), "relayer.db"), chain, { config: testConfig() });
    const amount = freshAmount();

    chain.congested = true;
    const first = await drive(deposit(relayer, KEY, amount));
    chain.congested = false;
    const [only, ...others] = chain.seen();
    expect(others, "un solo sobre").toEqual([]);
    expect(only?.state, "la red no lo aceptó").toBe("rejected");
    // Quien llamaba recibe el hash del sobre, que podía entrar todavía. El diario no lo da por
    // rechazado: lo anota como caducado cuando hay prueba de que ya no puede aplicarse.
    expect(first.statusCode).toBe(503);
    expect(first.json()).toMatchObject({ error: { code: "TX_TIMEOUT", details: { txHash: only?.hash } } });
    expect(relayer.journal.attempts(1).map((a) => [a.state, a.txResult])).toEqual([["expired", "txTooLate"]]);

    // Quien llamaba reintenta con la misma llave: el primer sobre ya caducó, y sale otro.
    const retry = await drive(deposit(relayer, KEY, amount));
    await advance(40_000);
    expect(retry.statusCode).toBe(200);
    const [applied, ...more] = chain.applied();
    expect(more, "una llave, una aplicación en la cadena").toEqual([]);
    expect(retry.json()).toMatchObject({ txHash: applied?.hash });
    expect(chain.violations).toEqual([]);
    expect(falselyNotApplied(relayer, chain), "el diario da por «rechazado» un sobre que la red aplicó").toEqual([]);
  });

  it("[TM-DUR-05] un estado de envío que el SDK no conoce no es un rechazo: quien llama recibe el sobre que la red aplicó y el reintento con la misma llave no aplica otro", async () => {
    const chain = networkOf(() => new OddStatusChain());
    const relayer = await bootRelayer(join(tmpDir(), "relayer.db"), chain, { config: testConfig() });
    const amount = freshAmount();

    chain.oddStatus = "QUEUED";
    const first = await drive(deposit(relayer, KEY, amount));
    const hash = relayer.journal.attempts(1)[0]?.txHash ?? "";
    // La red tenía el sobre en espera de su ledger, y lo aplicó: eso es lo que se responde.
    expect(chain.get(hash)?.state).toBe("applied_ok");
    expect(errorCode(first), "a quien llamaba no se le dice «la red rechazó la transacción»").toBeUndefined();
    expect(first.json()).toMatchObject({ txHash: hash });
    expect(falselyNotApplied(relayer, chain), "el diario da por «rechazado» un sobre que la red aplicó").toEqual([]);

    // Quien llamaba reintenta con la misma llave: recibe lo que pasó en la cadena.
    const retry = await drive(deposit(relayer, KEY, amount));
    await advance(40_000);
    expect(retry.json(), "el reintento devuelve el sobre que se aplicó").toMatchObject({ txHash: hash });
    expect(chain.applied(), "una llave, una aplicación en la cadena").toHaveLength(1);
  });

  it("[TM-DUR-05] con ese mismo estado desconocido en un canje, el código queda canjeado y emite una sola credencial", async () => {
    const chain = networkOf(() => new OddStatusChain());
    const relayer = await bootRelayer(join(tmpDir(), "relayer.db"), chain, { config: testConfig({ ...OPERATOR_ENV }) });
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1);
    const [resident, stranger] = [freshAddr(), freshAddr()];

    chain.oddStatus = "QUEUED";
    const first = await drive(redeem(relayer, code, resident));
    await advance(6_000);
    expect(first.statusCode).toBe(200);
    expect(chain.minted.map((mint) => mint.address)).toEqual([resident]);
    expect(relayer.state.invites.get(id)?.status, "con su credencial emitida, el código consta como canjeado").toBe("redeemed");

    // Quien conserve el código ya no puede canjearlo para otra dirección.
    const second = await drive(redeem(relayer, code, stranger));
    await advance(6_000);
    expect(second.statusCode).toBe(409);
    expect(errorCode(second)).toBe("INVITE_ALREADY_REDEEMED");
    expect(chain.minted.map((mint) => mint.address), "un código, una credencial").toEqual([resident]);
  });
});
