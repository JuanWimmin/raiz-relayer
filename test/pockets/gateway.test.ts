/**
 * La pasarela de sobres, `POST /v1/envelopes`: los tests que nombra el SOW 3.
 *
 * Con el relayer y el servicio REALES (helpers/relayer.ts) sobre la red de
 * mentira, que conoce las reglas de `pocket` y cuenta cada pago que hace
 * (helpers/fakePocket.ts). Las firmas son P-256 de verdad.
 */
import { join } from "node:path";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { SettlementStore } from "../../src/pockets/settlements.js";
import { ENVELOPES_ROUTE } from "../../src/routes/envelopes.js";
import { captureLogs, freshAddr, testConfig } from "../helpers/app.js";
import { type FakeChain, type FreezePoint, functionOf } from "../helpers/chain.js";
import { deploymentV2, newContract, writeDeployments } from "../helpers/deployments.js";
import { type EnvelopeBody, newPocket } from "../helpers/envelopes.js";
import { FakePocket } from "../helpers/fakePocket.js";
import { pocketDeployment, writePocketDeployment } from "../helpers/pocket.js";
import { CLIENT, type ErrorBody, type Relayer, advance, bootRelayer, drive, fakeNetwork, flush } from "../helpers/relayer.js";
import { tmpDir } from "../helpers/tmp.js";

const DAY_MS = 86_400_000;

/** Un relayer con `pocket`, un bolsillo abierto y un comercio registrado. */
async function gateway() {
  const chain = fakeNetwork();
  const v2 = deploymentV2();
  const contract = newContract();
  const config = testConfig({
    DEPLOYMENTS_FILE: writeDeployments(v2.json),
    POCKET_DEPLOYMENT_FILE: writePocketDeployment(pocketDeployment(v2.json, contract)),
  });
  chain.pocket.pool = v2.json.contracts.pool.id;
  const pocket = newPocket(contract);
  chain.pocket.pockets.set(pocket.id, pocket.status);
  const merchant = freshAddr();
  const record = { territoryId: "ab".repeat(32), name: "", category: "cafe", latE3: 4598, lngE3: -74073, consent: "cd".repeat(32) };
  chain.merchants.set(merchant, record);
  const logs = captureLogs();
  const file = join(tmpDir(), "relayer.db");
  const boot = (): Promise<Relayer> => bootRelayer(file, chain, { config, logger: logs.logger });
  /** Otra pasarela: otra base y otra cuenta que paga la comisión. */
  const bootOther = (): Promise<Relayer> => bootRelayer(join(tmpDir(), "relayer.db"), chain, { config: { ...config, signerAccount: freshAddr() } });
  /** Otra cuenta, sin pasar por ninguna pasarela, cobra ese sobre en el ledger actual. */
  const payElsewhere = ({ amount, ...envelope }: EnvelopeBody): boolean =>
    chain.pocket.redeem({ ...envelope, amount: BigInt(amount) }, chain.ledger, chain.merchants);
  /** Las simulaciones las contesta un nodo que va un ledger por detrás y no ha visto ningún cobro. Devuelve cómo ponerlo al día. */
  const lag = (): (() => void) => {
    const old = new FakePocket();
    old.pockets.set(pocket.id, pocket.status);
    const node = vi.spyOn(chain.pocket, "simulate").mockImplementation((tx, ledger, merchants) => old.simulate(tx, ledger - 1, merchants));
    return () => node.mockRestore();
  };
  return { chain, config, pocket, merchant, record, logs, boot, bootOther, payElsewhere, lag };
}

const send = (relayer: Relayer, envelope: unknown): Promise<LightMyRequestResponse> =>
  relayer.app.inject({ method: "POST", url: ENVELOPES_ROUTE, headers: CLIENT, payload: envelope as Record<string, unknown> });

const lost = (request: Promise<unknown>): void => void request.catch(() => undefined);

interface Paid {
  ok: true;
  digest: string;
  txHash: string | null;
  ledger: number | null;
}
const paidOf = (response: LightMyRequestResponse): Paid => {
  expect(response.json(), "cobrado").toMatchObject({ ok: true });
  return response.json<Paid>();
};
const errorOf = (response: LightMyRequestResponse): ErrorBody["error"] => response.json<ErrorBody>().error;

/** Reintenta mientras el error se pueda reintentar, como haría la app. */
async function settle(relayer: Relayer, envelope: EnvelopeBody): Promise<LightMyRequestResponse> {
  for (let tries = 0; tries < 20; tries += 1) {
    const response = await drive(send(relayer, envelope));
    if (response.statusCode === 200 || !errorOf(response).retryable) return response;
    await advance(5_000);
  }
  throw new Error("el sobre no se cobró en 20 intentos");
}

describe("un sobre se cobra una sola vez", () => {
  it.each<FreezePoint>(["getAccount", "send:before", "send:after", "poll"])(
    "[TM-PKT-20] restart_mid_settlement_resumes_once: el relayer cae a mitad del cobro (%s) y el sobre se paga una vez",
    async (point) => {
      const { chain, pocket, merchant, boot } = await gateway();
      const envelope = pocket.envelope({ merchant });
      const first = await boot();
      // Las dos lecturas previas también piden la cuenta: la caída es la de la cola.
      chain.onSimulate = (n) => {
        if (n === 2) chain.freezeAt = point;
      };
      lost(send(first, envelope));
      for (let i = 0; i < 10 && !chain.frozen; i += 1) await advance(1_000);
      await flush();
      expect(chain.frozen).toBe(true);
      expect(first.jobs()).toMatchObject([{ kind: "pocket_redeem", state: point === "getAccount" ? "accepted" : "in_flight" }]);
      first.kill();

      const second = await boot();
      const paid = paidOf(await settle(second, envelope));
      const [applied, ...more] = chain.applied();
      expect(more).toEqual([]);
      expect(paid).toMatchObject({ txHash: applied?.hash, ledger: applied?.ledger });
      expect(chain.pocket.payments).toEqual([{ digest: paid.digest, merchant, amount: 125_000_000n, hash: applied?.hash }]);
      expect(chain.violations).toEqual([]);
    },
  );

  it("[TM-PKT-21] duplicate_and_concurrent_same_envelope: el mismo sobre, a la vez o después, da el mismo resultado", async () => {
    const { chain, pocket, merchant, boot } = await gateway();
    const relayer = await boot();
    const envelope = pocket.envelope({ merchant });
    // La misma llave firma dos veces el mismo mensaje: otra firma, el mismo sobre.
    const again = pocket.envelope({ merchant });
    expect(again.signature).not.toBe(envelope.signature);

    const responses = await drive(Promise.all([send(relayer, envelope), send(relayer, envelope), send(relayer, again)]));
    const paid = paidOf(responses[0] as LightMyRequestResponse);
    expect(paid.txHash).toBe(chain.applied()[0]?.hash);
    for (const response of responses) expect(response.json()).toEqual(paid);
    expect((await drive(send(relayer, again))).json()).toEqual(paid);

    expect(chain.sendAttempts).toHaveLength(1);
    expect(relayer.jobs()).toHaveLength(1);
    expect(chain.pocket.payments).toHaveLength(1);

    // El diario olvida sus tareas al día siguiente; el resultado, no.
    relayer.kill();
    vi.setSystemTime(Date.now() + 2 * DAY_MS);
    const later = await boot();
    expect(later.jobs()).toEqual([]);
    expect((await drive(send(later, envelope))).json()).toEqual(paid);
    expect(later.jobs()).toEqual([]);
    expect(chain.sendAttempts).toHaveLength(1);
  });

  it("[TM-PKT-22] conflicting_envelope_reports_conflict: otro sobre de una llave que ya pagó es un conflicto, y no gasta comisión", async () => {
    const { chain, pocket, merchant, boot, lag } = await gateway();
    const relayer = await boot();
    const [mine, other] = [pocket.envelope({ merchant }), pocket.envelope({ merchant, amount: 1n })];

    // A la vez: uno se cobra y el otro choca con él en la simulación de la cola.
    const responses = await drive(Promise.all([send(relayer, mine), send(relayer, other)]));
    const paid = paidOf(responses[0] as LightMyRequestResponse);
    const conflict = { code: "ENVELOPE_CONFLICT", retryable: false, details: { paidDigest: paid.digest } };
    expect(responses[1]?.statusCode).toBe(409);
    expect(errorOf(responses[1] as LightMyRequestResponse)).toMatchObject(conflict);
    expect(relayer.jobs().map((job) => job.state)).toEqual(["succeeded", "failed"]);

    // Y después, sin llegar a la cola.
    const later = await drive(send(relayer, other));
    expect(later.statusCode).toBe(409);
    expect(errorOf(later)).toMatchObject(conflict);
    expect(relayer.jobs()).toHaveLength(2);

    expect(chain.sendAttempts).toHaveLength(1);
    expect(chain.pocket.payments).toMatchObject([{ digest: paid.digest, amount: 125_000_000n }]);

    // Con un nodo del RPC que todavía no ha visto el cobro, tampoco: esa lectura no vale.
    const catchUp = lag();
    const behind = await drive(send(relayer, other));
    expect(behind.statusCode).toBe(503);
    expect(errorOf(behind)).toMatchObject({ code: "RPC_UNREACHABLE", retryable: true });
    catchUp();
    expect(errorOf(await drive(send(relayer, other)))).toMatchObject(conflict);
    expect(chain.sendAttempts).toHaveLength(1);

    // La otra llave del bolsillo sigue pudiendo pagar, aquí sin aporte.
    paidOf(await drive(send(relayer, pocket.envelope({ merchant, keyIndex: 1, contribute: false }))));
    expect(chain.pocket.payments).toHaveLength(2);
  });

  it("[TM-PKT-23] local_rejects_before_any_fee: un sobre malformado, alterado o vencido se rechaza sin enviar nada", async () => {
    const { chain, pocket, merchant, record, logs, boot } = await gateway();
    const relayer = await boot();
    const good = pocket.envelope({ merchant });
    const otherMerchant = freshAddr();
    chain.merchants.set(otherMerchant, record);
    const otherPocket = newPocket(good.contract);
    chain.pocket.pockets.set(otherPocket.id, otherPocket.status);
    const flipped = (hex: string): string => (hex.startsWith("0") ? "1" : "0") + hex.slice(1);

    const cases: [what: string, body: unknown, status: number, code: string, reason?: string][] = [
      ["sin firma", { ...good, signature: undefined }, 400, "VALIDATION_ERROR"],
      ["una firma corta", { ...good, signature: good.signature.slice(2) }, 400, "VALIDATION_ERROR"],
      ["un monto con signo", { ...good, amount: "-1" }, 400, "VALIDATION_ERROR"],
      ["un monto que es un número", { ...good, amount: 125_000_000 }, 400, "VALIDATION_ERROR"],
      ["más de lo que cabe en un i128", { ...good, amount: (1n << 127n).toString() }, 400, "VALIDATION_ERROR"],
      ["un campo de más", { ...good, transaction: "AAAA" }, 400, "VALIDATION_ERROR"],
      ["otro contrato", { ...good, contract: newContract() }, 404, "POCKET_NOT_FOUND"],
      ["una llave que no está", { ...good, keyIndex: 2 }, 422, "ENVELOPE_REJECTED", "unknown_key"],
      ["más que el tope", pocket.envelope({ merchant, amount: 260_000_001n }), 422, "ENVELOPE_REJECTED", "amount_over_cap"],
      ["otro comercio", { ...good, merchant: otherMerchant }, 422, "ENVELOPE_REJECTED", "invalid_signature"],
      ["otro monto", { ...good, amount: "125000001" }, 422, "ENVELOPE_REJECTED", "invalid_signature"],
      ["sin el aporte", { ...good, contribute: false }, 422, "ENVELOPE_REJECTED", "invalid_signature"],
      ["la firma de otra llave", { ...good, keyIndex: 1 }, 422, "ENVELOPE_REJECTED", "invalid_signature"],
      ["otra firma", { ...good, signature: flipped(good.signature) }, 422, "ENVELOPE_REJECTED", "invalid_signature"],
      ["otro bolsillo", { ...good, pocketId: otherPocket.id }, 422, "ENVELOPE_REJECTED", "invalid_signature"],
      ["un bolsillo que no existe", { ...good, pocketId: "00".repeat(32) }, 404, "POCKET_NOT_FOUND"],
      ["un comercio sin registrar", pocket.envelope({ merchant: freshAddr() }), 404, "MERCHANT_NOT_FOUND"],
    ];
    for (const [what, body, status, code, reason] of cases) {
      const response = await drive(send(relayer, body));
      expect(response.statusCode, what).toBe(status);
      expect(errorOf(response), what).toMatchObject({ code, retryable: false, ...(reason === undefined ? {} : { details: { reason } }) });
    }

    // Vencido: el último ledger en el que se podía cobrar ya se cerró.
    chain.ledger = pocket.status.redeemUntil - 1;
    chain.pocket.pockets.set(pocket.id, { ...pocket.status, redeemUntil: chain.ledger });
    const expired = await drive(send(relayer, good));
    expect(expired.statusCode).toBe(410);
    expect(errorOf(expired)).toMatchObject({ code: "ENVELOPE_EXPIRED", retryable: false });

    expect(chain.seen(), "ningún sobre firmado").toEqual([]);
    expect(relayer.jobs(), "ninguna tarea").toEqual([]);
    // Solo el del comercio sin registrar llega a simular el cobro: lo demás se ve sin preguntarle al contrato.
    expect(chain.simulated.filter((tx) => functionOf(tx) === "redeem")).toHaveLength(1);
    // El bolsillo lleva a quien lo abrió, y el log dice quién pregunta.
    for (const secret of [pocket.id, merchant, good.signature]) expect(logs.text()).not.toContain(secret);
  });

  it("[TM-PKT-24] race_with_other_submitter_single_payment: otra cuenta cobra la llave antes; queda el fallo y ningún segundo pago", async () => {
    for (const same of [true, false]) {
      const { chain, pocket, merchant, boot, payElsewhere, lag } = await gateway();
      const relayer = await boot();
      const mine = pocket.envelope({ merchant });
      const theirs = same ? mine : pocket.envelope({ merchant, amount: 7n });
      // Entre la simulación y el ledger, el de la otra cuenta entra primero.
      chain.onSend = () => {
        chain.onSend = undefined;
        expect(payElsewhere(theirs)).toBe(true);
      };
      // El nodo que contesta después no ha visto ese ledger: se dice que hay que esperar, y no se manda otra.
      const catchUp = lag();
      for (let tries = 0; tries < 2; tries += 1) expect(errorOf(await drive(send(relayer, mine)))).toMatchObject({ code: "RPC_UNREACHABLE", retryable: true });
      catchUp();
      const response = await drive(send(relayer, mine));

      const [failed, ...more] = chain.applied("applied_fail");
      expect(more).toEqual([]);
      const [payment, ...second] = chain.pocket.payments;
      expect(second, "ningún segundo pago").toEqual([]);
      expect(payment?.hash, "lo pagó la otra cuenta").toBeUndefined();
      // Costó una comisión, y el fallo consta con su transacción.
      const [job] = relayer.jobs();
      expect(job).toMatchObject({ kind: "pocket_redeem", state: "failed" });
      expect(JSON.parse(job?.error ?? "null")).toMatchObject({ code: "TX_FAILED", details: { txHash: failed?.hash, ledger: failed?.ledger } });

      if (same) {
        // Es el mismo sobre: el comercio cobró. Con qué transacción, esta pasarela no lo sabe.
        expect(paidOf(response)).toEqual({ ok: true, digest: payment?.digest, txHash: null, ledger: null });
        expect(paidOf(await drive(send(relayer, mine)))).toMatchObject({ txHash: null });
      } else {
        expect(response.statusCode).toBe(409);
        expect(errorOf(response)).toMatchObject({ code: "ENVELOPE_CONFLICT", details: { paidDigest: payment?.digest } });
      }
      expect(chain.sendAttempts).toHaveLength(1);
    }
  });

  it("[TM-PKT-25] fee_source_failure_then_other_gateway_settles: sin XLM para la comisión falla sin gastar la llave, y otra pasarela cobra el sobre", async () => {
    const { chain, config, pocket, merchant, boot, bootOther } = await gateway();
    const relayer = await boot();
    const envelope = pocket.envelope({ merchant });
    chain.broke.add(config.signerAccount);

    const response = await drive(send(relayer, envelope));
    expect(response.statusCode).toBe(502);
    expect(errorOf(response)).toMatchObject({ code: "TX_FAILED", details: { txResult: "txInsufficientBalance" } });
    expect(chain.pocket.pockets.get(pocket.id)?.keys[0]?.state).toBe("unused");
    expect(relayer.jobs()).toMatchObject([{ state: "failed" }]);
    expect(relayer.journal.pendingAttempt()).toBeUndefined();

    const paid = paidOf(await drive(send(await bootOther(), envelope)));
    expect(chain.pocket.payments).toEqual([{ digest: paid.digest, merchant, amount: 125_000_000n, hash: paid.txHash }]);
    // Y la primera se entera al volver a preguntar.
    expect(paidOf(await drive(send(relayer, envelope)))).toEqual({ ...paid, txHash: null, ledger: null });
    expect(chain.pocket.payments).toHaveLength(1);
  });
});

/**
 * La cadena rechaza cada cobro que la simulación dio por bueno, como cuando el
 * comercio quita su trustline con la transacción de camino y después la repone.
 * Devuelve cómo dejar de hacerlo.
 */
function sabotage(chain: FakeChain): () => void {
  const redeem = vi.spyOn(chain.pocket, "redeem").mockReturnValue(false);
  return () => redeem.mockRestore();
}

describe("un cobro que falla en la cadena", () => {
  it("[TM-PKT-29] a la tercera no se manda otro de esa llave en un día, y los de las demás sí", async () => {
    const { chain, pocket, merchant, boot } = await gateway();
    const relayer = await boot();
    const envelope = pocket.envelope({ merchant });
    const stop = sabotage(chain);
    // Tres peticiones a la vez son una sola transacción, y cuentan como un fallo.
    for (const copies of [1, 3, 1]) {
      const responses = await drive(Promise.all(Array.from({ length: copies }, () => send(relayer, envelope))));
      const { ledger } = chain.applied("applied_fail").at(-1) ?? {};
      for (const response of responses) expect(errorOf(response)).toMatchObject({ code: "TX_FAILED", details: { ledger } });
    }
    stop();
    expect(chain.applied("applied_fail")).toHaveLength(3);
    expect(chain.pocket.pockets.get(pocket.id)?.keys[0]?.state).toBe("unused");

    const { simulations } = chain;
    const refused = await drive(send(relayer, envelope));
    expect(refused.statusCode).toBe(429);
    expect(chain.simulations, "ni siquiera ocupa la cola: solo se lee el bolsillo").toBe(simulations + 1);
    const { retryAfterSeconds } = errorOf(refused).details as { retryAfterSeconds: number };
    expect(refused.headers["retry-after"]).toBe(String(retryAfterSeconds));
    expect(errorOf(refused)).toMatchObject({ code: "RATE_LIMITED", details: { limit: "cobros fallidos de esa llave" } });
    expect(chain.sendAttempts, "ni una comisión más").toHaveLength(3);
    paidOf(await drive(send(relayer, pocket.envelope({ merchant, keyIndex: 1 }))));

    // El plazo cuenta desde el primero de los tres.
    vi.setSystemTime(Date.now() + (retryAfterSeconds - 60) * 1_000);
    expect((await drive(send(relayer, envelope))).statusCode).toBe(429);
    vi.setSystemTime(Date.now() + 60_000);
    paidOf(await drive(send(relayer, envelope)));
  });

  it("[TM-PKT-29] tampoco con muchos sobres distintos de la llave a la vez: se vuelve a mirar al ir a mandar cada uno", async () => {
    const { chain, pocket, merchant, boot } = await gateway();
    const relayer = await boot();
    sabotage(chain);
    const all = async (): Promise<string[]> => {
      const responses = await drive(Promise.all(Array.from({ length: 5 }, (_, i) => send(relayer, pocket.envelope({ merchant, amount: BigInt(100 + i) })))));
      return responses.map((response) => errorOf(response).code).sort();
    };
    // Sale uno cada vez: los que esperaban turno leyeron el bolsillo antes de que fallara.
    const wait = Array.from({ length: 4 }, () => "RPC_UNREACHABLE");
    for (let i = 0; i < 3; i += 1) expect(await all()).toEqual([...wait, "TX_FAILED"]);
    expect(await all()).toEqual(Array.from({ length: 5 }, () => "RATE_LIMITED"));
    expect(chain.sendAttempts).toHaveLength(3);
  });

  it("con dos fallos el sobre se cobra, y si entretanto lo cobró otra cuenta se dice aunque haya tres", async () => {
    const { chain, pocket, merchant, boot, payElsewhere } = await gateway();
    const relayer = await boot();
    const [first, second] = [pocket.envelope({ merchant }), pocket.envelope({ merchant, keyIndex: 1 })];
    const fail = async (envelope: EnvelopeBody, times: number): Promise<void> => {
      const stop = sabotage(chain);
      for (let i = 0; i < times; i += 1) expect(errorOf(await drive(send(relayer, envelope))).code).toBe("TX_FAILED");
      stop();
    };
    await fail(first, 2);
    paidOf(await drive(send(relayer, first)));

    await fail(second, 3);
    expect(payElsewhere(second)).toBe(true);
    expect(paidOf(await drive(send(relayer, second)))).toMatchObject({ txHash: null });
  });
});

describe("el resultado que se guarda", () => {
  it("lo anota también la recuperación, si nadie vuelve a preguntar por el sobre", async () => {
    const { chain, pocket, merchant, boot } = await gateway();
    const first = await boot();
    chain.freezeAt = "poll";
    lost(send(first, pocket.envelope({ merchant })));
    for (let i = 0; i < 10 && !chain.frozen; i += 1) await advance(1_000);
    first.kill();

    const second = await boot();
    await advance(15_000);
    const [applied] = chain.applied();
    const [payment] = chain.pocket.payments;
    expect(new SettlementStore(second.db).find(payment?.digest as string)).toEqual({ txHash: applied?.hash, ledger: applied?.ledger });
  });

  it("[TM-LOG-01] de un cobro, el log lleva la transacción y no qué sobre, qué bolsillo ni qué comercio", async () => {
    const { pocket, merchant, logs, boot } = await gateway();
    const paid = paidOf(await drive(send(await boot(), pocket.envelope({ merchant }))));
    expect(logs.text()).toContain(paid.txHash);
    for (const detail of [paid.digest, pocket.id, merchant]) expect(logs.text()).not.toContain(detail);
  });

  it("[TM-LOG-01] de una petición, que lleva al seudónimo, el log no dice cuál es su transacción, tampoco si queda en vuelo", async () => {
    const { chain, pocket, merchant, logs, boot } = await gateway();
    const relayer = await boot();
    chain.behavior = "never";
    const envelope = pocket.envelope({ merchant });
    expect(errorOf(await drive(send(relayer, envelope))).code).toBe("TX_TIMEOUT");
    // Repetirlo pregunta por esa transacción, y esta vez el RPC no contesta.
    chain.freezeAt = "poll";
    expect(errorOf(await drive(send(relayer, envelope))).code).toBe("TX_TIMEOUT");

    const said = logs.lines().map((line) => line["msg"]);
    expect(said).toEqual(expect.arrayContaining(["la tarea sigue en vuelo: su sobre todavía puede aplicarse", "no se pudo resolver ahora el sobre pendiente"]));
    for (const line of logs.lines().filter((l) => l["reqId"] !== undefined)) {
      expect(line).not.toHaveProperty("txHash");
      // De la tarea se llega a la transacción por las demás líneas.
      expect(line).not.toHaveProperty("jobId");
    }
  });
});
