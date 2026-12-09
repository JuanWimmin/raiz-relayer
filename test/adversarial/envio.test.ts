/**
 * El bucle de envío (src/stellar/submit.ts) frente a lo que puede pasar ENTRE el
 * relayer y el nodo. Vienen de la revisión adversarial de TM-DUR-05: con el
 * código anterior, los tres fallaban.
 *
 * Todo corre con la app, el servicio y el diario REALES sobre una base en disco
 * y la red de mentira de test/helpers/chain.ts con sus reglas intactas: cada
 * sobre se aplica como mucho una vez, en su secuencia y antes de su `maxTime`.
 * Las dos subclases de aquí no tocan esas reglas ni mienten: solo cambian cómo
 * le llega al relayer la respuesta de un envío.
 */
import { join } from "node:path";
import type { Transaction, rpc as sdkRpc } from "@stellar/stellar-sdk";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it, onTestFinished } from "vitest";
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

  override async sendTransaction(tx: Transaction): Promise<SendRes> {
    const first = await super.sendTransaction(tx);
    if (this.redeliverAfterMs === undefined) return first;
    const wait = this.redeliverAfterMs;
    this.redeliverAfterMs = undefined;
    await new Promise<void>((resolve) => setTimeout(resolve, wait));
    return super.sendTransaction(tx);
  }
}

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
