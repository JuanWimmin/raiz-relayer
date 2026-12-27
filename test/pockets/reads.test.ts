/** La lectura de un bolsillo (`status` de `pocket`), con un RPC de guion. */
import { Address, type Transaction, SorobanDataBuilder, rpc as sdkRpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { Config } from "../../src/config.js";
import { pocketFromScVal } from "../../src/pockets/status.js";
import { readPocket } from "../../src/stellar/reads.js";
import type { RpcLike } from "../../src/stellar/submit.js";
import { captureLogs, testConfig } from "../helpers/app.js";
import { deploymentV2, newContract, writeDeployments } from "../helpers/deployments.js";
import { pocketDeployment, writePocketDeployment } from "../helpers/pocket.js";
import { POCKET_CONTRACT_VECTORS, POCKET_VECTORS } from "../helpers/pocketVectors.js";
import { type SimResponse, simFailed, simOk } from "../helpers/sim.js";
import { ScriptedRpc, realService } from "../helpers/stellar.js";

const POCKET_ID = POCKET_VECTORS.pocket.pocketId;
const LEDGER = 5_000_123;

function configWithPocket(): { config: Config; contract: string } {
  const v2 = deploymentV2();
  const contract = newContract();
  const config = testConfig({
    DEPLOYMENTS_FILE: writeDeployments(v2.json),
    POCKET_DEPLOYMENT_FILE: writePocketDeployment(pocketDeployment(v2.json, contract)),
  });
  return { config, contract };
}

/** Responde esas simulaciones, en orden, y guarda lo que se simuló. */
class RecordingRpc extends ScriptedRpc {
  /** El contrato, la función y sus argumentos, que son bytes y van en hexadecimal. */
  readonly calls: { contract: string; fn: string; args: string[] }[] = [];
  override async simulateTransaction(tx: Transaction): Promise<SimResponse> {
    const [operation] = tx.operations;
    if (operation?.type !== "invokeHostFunction" || operation.func.type !== "hostFunctionTypeInvokeContract") throw new Error("no es una llamada a un contrato");
    const { contractAddress, functionName, args } = operation.func.invokeContract;
    this.calls.push({
      contract: Address.fromScAddress(contractAddress).toString(),
      fn: functionName.toString(),
      args: args.map((arg) => Buffer.from(scValToNative(arg) as Uint8Array).toString("hex")),
    });
    return super.simulateTransaction(tx);
  }
}

function scripted(...sims: SimResponse[]): RecordingRpc {
  const rpc = new RecordingRpc();
  rpc.simQueue = sims;
  return rpc;
}
const asRpc = (rpc: object): RpcLike => rpc as RpcLike;

const returning = (retval: xdr.ScVal): SimResponse =>
  ({ ...(simOk() as sdkRpc.Api.SimulateTransactionSuccessResponse), latestLedger: LEDGER, result: { auth: [], retval } }) as SimResponse;
const archived = (retval: xdr.ScVal): SimResponse =>
  ({ ...returning(retval), restorePreamble: { minResourceFee: "1", transactionData: new SorobanDataBuilder() } }) as SimResponse;
const contractError = (code: number): SimResponse => simFailed(`HostError: Error(Contract, #${code})\n\nEvent log (newest first):\n`);

const real = xdr.ScVal.fromXDR(POCKET_CONTRACT_VECTORS.calls[0]?.status.xdr as string, "base64");

describe("readPocket", () => {
  it("simula status(pocket_id) y dice en qué ledger lo leyó; una entrada archivada se lee igual", async () => {
    const { config, contract } = configWithPocket();
    const logs = captureLogs();
    const rpc = scripted(returning(real), archived(real));
    const expected = { pocket: pocketFromScVal(real), ledger: LEDGER };
    expect(await readPocket(asRpc(rpc), config, contract, POCKET_ID, logs.logger)).toEqual(expected);
    expect(rpc.calls).toEqual([{ contract, fn: "status", args: [POCKET_ID] }]);
    expect(logs.text()).not.toContain("archivada");
    expect(await readPocket(asRpc(rpc), config, contract, POCKET_ID, logs.logger)).toEqual(expected);
    expect(logs.text()).toContain("archivada");
  });

  it("si el bolsillo no existe lo dice el contrato; cualquier otro fallo sube tal cual", async () => {
    const { config, contract } = configWithPocket();
    const read = (sim: SimResponse) => readPocket(asRpc(scripted(sim)), config, contract, POCKET_ID);
    await expect(read(contractError(601))).rejects.toMatchObject({ code: "POCKET_NOT_FOUND", details: { contract: "pocket", contractCode: 601 } });
    await expect(read(contractError(699))).rejects.toMatchObject({ code: "CONTRACT_ERROR", details: { contract: "pocket", contractCode: 699 } });
    await expect(read(simFailed("HostError: Error(Budget, ExceededLimit)"))).rejects.toMatchObject({ code: "TX_FAILED" });
    // El 601 de otro contrato no dice nada del bolsillo.
    const other = simFailed(`HostError: Error(Contract, #601)\n\nEvent log (newest first):\n   0: [Diagnostic Event] contract:${newContract()}, topics:[error, Error(Contract, #601)], data:"x"\n`);
    await expect(read(other)).rejects.toMatchObject({ code: "CONTRACT_ERROR" });
  });

  it("una respuesta que no es un bolsillo es un error del relayer, y va al log", async () => {
    const { config, contract } = configWithPocket();
    const logs = captureLogs();
    await expect(readPocket(asRpc(scripted(returning(xdr.ScVal.scvVoid()))), config, contract, POCKET_ID, logs.logger)).rejects.toMatchObject({
      code: "INTERNAL",
      details: { contractId: contract, stage: "status" },
    });
    expect(logs.lines().some((line) => line["level"] === 50)).toBe(true);
  });
});

describe("el servicio", () => {
  it("lee el bolsillo del `pocket` configurado; sin él, no hay de dónde", async () => {
    const { config, contract } = configWithPocket();
    const { logger } = captureLogs();
    const rpc = scripted(returning(real));
    expect((await realService(config, logger, rpc).pocketStatus(POCKET_ID)).ledger).toBe(LEDGER);
    expect(rpc.calls[0]?.contract).toBe(contract);
    await expect(realService(testConfig(), logger, scripted()).pocketStatus(POCKET_ID)).rejects.toMatchObject({ code: "INTERNAL" });
  });
});
