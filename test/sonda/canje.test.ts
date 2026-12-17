/**
 * La lectura previa del canje que hace la sonda contra la red, aquí contra la
 * red de mentira (helpers/chain.ts), que conoce las reglas de Governance de v1
 * y de v2. La sonda tiene que recorrer el MISMO camino que `POST
 * /v1/invites/redeem` en la 0.5.0 —`mintResident` con el esquema 1,
 * `issueCredential` con el 2— y pararse antes de la cola: no firma ni envía
 * nada, ni siquiera cuando la lectura previa pasa.
 */
import type { Horizon, rpc as sdkRpc } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { canjePreflight, readOnlyService, withoutSend } from "../../scripts/sonda/canje.js";
import type { Config } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import { freshAddr, testConfig } from "../helpers/app.js";
import { type FakeChain, functionOf } from "../helpers/chain.js";
import { deploymentV2, writeDeployments } from "../helpers/deployments.js";
import { fakeNetwork } from "../helpers/relayer.js";

const TERRITORY = "ce47120000000000000000000000000000000000000000000000000000000001";
const NOWHERE = "ab".repeat(32);
const logger = createLogger("silent");

const horizon = {
  loadAccount: async () => {
    throw new Error("Horizon de mentira: la lectura previa del canje no lo usa");
  },
} as unknown as Horizon.Server;

function scene(schema: 1 | 2): { chain: FakeChain; config: Config } {
  const chain = fakeNetwork();
  if (schema === 1) return { chain, config: testConfig() };
  const v2 = deploymentV2();
  chain.territories.set(TERRITORY, "Centro Histórico");
  return { chain, config: testConfig({ DEPLOYMENTS_FILE: writeDeployments(v2.json), RELAYER_SIGNER_SECRET: v2.operator.secret() }) };
}

const serviceOn = (chain: FakeChain, config: Config) => readOnlyService(config, { rpc: chain as unknown as sdkRpc.Server, horizon }, logger);
const simulatedCalls = (chain: FakeChain): Array<string | undefined> => chain.simulated.map((tx) => functionOf(tx));

describe("la lectura previa del canje de la sonda, por el camino de producción", () => {
  it("v1: simula Governance.mint_resident con la cuenta firmante; una dirección nueva pasa y una que ya es residente da ALREADY_RESIDENT", async () => {
    const { chain, config } = scene(1);
    const service = serviceOn(chain, config);
    const resident = freshAddr();
    chain.residents.add(resident);

    expect(await canjePreflight(service, config, freshAddr(), TERRITORY)).toEqual({ code: "ok" });
    expect(await canjePreflight(service, config, resident, TERRITORY)).toMatchObject({ code: "ALREADY_RESIDENT" });

    expect(simulatedCalls(chain)).toEqual(["mint_resident", "mint_resident"]);
    expect(chain.sendAttempts).toEqual([]);
  });

  it("v2: primero Pool.get_territory y después Governance.issue_credential; una dirección nueva en un territorio que existe pasa", async () => {
    const { chain, config } = scene(2);
    const service = serviceOn(chain, config);

    expect(await canjePreflight(service, config, freshAddr(), TERRITORY)).toEqual({ code: "ok" });

    expect(simulatedCalls(chain)).toEqual(["get_territory", "issue_credential"]);
    expect(chain.sendAttempts).toEqual([]);
  });

  it("v2: un territorio que el Pool no conoce da TERRITORY_NOT_FOUND sin llegar a Governance", async () => {
    const { chain, config } = scene(2);

    expect(await canjePreflight(serviceOn(chain, config), config, freshAddr(), NOWHERE)).toMatchObject({ code: "TERRITORY_NOT_FOUND" });

    expect(simulatedCalls(chain)).toEqual(["get_territory"]);
  });

  it("v2: una dirección que ya tiene credencial da ALREADY_RESIDENT (#202)", async () => {
    const { chain, config } = scene(2);
    const resident = freshAddr();
    chain.credentials.set(resident, { territoryId: TERRITORY, issuedAt: 1 });

    expect(await canjePreflight(serviceOn(chain, config), config, resident, TERRITORY)).toMatchObject({ code: "ALREADY_RESIDENT" });
  });

  it("v2: en un territorio con admin propio responde NOT_ISSUING_AUTHORITY y dice por qué; si el operador cambió, también", async () => {
    const { chain, config } = scene(2);
    chain.territoryAdmins.set(TERRITORY, freshAddr());
    expect(await canjePreflight(serviceOn(chain, config), config, freshAddr(), TERRITORY)).toEqual({ code: "NOT_ISSUING_AUTHORITY", reason: "territory_admin" });

    chain.territoryAdmins.clear();
    chain.governanceOperator = freshAddr();
    expect(await canjePreflight(serviceOn(chain, config), config, freshAddr(), TERRITORY)).toEqual({ code: "NOT_ISSUING_AUTHORITY", reason: "operator_changed" });
    expect(chain.sendAttempts).toEqual([]);
  });

  it.each([1, 2] as const)("esquema %i: el servicio de la sonda no envía nada aunque se le pida: la cola no acepta tareas", async (schema) => {
    const { chain, config } = scene(schema);
    const service = serviceOn(chain, config);
    // Sin el freno de la sonda (afterPreflight), la operación llegaría a la cola.
    const attempt =
      schema === 1 ? service.mintResident({ address: freshAddr(), barrioId: TERRITORY }) : service.issueCredential({ address: freshAddr(), territoryId: TERRITORY });

    await expect(attempt).rejects.toThrow(/la sonda no firma ni envía/);
    expect(chain.sendAttempts).toEqual([]);
    expect(chain.seen(), "la red no vio ningún sobre").toEqual([]);
  });

  it("el RPC de la sonda corta sendTransaction por sí solo, sin la cola delante; lo demás llega al RPC", async () => {
    const calls: string[] = [];
    const rpc = {
      sendTransaction: async () => void calls.push("sendTransaction"),
      getHealth: async () => void calls.push("getHealth"),
    } as unknown as sdkRpc.Server;

    const cut = withoutSend(rpc);
    await expect((cut.sendTransaction as () => Promise<unknown>)()).rejects.toThrow(/la sonda no firma ni envía/);
    await cut.getHealth();

    expect(calls).toEqual(["getHealth"]);
  });
});
