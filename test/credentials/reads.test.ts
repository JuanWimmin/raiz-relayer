/**
 * Las lecturas de credenciales de v2 en Governance (src/stellar/reads.ts), con
 * un RPC de guion: lo que se decodifica de `get_credential` y de `config()`, y
 * cómo se dice por qué el relayer no es la autoridad que emite y revoca. Son
 * los bordes; el camino entero va en test/invites/redeemV2.test.ts y en
 * test/operator/credentials.test.ts.
 */
import { Address, Keypair, SorobanDataBuilder, rpc as sdkRpc, scvSortedMap, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { Config } from "../../src/config.js";
import {
  OPERATOR_CHANGED_MESSAGE,
  TERRITORY_ADMIN_MESSAGE,
  assertCanIssueCredential,
  assertCanRevokeCredential,
  credentialFromScVal,
  readCredential,
} from "../../src/stellar/reads.js";
import type { RpcLike } from "../../src/stellar/submit.js";
import { captureLogs, testConfig } from "../helpers/app.js";
import { credentialScVal, governanceConfigScVal } from "../helpers/chain.js";
import { deploymentV2, writeDeployments } from "../helpers/deployments.js";
import { type SimResponse, simFailed, simOk } from "../helpers/sim.js";
import { ScriptedRpc } from "../helpers/stellar.js";

const TERRITORY = "ab".repeat(32);
const TREASURY = Address.contract(Buffer.alloc(32, 3)).toString();

function v2(): Config {
  return testConfig({ DEPLOYMENTS_FILE: writeDeployments(deploymentV2().json) });
}

/** Un RPC que responde esas simulaciones, en orden. */
function scripted(...sims: SimResponse[]): RpcLike {
  const rpc = new ScriptedRpc();
  rpc.simQueue = sims;
  return rpc as unknown as RpcLike;
}

const returning = (retval: xdr.ScVal): SimResponse => ({ ...(simOk() as sdkRpc.Api.SimulateTransactionSuccessResponse), result: { auth: [], retval } });
const archived = (retval: xdr.ScVal): SimResponse =>
  ({
    ...(returning(retval) as sdkRpc.Api.SimulateTransactionSuccessResponse),
    restorePreamble: { minResourceFee: "1", transactionData: new SorobanDataBuilder() },
  }) as SimResponse;
const contractError = (code: number): SimResponse => simFailed(`HostError: Error(Contract, #${code})\n\nEvent log (newest first):\n`);
const field = (key: string, val: xdr.ScVal): xdr.ScMapEntry => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
const rolesWith = (operator: string): xdr.ScVal => governanceConfigScVal({ admin: Keypair.random().publicKey(), operator, treasury: TREASURY });

describe("la credencial que devuelve get_credential", () => {
  const resident = Keypair.random().publicKey();
  const good = credentialScVal(resident, { territoryId: TERRITORY, issuedAt: 1_796_000_000 });

  it("se lee con su residente, su territorio en hex y su emisión en segundos", () => {
    expect(credentialFromScVal(good)).toEqual({ resident, territoryId: TERRITORY, issuedAt: 1_796_000_000 });
    const contract = Address.contract(Buffer.alloc(32, 9)).toString();
    expect(credentialFromScVal(credentialScVal(contract, { territoryId: TERRITORY, issuedAt: 1 }))?.resident).toBe(contract);
  });

  it("algo que no tiene esa forma no es una credencial", () => {
    const bytes = xdr.ScVal.scvBytes(Buffer.from(TERRITORY, "hex"));
    const who = Address.fromString(resident).toScVal();
    const when = xdr.ScVal.scvU64(1n);
    const cases: Array<[string, xdr.ScVal | undefined]> = [
      ["nada", undefined],
      ["void", xdr.ScVal.scvVoid()],
      ["un mapa vacío", xdr.ScVal.scvMap(null)],
      ["una clave que no es un símbolo", xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvU32(1), val: who })])],
      ["sin issued_at", scvSortedMap([field("resident", who), field("territory_id", bytes)])],
      ["issued_at con signo", scvSortedMap([field("issued_at", xdr.ScVal.scvI64(1n)), field("resident", who), field("territory_id", bytes)])],
      ["issued_at que no cabe exacto", scvSortedMap([field("issued_at", xdr.ScVal.scvU64(2n ** 63n)), field("resident", who), field("territory_id", bytes)])],
      ["un territorio de 31 bytes", scvSortedMap([field("issued_at", when), field("resident", who), field("territory_id", xdr.ScVal.scvBytes(Buffer.alloc(31)))])],
      ["un residente que no es una dirección", scvSortedMap([field("issued_at", when), field("resident", xdr.ScVal.scvSymbol("x")), field("territory_id", bytes)])],
    ];
    for (const [what, value] of cases) expect(credentialFromScVal(value), what).toBeUndefined();
  });

  it("readCredential: NotAResident (#203) es que no tiene; una entrada archivada se lee igual; otra respuesta es un error", async () => {
    const config = v2();
    const logs = captureLogs();
    expect(await readCredential(scripted(returning(good)), config, resident, logs.logger)).toEqual(credentialFromScVal(good));
    expect(await readCredential(scripted(contractError(203)), config, resident, logs.logger)).toBeUndefined();
    expect(await readCredential(scripted(archived(good)), config, resident, logs.logger)).toEqual(credentialFromScVal(good));
    expect(logs.lines().some((line) => String(line["msg"]).includes("entrada archivada"))).toBe(true);

    // Otro error del contrato, traducido con el esquema; uno sin código, como cualquier simulación fallida.
    await expect(readCredential(scripted(contractError(205)), config, resident, logs.logger)).rejects.toMatchObject({
      code: "CONTRACT_ERROR",
      details: { contract: "governance", name: "ProposalNotFound" },
    });
    await expect(readCredential(scripted(simFailed("HostError: Error(WasmVm, InvalidAction)")), config, resident)).rejects.toMatchObject({ code: "TX_FAILED" });
    // Una respuesta sin la forma de la credencial, o la de otra dirección: INTERNAL, y un error en el log.
    await expect(readCredential(scripted(simOk()), config, resident, logs.logger)).rejects.toMatchObject({ code: "INTERNAL" });
    const other = credentialScVal(Keypair.random().publicKey(), { territoryId: TERRITORY, issuedAt: 1 });
    await expect(readCredential(scripted(returning(other)), config, resident, logs.logger)).rejects.toMatchObject({ code: "INTERNAL" });
    expect(logs.lines().filter((line) => Number(line["level"]) >= 50).map((line) => line["method"])).toEqual(["get_credential", "get_credential"]);
  });
});

describe("las lecturas previas de emitir y revocar", () => {
  it("pasan si Governance aceptaría la llamada; si pide restaurar entradas, RESTORE_REQUIRED como el envío", async () => {
    const config = v2();
    await expect(assertCanIssueCredential(scripted(simOk()), config, [], TERRITORY)).resolves.toBeUndefined();
    await expect(assertCanRevokeCredential(scripted(simOk()), config, [], TERRITORY)).resolves.toBeUndefined();
    await expect(assertCanIssueCredential(scripted(archived(xdr.ScVal.scvVoid())), config, [], TERRITORY)).rejects.toMatchObject({
      code: "RESTORE_REQUIRED",
      retryable: true,
    });
  });

  it("los rechazos del contrato salen con su código: ALREADY_RESIDENT al emitir, NOT_A_RESIDENT al revocar", async () => {
    const config = v2();
    await expect(assertCanIssueCredential(scripted(contractError(202)), config, [], TERRITORY)).rejects.toMatchObject({ code: "ALREADY_RESIDENT" });
    await expect(assertCanRevokeCredential(scripted(contractError(203)), config, [], TERRITORY)).rejects.toMatchObject({ code: "NOT_A_RESIDENT" });
  });

  it("Unauthorized (#201): con el operador de Governance como cuenta del relayer, el territorio tiene admin propio; si no, el operador cambió, y eso va al log como error", async () => {
    const config = v2();
    const logs = captureLogs();
    await expect(
      assertCanRevokeCredential(scripted(contractError(201), returning(rolesWith(config.signerAccount))), config, [], TERRITORY, logs.logger),
    ).rejects.toMatchObject({ code: "NOT_ISSUING_AUTHORITY", message: TERRITORY_ADMIN_MESSAGE, details: { reason: "territory_admin", territoryId: TERRITORY } });
    expect(logs.lines().filter((line) => Number(line["level"]) >= 50)).toEqual([]);

    const other = Keypair.random().publicKey();
    await expect(assertCanIssueCredential(scripted(contractError(201), returning(rolesWith(other))), config, [], TERRITORY, logs.logger)).rejects.toMatchObject({
      code: "NOT_ISSUING_AUTHORITY",
      message: OPERATOR_CHANGED_MESSAGE,
      details: { reason: "operator_changed", territoryId: TERRITORY, name: "Unauthorized" },
    });
    expect(logs.lines().filter((line) => Number(line["level"]) >= 50)).toMatchObject([{ operator: other, signerAccount: config.signerAccount, territoryId: TERRITORY }]);
  });

  it("si no se puede leer el operador, no se adivina: el error de esa lectura (y una respuesta sin su forma, INTERNAL)", async () => {
    const config = v2();
    await expect(assertCanIssueCredential(scripted(contractError(201), contractError(205)), config, [], TERRITORY)).rejects.toMatchObject({
      code: "CONTRACT_ERROR",
      details: { name: "ProposalNotFound" },
    });
    await expect(assertCanIssueCredential(scripted(contractError(201), simOk()), config, [], TERRITORY)).rejects.toMatchObject({ code: "INTERNAL" });
    const noOperator = scvSortedMap([field("admin", Address.fromString(Keypair.random().publicKey()).toScVal())]);
    await expect(assertCanIssueCredential(scripted(contractError(201), returning(noOperator)), config, [], TERRITORY)).rejects.toMatchObject({ code: "INTERNAL" });
  });
});
