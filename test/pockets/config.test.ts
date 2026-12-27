/** La configuración del pago diferido: `POCKET_DEPLOYMENT_FILE`, `POCKET_APP` y `RECEIPT_SIGNING_SECRET`. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { RAIZ_APP } from "../../src/attest/policy.js";
import { ConfigError, loadConfig } from "../../src/config.js";
import { testEnv, testSigner } from "../helpers/app.js";
import { type DeploymentV2, cloneJson, deploymentV2, newContract, writeDeployments } from "../helpers/deployments.js";
import { pocketDeployment, writePocketDeployment } from "../helpers/pocket.js";

const inRepo = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url));

interface Setup {
  v2: DeploymentV2;
  pocket: ReturnType<typeof pocketDeployment>;
  env: (extra?: Record<string, string>) => Record<string, string>;
}

/** Un relayer de v2 con su `pocket`. */
function setup(): Setup {
  const v2 = deploymentV2();
  const pocket = pocketDeployment(v2.json, newContract());
  const env = testEnv({ DEPLOYMENTS_FILE: writeDeployments(v2.json), POCKET_DEPLOYMENT_FILE: writePocketDeployment(pocket) });
  return { v2, pocket, env: (extra = {}) => ({ ...env, ...extra }) };
}

function failure(env: Record<string, string>): string {
  try {
    loadConfig(env);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as Error).message;
  }
  throw new Error("se esperaba un ConfigError");
}

describe("la configuración del pago diferido", () => {
  it("sin POCKET_DEPLOYMENT_FILE está apagado, con los dos esquemas", () => {
    const v2 = testEnv({ DEPLOYMENTS_FILE: writeDeployments(deploymentV2().json) });
    for (const env of [testEnv(), v2, { ...v2, POCKET_DEPLOYMENT_FILE: "" }]) {
      const { config, receiptKeypair } = loadConfig(env);
      expect(config.pocket).toBeUndefined();
      expect(receiptKeypair).toBeUndefined();
    }
  });

  it("con él, el contrato entra en la tabla de direcciones y la app es la de RAÍZ; sin llave no se firma ningún recibo", () => {
    const { v2, pocket, env } = setup();
    const { config, receiptKeypair } = loadConfig(env());
    expect(config.pocket).toEqual({ contract: pocket.id, app: RAIZ_APP, receiptKey: undefined });
    expect(config.rolesByAddress[pocket.id]).toBe("pocket");
    // Y en la lista de los que el relayer puede llamar, junto a los del despliegue.
    expect(config.contracts).toMatchObject({ pocket: pocket.id, pool: v2.json.contracts.pool.id, usdc_sac: v2.json.asset.contract });
    expect(receiptKeypair).toBeUndefined();
  });

  it("la llave de los recibos va aparte: en la configuración solo está su parte pública", () => {
    const { env } = setup();
    const receipts = Keypair.random();
    const { config, receiptKeypair } = loadConfig(env({ RECEIPT_SIGNING_SECRET: receipts.secret() }));
    expect(receiptKeypair?.publicKey()).toBe(receipts.publicKey());
    expect(config.pocket?.receiptKey).toBe(receipts.publicKey());
    expect(inspect(config, { depth: null })).not.toContain(receipts.secret());
  });

  it("los recibos se firman con una clave propia: ninguna de las que ya tienen otro uso", () => {
    const { v2, env } = setup();
    const operator = Keypair.random();
    const OPERATOR_KEYS = JSON.stringify([{ id: "op1", publicKey: operator.publicKey(), purpose: "operator", status: "active" }]);
    const used = { "la del relayer": testSigner, "la del admin": v2.admin, "la del operador del despliegue": v2.operator, "una llave de operador": operator };
    for (const [what, key] of Object.entries(used)) {
      const message = failure(env({ OPERATOR_KEYS, RECEIPT_SIGNING_SECRET: key.secret() }));
      expect(message, what).toContain("RECEIPT_SIGNING_SECRET: es una clave que ya tiene otro uso");
      expect(message, what).not.toContain(key.secret());
    }
  });

  it("una llave de recibos mal escrita, o sin contrato, no arranca, y el mensaje no la repite", () => {
    const { env } = setup();
    const secret = Keypair.random().secret();
    const typo = `${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`;
    const wrong = failure(env({ RECEIPT_SIGNING_SECRET: typo }));
    expect(wrong).toContain("RECEIPT_SIGNING_SECRET");
    expect(wrong).not.toContain(typo);

    const { POCKET_DEPLOYMENT_FILE: _file, ...without } = env({ RECEIPT_SIGNING_SECRET: secret });
    expect(failure(without)).toContain("RECEIPT_SIGNING_SECRET: falta POCKET_DEPLOYMENT_FILE");
  });

  it("con un despliegue de v1 no hay pago diferido", () => {
    const { env } = setup();
    expect(failure({ ...testEnv(), POCKET_DEPLOYMENT_FILE: env()["POCKET_DEPLOYMENT_FILE"] as string })).toContain("DEPLOYMENTS_FILE es de v1");
  });

  it("POCKET_APP cambia la app; con otra forma, no arranca", () => {
    const { env } = setup();
    const digest = "AB".repeat(32);
    expect(loadConfig(env({ POCKET_APP: `com.example.app:${digest}` })).config.pocket?.app).toEqual({
      packageName: "com.example.app",
      signingDigest: digest.toLowerCase(),
    });
    expect(loadConfig(env({ POCKET_APP: "" })).config.pocket?.app).toEqual(RAIZ_APP);
    for (const wrong of ["com.example.app", `com.example.app:${digest.slice(1)}`, `:${digest}`, `com.example.app:${digest}:`]) {
      expect(failure(env({ POCKET_APP: wrong })), wrong).toContain("POCKET_APP");
    }
  });

  it("el archivo tiene que ser el de un `pocket` contra este mismo despliegue", () => {
    const { v2, pocket, env } = setup();
    const other = Keypair.random().publicKey();
    const cases: [string, (json: Record<string, unknown>) => void][] = [
      ["schema", (json) => (json["schema"] = "raiz-pocket-deployment/2")],
      ["network", (json) => (json["network"] = "mainnet")],
      ["networkPassphrase", (json) => (json["networkPassphrase"] = "Public Global Stellar Network ; September 2015")],
      ["id", (json) => (json["id"] = other)],
      ["wasmHash", (json) => (json["wasmHash"] = "AB".repeat(32))],
      ["pool", (json) => (json["pool"] = newContract())],
      ["asset.contract", (json) => (json["asset"] = { ...pocket.asset, contract: newContract() })],
      ["asset.code", (json) => (json["asset"] = { ...pocket.asset, code: "EURC" })],
      ["asset.issuer", (json) => (json["asset"] = { ...pocket.asset, issuer: other })],
      ["release", (json) => delete json["release"]],
      ['"admin"', (json) => (json["admin"] = other)],
      ['"decimals"', (json) => (json["asset"] = { ...pocket.asset, decimals: 7 })],
    ];
    for (const [field, change] of cases) {
      const json = cloneJson(pocket) as unknown as Record<string, unknown>;
      change(json);
      const message = failure(env({ POCKET_DEPLOYMENT_FILE: writePocketDeployment(json) }));
      expect(message, field).toContain("no es el despliegue de `pocket` contra el Pool de DEPLOYMENTS_FILE");
      expect(message, field).toContain(field);
    }
    for (const role of ["governance", "treasury"] as const) {
      const message = failure(env({ POCKET_DEPLOYMENT_FILE: writePocketDeployment({ ...pocket, id: v2.json.contracts[role].id }) }));
      expect(message).toContain(`id es el contrato ${role} de DEPLOYMENTS_FILE`);
    }
    expect(failure(env({ POCKET_DEPLOYMENT_FILE: "no/existe.json" }))).toContain("no se pudo leer no/existe.json");
    expect(failure(env({ POCKET_DEPLOYMENT_FILE: writePocketDeployment("{") }))).toContain("no se pudo leer");
  });

  it("el que viene en la imagen es el de testnet, contra el despliegue de v2 de la imagen", () => {
    const { config } = loadConfig(
      testEnv({
        DEPLOYMENTS_FILE: inRepo("config/deployments.v2.testnet.json"),
        POCKET_DEPLOYMENT_FILE: inRepo("config/deployments.pocket.testnet.json"),
      }),
    );
    expect(config.pocket?.contract).toBe("CB3DKXZDCHI4PPX2FOPRXAEOJ3CJMDJ6EPXOURMI7H7ZAYRKWWHCKKZ3");
    const { wasmHash } = JSON.parse(readFileSync(inRepo("config/deployments.pocket.testnet.json"), "utf8")) as { wasmHash: string };
    expect(wasmHash).toBe("fa130dcf73fe06884b23425442614f4a520a454cb3a2c263025c739120bdff04");
  });
});
