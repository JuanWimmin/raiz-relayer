/** El cobro de un sobre en el servicio (`redeem` de `pocket`), con un RPC de guion. */
import { Address, SorobanDataBuilder, type Transaction, type rpc as sdkRpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { redeemToScVals } from "../../src/stellar/encode.js";
import type { RedeemEnvelopeInput } from "../../src/types.js";
import { captureLogs, testConfig } from "../helpers/app.js";
import { deploymentV2, newContract, writeDeployments } from "../helpers/deployments.js";
import { pocketDeployment, writePocketDeployment } from "../helpers/pocket.js";
import { POCKET_CONTRACT_VECTORS } from "../helpers/pocketVectors.js";
import { type SimResponse, simFailed, simOk } from "../helpers/sim.js";
import { ScriptedRpc, realService } from "../helpers/stellar.js";

/** Los argumentos de la llamada a `redeem` que hizo el contrato de verdad en los vectores. */
const ARGS = POCKET_CONTRACT_VECTORS.calls.find((call) => call.function === "redeem")?.args.map((arg) => arg.xdr) ?? [];
const [pocketId, keyIndex, merchant, amount, contribute, signature] = ARGS.map((arg) => scValToNative(xdr.ScVal.fromXDR(arg, "base64")) as unknown);
const INPUT: RedeemEnvelopeInput = {
  pocketId: Buffer.from(pocketId as Uint8Array).toString("hex"),
  keyIndex: keyIndex as number,
  merchant: merchant as string,
  amount: amount as bigint,
  contribute: contribute as boolean,
  signature: Buffer.from(signature as Uint8Array).toString("hex"),
};

function setup(...sims: SimResponse[]) {
  const v2 = deploymentV2();
  const contract = newContract();
  const config = testConfig({
    DEPLOYMENTS_FILE: writeDeployments(v2.json),
    POCKET_DEPLOYMENT_FILE: writePocketDeployment(pocketDeployment(v2.json, contract)),
  });
  const rpc = new ScriptedRpc();
  rpc.simQueue = sims;
  return { config, contract, rpc, redeem: redeemer(config, rpc) };
}

const redeemer = (config: Config, rpc: ScriptedRpc) => {
  const afterPreflight = vi.fn();
  return { afterPreflight, run: () => realService(config, captureLogs().logger, rpc).redeemEnvelope(INPUT, { afterPreflight }) };
};

/** El fallo de un contrato, como lo cuenta el RPC. */
const failedIn = (contract: string, code: number): SimResponse =>
  simFailed(`HostError: Error(Contract, #${code})\n\nEvent log (newest first):\n   0: [Diagnostic Event] contract:${contract}, topics:[error, Error(Contract, #${code})], data:"x"\n`);

describe("redeemEnvelope", () => {
  it("los argumentos son, byte a byte, los que recibió el contrato de verdad", () => {
    expect(ARGS).toHaveLength(6);
    expect(redeemToScVals(INPUT).map((arg) => arg.toXDR("base64"))).toEqual(ARGS);
    for (const wrong of [-1, 1.5, 2 ** 32]) expect(() => redeemToScVals({ ...INPUT, keyIndex: wrong })).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
    expect(() => redeemToScVals({ ...INPUT, keyIndex: 2 ** 32 - 1 })).not.toThrow();
  });

  it("simula el cobro antes de aceptar la tarea, y luego lo firma y lo envía", async () => {
    const { contract, rpc, redeem } = setup(simOk(), simOk());
    const simulated: Transaction[] = [];
    vi.spyOn(rpc, "simulateTransaction").mockImplementation(async (tx) => {
      simulated.push(tx);
      if (simulated.length === 1) expect(redeem.afterPreflight).not.toHaveBeenCalled();
      return simOk();
    });
    expect(await redeem.run()).toEqual({ txHash: rpc.sent[0], ledger: 4_365_434 });
    expect(redeem.afterPreflight).toHaveBeenCalledOnce();
    for (const tx of simulated) {
      const [operation] = tx.operations;
      if (operation?.type !== "invokeHostFunction" || operation.func.type !== "hostFunctionTypeInvokeContract") throw new Error("no es una llamada a un contrato");
      const { contractAddress, functionName, args } = operation.func.invokeContract;
      expect(Address.fromScAddress(contractAddress).toString()).toBe(contract);
      expect(functionName.toString()).toBe("redeem");
      expect(args.map((arg) => arg.toXDR("base64"))).toEqual(ARGS);
    }
    expect(simulated).toHaveLength(2);
  });

  it("si el contrato no lo paga, lo dice antes de aceptar la tarea, y sus errores hablan del comercio", async () => {
    const pool = (config: Config): string => config.contracts.pool;
    const asset = (config: Config): string => config.contracts.usdc_sac;
    const pocket = (config: Config): string => config.contracts.pocket as string;
    const cases: [of: (config: Config) => string, code: number, expected: string, says: string][] = [
      [pocket, 601, "POCKET_NOT_FOUND", "bolsillo"],
      [pocket, 604, "ENVELOPE_REJECTED", "mayor que cero"],
      [pocket, 607, "ENVELOPE_REJECTED", "llave"],
      [pocket, 608, "ENVELOPE_CONFLICT", "ya pagó"],
      [pocket, 609, "ENVELOPE_REJECTED", "tope"],
      [pocket, 610, "ENVELOPE_EXPIRED", "plazo"],
      [pocket, 613, "CONTRACT_ERROR", "Pool"],
      [pool, 104, "MERCHANT_NOT_FOUND", "comercio"],
      // El #10 y el #11 no dicen de quién es el saldo, y el #13 sale también si la cuenta no existe.
      [asset, 10, "CONTRACT_ERROR", "del comercio, o el emisor"],
      [asset, 11, "TRUSTLINE_DEAUTHORIZED", "del comercio, el de los bolsillos o el del Pool"],
      [asset, 13, "NO_TRUSTLINE", "no existe o no tiene trustline"],
      [asset, 9, "CONTRACT_ERROR", "Allowance"],
    ];
    for (const [of, code, expected, says] of cases) {
      // En la lectura previa, y otra vez en la cola, que vuelve a simular.
      for (const before of [[], [simOk()]]) {
        const { config, rpc, redeem } = setup();
        rpc.simQueue = [...before, failedIn(of(config), code)];
        const error = await redeem.run().then(
          () => undefined,
          (e: unknown) => e as { code: string; message: string },
        );
        expect(error, `#${code}`).toMatchObject({ code: expected, details: { contractCode: code } });
        expect(error?.message).toContain(says);
        expect(error?.message).not.toContain("faucet");
        expect(redeem.afterPreflight).toHaveBeenCalledTimes(before.length);
        expect(rpc.sent).toEqual([]);
      }
    }
  });

  it("si hay que restaurar una entrada, lo dice antes de aceptar la tarea", async () => {
    const restore = { ...(simOk() as sdkRpc.Api.SimulateTransactionSuccessResponse), restorePreamble: { minResourceFee: "1", transactionData: new SorobanDataBuilder() } };
    const { redeem } = setup(restore as SimResponse);
    await expect(redeem.run()).rejects.toMatchObject({ code: "RESTORE_REQUIRED" });
    expect(redeem.afterPreflight).not.toHaveBeenCalled();
  });

  it("sin un `pocket` configurado no hay contrato al que llamar", async () => {
    await expect(redeemer(testConfig(), new ScriptedRpc()).run()).rejects.toMatchObject({ code: "INTERNAL" });
  });
});
