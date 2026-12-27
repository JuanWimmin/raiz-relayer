/**
 * `raiz-relayer redeem`, sobre la misma red de mentira que la pasarela. La CLI de
 * Stellar también es de mentira: firma con una clave que la orden no ve.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, Networks, StrKey, type Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { program } from "../../src/cli/redeem.js";
import { type CliIo, runCliAsync } from "../../src/cli/run.js";
import type { RpcLike } from "../../src/stellar/submit.js";
import { freshAddr } from "../helpers/app.js";
import { type FakeChain, txResult } from "../helpers/chain.js";
import { newContract } from "../helpers/deployments.js";
import type { EnvelopeBody } from "../helpers/envelopes.js";
import { pocketNetwork } from "../helpers/pocketNetwork.js";
import { advance } from "../helpers/relayer.js";
import { tmpDir } from "../helpers/tmp.js";

/** Corre la orden con esos argumentos y separa lo que escribe. */
async function run(args: readonly string[], io: Partial<CliIo>) {
  const [out, err]: [string[], string[]] = [[], []];
  const code = await runCliAsync(["redeem", ...args], { env: {}, out: (line) => out.push(line), err: (line) => err.push(line), ...io });
  return { code, result: (out.length > 0 ? JSON.parse(out.join("\n")) : undefined) as Record<string, unknown> | undefined, err: err.join("\n") };
}

function fileWith(content: unknown): string {
  const file = join(tmpDir(), "sobre");
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

/** Una terminal con la identidad `ana`, que tiene XLM, y la red de la pasarela. */
function terminal() {
  const network = pocketNetwork();
  const account = Keypair.random();
  const stellar = vi.fn(async (args: readonly string[], input?: string): Promise<string> => {
    if (args[0] === "keys") return account.publicKey();
    const tx = TransactionBuilder.fromXDR(input as string, Networks.TESTNET);
    tx.sign(account);
    return tx.toXDR();
  });
  const redeem = (envelope: unknown, io: Partial<CliIo> = {}) =>
    run(["--envelope", fileWith(envelope), "--source", "ana"], { env: network.env, rpc: network.chain, stellar, sleep: advance, ...io });
  return { ...network, account, stellar, redeem };
}

/** La misma red, con alguna llamada cambiada. */
const with_ = (chain: FakeChain, calls: Partial<RpcLike>): RpcLike => Object.assign(Object.create(chain) as RpcLike, calls);
const down = (): Promise<never> => Promise.reject(new Error("ECONNRESET"));

type Sent = Awaited<ReturnType<RpcLike["sendTransaction"]>>;
/** Lo que contesta un nodo a un envío. */
const said = (status: Sent["status"], error?: xdr.TransactionResultResult): Sent => ({
  status,
  hash: "",
  latestLedger: 0,
  latestLedgerCloseTime: 0,
  ...(error !== undefined && { errorResult: txResult(error) }),
});

describe("redeem", () => {
  it("[TM-PKT-30] cobra el sobre con la cuenta de --source, que paga la comisión y firma fuera de la orden", async () => {
    const { chain, pocket, merchant, account, stellar, redeem } = terminal();
    const envelope = pocket.envelope({ merchant });
    const first = await redeem(envelope);

    const [applied, ...more] = chain.applied();
    const [payment, ...second] = chain.pocket.payments;
    expect([more, second]).toEqual([[], []]);
    expect(payment).toMatchObject({ merchant, amount: 125_000_000n, hash: applied?.hash });
    expect(first).toEqual({
      code: 0,
      result: { ok: true, digest: payment?.digest, txHash: applied?.hash, ledger: applied?.ledger },
      err: `Cobrado: https://stellar.expert/explorer/testnet/tx/${applied?.hash}`,
    });
    expect(applied?.envelope.source).toBe(account.publicKey());
    // Lo que se ofrece por entrar, más los recursos que dijo la simulación.
    expect(applied?.envelope.fee).toBe("500100");
    expect(applied?.envelope.signatures.map(({ hint }) => Buffer.from(hint.value))).toEqual([Buffer.from(account.signatureHint())]);
    // Lo único que se le pide a la CLI de Stellar: la dirección y la firma.
    expect(stellar.mock.calls).toEqual([
      [["keys", "public-key", "ana"]],
      [["tx", "sign", "--sign-with-key", "ana", "--network-passphrase", Networks.TESTNET], expect.any(String)],
    ]);

    // Repetir la orden no paga otra vez.
    expect(await redeem(envelope)).toEqual({
      code: 0,
      result: { ok: true, digest: payment?.digest, txHash: null, ledger: null },
      err: "El sobre ya está pagado, con otra transacción.",
    });
    expect(chain.sendAttempts).toHaveLength(1);
  });

  it("lee también el texto del código QR", async () => {
    const { chain, pocket, merchant, redeem } = terminal();
    const { code } = await redeem(`${qrOf(pocket.envelope({ merchant, keyIndex: 1, contribute: false }))}\n`);
    expect(code).toBe(0);
    expect(chain.applied()[0]?.redeem).toMatchObject({ pocketId: pocket.id, keyIndex: 1, merchant, amount: 125_000_000n, contribute: false });
  });

  it("[TM-PKT-30] comprueba lo mismo que la pasarela antes de firmar: lo que no se puede cobrar sale con 1, y lo que falta por hacer, con 3", async () => {
    const { chain, pocket, merchant, stellar, redeem, payElsewhere } = terminal();
    const good = pocket.envelope({ merchant });
    payElsewhere(pocket.envelope({ merchant, keyIndex: 1, amount: 7n }));
    const paidDigest = chain.pocket.payments[0]?.digest;
    const cases: [what: string, envelope: EnvelopeBody, exit: number, error: Record<string, unknown>][] = [
      ["otro contrato", { ...good, contract: newContract() }, 3, { code: "POCKET_NOT_FOUND" }],
      ["más que el tope", pocket.envelope({ merchant, amount: 260_000_001n }), 1, { code: "ENVELOPE_REJECTED", details: { reason: "amount_over_cap" } }],
      ["otro comercio", { ...good, merchant: freshAddr() }, 1, { code: "ENVELOPE_REJECTED", details: { reason: "invalid_signature" } }],
      ["una llave que ya pagó otro", pocket.envelope({ merchant, keyIndex: 1 }), 1, { code: "ENVELOPE_CONFLICT", details: { paidDigest } }],
      ["un bolsillo que no está", { ...good, pocketId: "00".repeat(32) }, 3, { code: "POCKET_NOT_FOUND" }],
      ["un comercio sin registrar", pocket.envelope({ merchant: freshAddr() }), 3, { code: "MERCHANT_NOT_FOUND" }],
    ];
    const check = async (what: string, envelope: EnvelopeBody, exit: number, error: Record<string, unknown>): Promise<void> => {
      const { code, result, err } = await redeem(envelope);
      expect(result, what).toMatchObject({ ok: false, error });
      expect(code, what).toBe(exit);
      expect(err.includes("Se puede volver a intentar"), what).toBe(exit === 3);
      expect(err.split("\n")[0], what).toBe((result?.["error"] as { message: string }).message);
    };
    for (const each of cases) await check(...each);
    chain.pocket.pockets.set(pocket.id, { ...pocket.status, redeemUntil: chain.ledger });
    await check("vencido", good, 1, { code: "ENVELOPE_EXPIRED" });

    expect(chain.seen()).toEqual([]);
    expect(stellar.mock.calls.filter(([args]) => args[0] !== "keys")).toEqual([]);
  });

  it("si la red no la acepta, no la incluye o la aplica con fallo, sale con 3 y con la transacción; y después se cobra", async () => {
    const { chain, pocket, merchant, account, redeem } = terminal();
    const envelope = pocket.envelope({ merchant });
    const failsWith = async (error: Record<string, unknown>, io: Partial<CliIo> = {}): Promise<string> => {
      const { code, result, err } = await redeem(envelope, io);
      expect(result).toMatchObject({ ok: false, error });
      expect(code).toBe(3);
      return err;
    };
    const txHash = expect.stringMatching(/^[0-9a-f]{64}$/) as string;

    chain.broke.add(account.publicKey());
    expect(await failsWith({ code: "TX_FAILED", details: { txHash, txResult: "txInsufficientBalance" } })).toContain("txInsufficientBalance");
    chain.broke.clear();
    expect(await failsWith({ code: "TX_FAILED", details: { txHash, txResult: "ERROR" } }, { rpc: with_(chain, { sendTransaction: async () => said("ERROR") }) })).toContain("(ERROR)");
    expect(chain.seen().map((tx) => tx.state)).toEqual(["rejected"]);

    /** Cuánto tardó en rendirse, contado desde que la última transacción ya no podía entrar. */
    const overtime = (): number => Date.now() - (chain.seen().at(-1)?.maxTime ?? NaN) * 1_000;
    // La acepta y no la incluye nunca: se espera a que un ledger cierre fuera de su plazo.
    chain.behavior = "expire";
    expect(await failsWith({ code: "TX_EXPIRED", details: { txHash } })).toContain("(PENDING)");
    expect(chain.seen().at(-1)?.state).toBe("dropped");
    expect(overtime()).toBeGreaterThan(0);
    expect(overtime()).toBeLessThan(10_000);

    // El RPC deja de contestar, contesta un nodo que va por detrás o dice algo que no se conoce: no se sabe, y se espera algo más.
    type Answer = Awaited<ReturnType<RpcLike["getTransaction"]>>;
    const answering =
      (change: object): RpcLike["getTransaction"] =>
      async (hash) => ({ ...(await chain.getTransaction(hash)), ...change }) as Answer;
    for (const getTransaction of [down, answering({ latestLedgerCloseTime: 1 }), answering({ status: "otro" })]) {
      await failsWith({ code: "TX_TIMEOUT", details: { txHash } }, { rpc: with_(chain, { getTransaction }) });
      expect(overtime()).toBeGreaterThanOrEqual(15_000);
      expect(overtime()).toBeLessThan(20_000);
    }

    chain.behavior = "fail";
    await failsWith({ code: "TX_FAILED", details: { txHash, ledger: expect.any(Number) as number } });
    expect(chain.applied("applied_fail")).toHaveLength(1);

    chain.behavior = "ok";
    expect((await redeem(envelope)).code).toBe(0);
    expect(chain.pocket.payments).toHaveLength(1);
    expect(chain.violations).toEqual([]);
  });

  it("[TM-DUR-05] un rechazo que no prueba nada no se da por bueno: se pregunta por la transacción, y decide la red", async () => {
    const { TransactionResultResult: Result } = xdr;
    const answers: [name: string, answer: () => Promise<Sent>][] = [
      ["txBadSeq", async () => said("ERROR", Result.txBadSeq())],
      ["txTooLate", async () => said("ERROR", Result.txTooLate())],
      ["txInsufficientFee", async () => said("ERROR", Result.txInsufficientFee())],
      ["TRY_AGAIN_LATER", async () => said("TRY_AGAIN_LATER")],
      ["otro", async () => said("otro" as Sent["status"])],
      ["sin respuesta", down],
    ];
    for (const [name, answer] of answers) {
      const { chain, pocket, merchant, redeem } = terminal();
      const envelope = pocket.envelope({ merchant });
      // No le llegó a nadie: caduca, y el mensaje dice qué contestó la red.
      const lost = await redeem(envelope, { rpc: with_(chain, { sendTransaction: answer }) });
      expect(lost, name).toMatchObject({ code: 3, result: { ok: false, error: { code: "TX_EXPIRED" } } });
      expect(lost.err).toContain(`(${name})`);

      // Algo entre la orden y el nodo la entregó dos veces: el rechazo es de la segunda, y la primera paga.
      const twice = with_(chain, {
        sendTransaction: async (tx) => {
          await chain.sendTransaction(tx);
          return answer();
        },
      });
      const { code, result } = await redeem(envelope, { rpc: twice });
      expect({ code, result }, name).toMatchObject({ code: 0, result: { ok: true, txHash: chain.applied()[0]?.hash } });
      expect(chain.pocket.payments, name).toHaveLength(1);
    }
  });

  it("sin red, o si la cuenta no existe, sale con 3 y pregunta por la cuenta", async () => {
    const { chain, pocket, merchant, redeem } = terminal();
    const envelope = pocket.envelope({ merchant });
    const cases: [Partial<RpcLike>, boolean][] = [
      [{ getAccount: down }, true],
      [{ simulateTransaction: down }, false],
    ];
    for (const [calls, asks] of cases) {
      const { code, result, err } = await redeem(envelope, { rpc: with_(chain, calls) });
      expect(result).toMatchObject({ ok: false, error: { code: "RPC_UNREACHABLE", retryable: true } });
      expect(code).toBe(3);
      expect(err.includes("¿Existe en testnet la cuenta de ana?")).toBe(asks);
    }
  });

  it("un corte de red después de firmar no pierde el resultado", async () => {
    for (const cut of ["sendTransaction", "getTransaction"] as const) {
      const { chain, pocket, merchant, redeem } = terminal();
      let cuts = 0;
      const call = chain[cut].bind(chain) as (arg: unknown) => Promise<never>;
      const lossy = with_(chain, {
        [cut]: async (arg: unknown) => {
          const answer = await call(arg);
          return (cuts += 1) === 1 ? down() : answer;
        },
      });
      const { code, result } = await redeem(pocket.envelope({ merchant }), { rpc: lossy });
      expect(result, cut).toMatchObject({ ok: true, txHash: chain.applied()[0]?.hash });
      expect(code, cut).toBe(0);
      expect(chain.sendAttempts, cut).toHaveLength(1);
    }
  });

  it("si otra cuenta cobra la llave antes, lo dice la cadena: pagado si es el mismo sobre, conflicto si es otro", async () => {
    for (const same of [true, false]) {
      const { chain, pocket, merchant, redeem, payElsewhere } = terminal();
      const mine = pocket.envelope({ merchant });
      chain.onSend = () => void payElsewhere(same ? mine : pocket.envelope({ merchant, amount: 7n }));
      const { code, result } = await redeem(mine);
      const [payment, ...more] = chain.pocket.payments;
      expect(more).toEqual([]);
      expect(chain.applied("applied_fail")).toHaveLength(1);
      expect(code).toBe(same ? 0 : 1);
      expect(result).toMatchObject(same ? { ok: true, digest: payment?.digest, txHash: null } : { ok: false, error: { code: "ENVELOPE_CONFLICT", details: { paidDigest: payment?.digest } } });
    }
  });

  it("si la cobra antes la misma cuenta, desde otra terminal, también está pagado", async () => {
    const { chain, pocket, merchant, redeem, payElsewhere } = terminal();
    const mine = pocket.envelope({ merchant });
    // La otra transacción gasta la secuencia con la que se armó la de aquí.
    chain.onSend = () => {
      payElsewhere(mine);
      chain.sequence += 1n;
    };
    const { code, result } = await redeem(mine);
    expect(chain.seen().map((tx) => tx.state)).toEqual(["rejected"]);
    expect({ code, result }).toMatchObject({ code: 0, result: { ok: true, txHash: null, ledger: null } });
    expect(chain.pocket.payments).toHaveLength(1);
  });

  it("lo que el mensaje cita del sobre no puede escribir en la terminal", async () => {
    const { pocket, merchant, redeem } = terminal();
    // Con el retorno de carro, lo que sigue taparía el error. Los demás borran, ocultan o cambian el orden.
    const forged = "\rCobrado: https://stellar.expert/explorer/testnet/tx/00\n\u001b[2K\u009b8m\u007f\u202e\u2028\u2029";
    const { code, result, err } = await redeem({ ...pocket.envelope({ merchant }), [forged]: 1 });
    expect({ code, result }).toEqual({ code: 4, result: undefined });
    expect(err).toContain("\\u{d}Cobrado: https://stellar.expert/explorer/testnet/tx/00\\u{a}\\u{1b}[2K\\u{9b}8m\\u{7f}\\u{202e}\\u{2028}\\u{2029}");
    expect(err).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u);
  });

  it("si algo no se puede leer o la CLI de Stellar no firma lo que se le dio, sale con 4, sin nada por la salida estándar", async () => {
    const { chain, env, pocket, merchant, account, stellar } = terminal();
    const good = fileWith(pocket.envelope({ merchant }));
    const missing = join(tmpDir(), "no-esta");
    const seed = Keypair.random().secret();
    const noKeys = async (): Promise<string> => Promise.reject(new Error("no se encontró el programa `stellar`"));
    const noSign: typeof stellar = vi.fn(async (args) => (args[0] === "keys" ? freshAddr() : Promise.reject(new Error("la clave está bloqueada"))));
    const signsAnother: typeof stellar = vi.fn(async (args, input) => {
      if (args[0] === "keys") return account.publicKey();
      const another = TransactionBuilder.cloneFrom(TransactionBuilder.fromXDR(input as string, Networks.TESTNET) as Transaction, { fee: "777" }).build();
      another.sign(account);
      return another.toXDR();
    });
    const cases: [what: string, file: string, io: Partial<CliIo>, says: string][] = [
      ["el sobre no está", missing, {}, "no se pudo leer el sobre: ENOENT"],
      ["no es un sobre", fileWith(seed), {}, "no es un sobre"],
      ["es JSON, pero no un sobre", fileWith({ ...pocket.envelope({ merchant }), amount: "0" }), {}, "amount: "],
      ["el despliegue no está", good, { env: { ...env, POCKET_DEPLOYMENT_FILE: missing } }, "POCKET_DEPLOYMENT_FILE"],
      ["el del Pool tampoco", good, { env: { ...env, DEPLOYMENTS_FILE: missing } }, "DEPLOYMENTS_FILE"],
      ["la dirección del RPC está mal", good, { env: { ...env, RPC_URL: "no es una URL" } }, "RPC_URL"],
      ["el RPC no es https", good, { env: { ...env, RPC_URL: "http://localhost:8000/rpc" } }, "RPC_URL: debe ser una dirección https"],
      ["no hay CLI de Stellar", good, { stellar: noKeys }, "no se encontró el programa `stellar`"],
      ["la CLI de Stellar no firma", good, { stellar: noSign }, "la clave está bloqueada"],
      ["la CLI de Stellar firma otra cosa", good, { stellar: signsAnother }, "otra transacción"],
    ];
    for (const [what, file, io, says] of cases) {
      const { code, result, err } = await run(["--envelope", file, "--source", "ana"], { env, rpc: chain, stellar, ...io });
      expect(err, what).toMatch(/^Error: /);
      expect(err, what).toContain(says);
      expect(err, what).not.toContain(seed.slice(0, 6));
      expect({ code, result }, what).toEqual({ code: 4, result: undefined });
    }
    expect(chain.seen()).toEqual([]);
  });

  it("sin otra configuración, cobra los sobres del `pocket` desplegado en testnet", async () => {
    const { pocket, merchant, stellar } = terminal();
    const { code, result } = await run(["--envelope", fileWith(pocket.envelope({ merchant })), "--source", "ana"], { env: {}, stellar });
    expect(code).toBe(3);
    expect(result).toMatchObject({ error: { code: "POCKET_NOT_FOUND" } });
    expect(JSON.stringify(result)).toContain("CB3DKXZDCHI4PPX2FOPRXAEOJ3CJMDJ6EPXOURMI7H7ZAYRKWWHCKKZ3");
  });

  it("[TM-PKT-30] con un uso incorrecto sale con 2, y no acepta una clave en --source", async () => {
    const stellar = vi.fn(async () => freshAddr());
    const cases: [args: string[], says: string][] = [
      [[], "necesita --envelope y --source"],
      [["--source", "ana"], "necesita --envelope y --source"],
      [["--envelope", "sobre"], "necesita --envelope y --source"],
      [["sobre", "--envelope", "sobre", "--source", "ana"], "no recibe argumentos"],
      [["--envelope", "sobre", "--source", Keypair.random().secret()], "Nunca una clave"],
      [["--envelope", "sobre", "--source", "doce palabras de una frase"], "Nunca una clave"],
      [["--envelope", "sobre", "--source", "--help-me"], ""],
      [["--envelope", "sobre", "--source", "ana", "--challenge", "00"], "--challenge"],
    ];
    for (const [args, says] of cases) {
      const { code, result, err } = await run(args, { stellar });
      expect({ code, result }, args.join(" ")).toEqual({ code: 2, result: undefined });
      expect(err, args.join(" ")).toContain(says);
    }
    expect(stellar).not.toHaveBeenCalled();
  });
});

describe("program", () => {
  const node = program(process.execPath, { ...process.env, SALUDO: "hola" });

  it("corre el programa con esos argumentos, esa entrada y ese entorno, y devuelve lo que escribe", async () => {
    const script = "process.stdin.on('data', (d) => console.log(process.env.SALUDO, process.argv[1], String(d)))";
    expect(await node(["-e", script, "dos palabras"], "entrada")).toBe("hola dos palabras entrada");
    expect(await node(["-e", "console.log('sin entrada')"])).toBe("sin entrada");
  });

  it("si falla, el error es lo que escribió, aunque no leyera la entrada; y si no está, lo dice", async () => {
    const unread = "x".repeat(5_000_000);
    await expect(node(["-e", "console.error('no conozco a ana'); process.exit(1)"], unread)).rejects.toThrow(`${process.execPath}: no conozco a ana`);
    await expect(node(["-e", "process.exit(3)"])).rejects.toThrow("Command failed");
    await expect(program("raiz-no-existe", process.env)([], "entrada")).rejects.toThrow("no se encontró el programa `raiz-no-existe`");
  });
});

/** El texto del código QR de ese sobre. El recibo, que aquí no se lee, va a ceros. */
function qrOf({ contract, pocketId, keyIndex, merchant, amount, contribute, signature }: EnvelopeBody): string {
  const bytes = Buffer.alloc(324);
  Buffer.from(StrKey.decodeContract(contract)).copy(bytes, 0);
  bytes.write(pocketId, 32, "hex");
  bytes[64] = keyIndex;
  Buffer.from(StrKey.decodeEd25519PublicKey(merchant)).copy(bytes, 66);
  bytes.writeBigInt64BE(BigInt(amount), 98);
  bytes[106] = contribute ? 1 : 0;
  bytes.write(signature, 107, "hex");
  return `raiz:sobre:2:${bytes.toString("base64url")}`;
}
