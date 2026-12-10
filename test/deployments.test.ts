/**
 * El archivo de despliegue (`DEPLOYMENTS_FILE`) y la cuenta firmante (D-19).
 *
 * Dos esquemas, una sola configuración:
 *  - sin `schema`, el archivo de v1, que se lee como en la 0.4.0;
 *  - `"schema": "raiz-deployments/2"`, la forma exacta de 4.5 del plan del SOW 2,
 *    sin campos opcionales ni de más.
 * Lo que sale de `loadConfig` tiene la misma forma con los dos. Y el secreto:
 * `RELAYER_SIGNER_SECRET`, con `RELAYER_ADMIN_SECRET` como alias de la 0.4.0.
 */
import { readFileSync } from "node:fs";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { ConfigError, SIGNER_SECRET_ALIAS_WARNING, loadConfig, redactConfig } from "../src/config.js";
import { testEnv } from "./helpers/app.js";
import { type DeploymentV2Json, cloneJson, deploymentV2, newContract, sacOf, writeDeployments } from "./helpers/deployments.js";

const V1 = JSON.parse(readFileSync(new URL("../config/deployments.testnet.json", import.meta.url), "utf8")) as Record<string, string>;
const ROLES = ["pool", "governance", "treasury", "rewards", "yield_adapter"] as const;

/** El entorno de los tests sin ninguna de las dos variables del secreto. */
function envWithoutSecret(extra: Record<string, string> = {}): Record<string, string> {
  const { RELAYER_SIGNER_SECRET: _signer, RELAYER_ADMIN_SECRET: _alias, ...rest } = testEnv();
  return { ...rest, ...extra };
}

/** Carga la configuración con este archivo de despliegue y la clave dada. */
function load(json: unknown, secret: string = Keypair.random().secret(), extra: Record<string, string> = {}) {
  return loadConfig(envWithoutSecret({ DEPLOYMENTS_FILE: writeDeployments(json), RELAYER_SIGNER_SECRET: secret, ...extra }));
}

/** El mensaje del ConfigError que lanza `run`; falla el test si no lanza o si lanza otra cosa. */
function failure(run: () => unknown): string {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as Error).message;
  }
  throw new Error("se esperaba un ConfigError y loadConfig arrancó");
}

type Path = readonly string[];
const dotted = (path: Path): string => path.join(".");

function at(json: unknown, path: Path): Record<string, unknown> {
  let node = json as Record<string, unknown>;
  for (const key of path.slice(0, -1)) node = node[key] as Record<string, unknown>;
  return node;
}
function without(json: DeploymentV2Json, path: Path): DeploymentV2Json {
  const copy = cloneJson(json);
  delete at(copy, path)[path[path.length - 1] as string];
  return copy;
}
function withValue(json: DeploymentV2Json, path: Path, value: unknown): DeploymentV2Json {
  const copy = cloneJson(json);
  at(copy, path)[path[path.length - 1] as string] = value;
  return copy;
}
function withExtra(json: DeploymentV2Json, object: Path, key: string): DeploymentV2Json {
  const copy = cloneJson(json);
  const node = object.length === 0 ? (copy as unknown as Record<string, unknown>) : (at(copy, [...object, ""]) as Record<string, unknown>);
  node[key] = "de más";
  return copy;
}
function valueOf(json: DeploymentV2Json, path: Path): unknown {
  return at(json, path)[path[path.length - 1] as string];
}

/** Cada campo del esquema 2 con valores que no valen. */
const LEAVES: Array<[Path, unknown[]]> = [
  [["network"], ["mainnet", "public", "", 1]],
  [["networkPassphrase"], [Networks.PUBLIC, Networks.FUTURENET, ""]],
  // El tag del despliegue (D-49): v + semver.
  [["release"], ["", 5, "0.5.0-alpha.1", "v0.5", "v0.5.0 "]],
  [["admin"], [newContract(), "G123", Keypair.random().secret()]],
  [["operator"], [newContract(), "GABC"]],
  [["asset", "contract"], [Keypair.random().publicKey(), "C123"]],
  [["asset", "code"], ["", "USDCUSDCUSDCX", "US-DC", 7]],
  [["asset", "issuer"], [newContract()]],
  [["blendPool"], [Keypair.random().publicKey()]],
  ...ROLES.flatMap((role): Array<[Path, unknown[]]> => [
    [["contracts", role, "id"], [Keypair.random().publicKey(), "C"]],
    [["contracts", role, "wasmHash"], ["A".repeat(64), "a".repeat(63), "a".repeat(65), "g".repeat(64), `0x${"a".repeat(62)}`]],
  ]),
];
/** Los objetos del esquema 2: la raíz y los anidados. */
const OBJECTS: Path[] = [[], ["asset"], ["contracts"], ...ROLES.map((role) => ["contracts", role])];
/** Los campos del esquema 2 que nombran un contrato: los cinco de RAÍZ, el del activo y el pool de Blend. */
const CONTRACT_FIELDS: Path[] = [...ROLES.map((role) => ["contracts", role, "id"]), ["asset", "contract"], ["blendPool"]];
/** Cada par de esos campos, una vez: 21. */
const CONTRACT_PAIRS = CONTRACT_FIELDS.flatMap((a, i) => CONTRACT_FIELDS.slice(i + 1).map((b) => [a, b] as const));

describe("DEPLOYMENTS_FILE, esquema 2 (raiz-deployments/2)", () => {
  it("el ejemplo de 4.5, con direcciones válidas, da la configuración única: la cuenta firmante es el operador", () => {
    const v2 = deploymentV2();
    const { config, signerKeypair, warnings } = load(v2.json, v2.operator.secret());
    const { contracts, asset } = v2.json;

    expect(warnings).toEqual([]);
    expect(config.deploymentsSchema).toBe(2);
    expect(config.release).toBe("v0.5.0-alpha.1");
    expect(config.signerAccount).toBe(v2.operator.publicKey());
    expect(config.operatorAccount).toBe(v2.operator.publicKey());
    expect(config.adminAccount).toBe(v2.admin.publicKey());
    expect(config.signerPublicKey).toBe(v2.operator.publicKey());
    expect(signerKeypair.publicKey()).toBe(v2.operator.publicKey());
    // Los cinco contratos y el del activo, que el relayer también invoca (el SAC, para el faucet).
    expect(config.contracts).toEqual({
      pool: contracts.pool.id,
      governance: contracts.governance.id,
      treasury: contracts.treasury.id,
      rewards: contracts.rewards.id,
      yield_adapter: contracts.yield_adapter.id,
      usdc_sac: asset.contract,
    });
    expect(config.asset).toEqual({ contract: asset.contract, code: "USDC", issuer: asset.issuer });
    expect(config.blendPool).toBe(v2.json.blendPool);
    expect(config.rolesByAddress[v2.json.blendPool]).toBe("blend_pool");
    expect(config.rolesByAddress[contracts.treasury.id]).toBe("treasury");
    // Lo que se loguea al arrancar lleva las cuentas y los contratos, nunca el secreto.
    const logged = JSON.stringify(redactConfig(config));
    expect(logged).toContain(v2.admin.publicKey());
    expect(logged).toContain(v2.operator.publicKey());
    expect(logged).not.toContain(v2.operator.secret());
  });

  it("la clave puede ser un firmante de la cuenta del operador, no su maestra: la cuenta sale del archivo, no de la clave", () => {
    const v2 = deploymentV2();
    const signer = Keypair.random();
    const { config } = load(v2.json, signer.secret());
    expect(config.signerAccount).toBe(v2.operator.publicKey());
    expect(config.signerPublicKey).toBe(signer.publicKey());
  });

  it.each(LEAVES.map(([path]) => [dotted(path), path] as const))("si falta %s, no arranca y el mensaje nombra el campo", (name, path) => {
    const message = failure(() => load(without(deploymentV2().json, path)));
    expect(message).toContain(`  - ${name}: `);
  });

  it.each(LEAVES.flatMap(([path, values]) => values.map((value) => [dotted(path), JSON.stringify(value), path, value] as const)))(
    "si %s vale %s, no arranca y el mensaje nombra el campo",
    (name, _shown, path, value) => {
      const message = failure(() => load(withValue(deploymentV2().json, path, value)));
      expect(message).toContain(`  - ${name}: `);
      // Ni siquiera una clave secreta puesta por error en el archivo sale en el mensaje.
      if (typeof value === "string" && value.startsWith("S") && value.length === 56) expect(message).not.toContain(value);
    },
  );

  it.each(OBJECTS.filter((path) => path.length > 0).map((path) => [dotted(path), path] as const))(
    "si falta el objeto %s, no arranca y el mensaje lo nombra",
    (name, path) => {
      const message = failure(() => load(without(deploymentV2().json, path)));
      expect(message).toContain(`  - ${name}: `);
    },
  );

  it.each(OBJECTS.map((path) => [path.length === 0 ? "la raíz" : dotted(path), path] as const))(
    "un campo de más en %s no arranca: el archivo lo escribe un workflow y uno de más es un error suyo",
    (_name, path) => {
      const message = failure(() => load(withExtra(deploymentV2().json, path, "campo_inventado")));
      expect(message).toContain("campo_inventado");
      if (path.length > 0) expect(message).toContain(`  - ${dotted(path)}: `);
    },
  );

  it("los campos de v1 tampoco valen en un archivo de esquema 2", () => {
    const v2 = deploymentV2();
    const message = failure(() => load({ ...v2.json, usdc_sac: v2.json.asset.contract, pool: v2.json.contracts.pool.id }));
    expect(message).toContain("usdc_sac");
    expect(message).toContain("pool");
  });

  it("otra red, o la passphrase de otra red: no arranca, y el mensaje nombra network y networkPassphrase", () => {
    const v2 = deploymentV2();
    expect(failure(() => load(withValue(v2.json, ["network"], "mainnet")))).toContain("  - network: ");
    expect(failure(() => load(withValue(v2.json, ["networkPassphrase"], Networks.PUBLIC)))).toContain("  - networkPassphrase: ");
    const both = failure(() => load({ ...v2.json, network: "mainnet", networkPassphrase: Networks.PUBLIC }));
    expect(both).toContain("  - network: ");
    expect(both).toContain("  - networkPassphrase: ");
  });

  it("asset.contract tiene que ser el contrato del activo (SAC) de asset.code y asset.issuer: si no lo es, no arranca y el mensaje nombra asset.contract", () => {
    const v2 = deploymentV2();
    // Un C… válido que no es el SAC de ese activo…
    expect(failure(() => load(withValue(v2.json, ["asset", "contract"], newContract())))).toContain("  - asset.contract: ");
    // …o el SAC de otro activo: el faucet pagaría con dos activos distintos según la dirección.
    const other = failure(() => load(withValue(v2.json, ["asset", "code"], "EURC")));
    expect(other).toContain("  - asset.contract: ");
    expect(other).toContain("EURC");
    // El del ejemplo, sí.
    expect(load(v2.json).config.asset.contract).toBe(sacOf("USDC", v2.json.asset.issuer));
  });

  it("admin y operator son dos roles: si el archivo trae la misma cuenta para los dos, no arranca", () => {
    const v2 = deploymentV2();
    const message = failure(() => load({ ...v2.json, operator: v2.json.admin }, Keypair.random().secret()));
    expect(message).toContain("operator");
    expect(message).toContain("admin");
  });

  // Cada campo que nombra un contrato nombra uno distinto. El relayer atribuye los errores de
  // contrato por la dirección (rolesByAddress): con dos campos en la misma, el error de uno se
  // atribuiría al otro.
  it.each(CONTRACT_PAIRS.map(([a, b]) => [dotted(a), dotted(b), a, b] as const))(
    "si %s y %s son el mismo contrato, no arranca y el mensaje nombra los dos campos",
    (first, second, a, b) => {
      const json = deploymentV2().json;
      // Se copia sobre el campo que no es asset.contract: ese tiene que seguir siendo el SAC del activo.
      const [from, to] = second === "asset.contract" ? [b, a] : [a, b];
      const message = failure(() => load(withValue(json, to, valueOf(json, from))));
      expect(message).toContain(first);
      expect(message).toContain(second);
      // Y es lo único que falla: una sola línea.
      expect(message.split("\n").filter((line) => line.startsWith("  - "))).toHaveLength(1);
    },
  );

  it("un archivo que no es JSON no arranca, con un ConfigError que dice cuál", () => {
    const file = writeDeployments("{ esto no es json");
    const message = failure(() => loadConfig(envWithoutSecret({ DEPLOYMENTS_FILE: file, RELAYER_SIGNER_SECRET: Keypair.random().secret() })));
    expect(message).toContain(file);
  });
});

describe("DEPLOYMENTS_FILE, un `schema` que no se conoce", () => {
  it.each([["raiz-deployments/1"], ["raiz-deployments/3"], [""], [null], [2], [{ version: 2 }], [["raiz-deployments/2"]]])(
    "schema = %j no arranca",
    (schema) => {
      const message = failure(() => load({ ...deploymentV2().json, schema }));
      expect(message).toContain("schema");
      expect(message).toContain("raiz-deployments/2");
      // El valor no se repite.
      if (typeof schema === "string" && schema !== "") expect(message).not.toContain(JSON.stringify(schema));
    },
  );

  it("el mensaje no repite el valor de `schema`: ni siquiera una clave secreta puesta ahí por error", () => {
    const seed = Keypair.random().secret();
    const message = failure(() => load({ ...deploymentV2().json, schema: seed }));
    expect(message).toContain("  - schema: ");
    expect(message).not.toContain(seed);
  });

  it("con un `schema` desconocido no se lee como v1 aunque traiga los campos de v1", () => {
    const message = failure(() => load({ ...V1, schema: "raiz-deployments/1" }));
    expect(message).toContain("schema");
  });
});

describe("DEPLOYMENTS_FILE, esquema 1 (el de v1, sin `schema`)", () => {
  it("se lee como en la 0.4.0 y da la misma configuración única: la cuenta firmante es el admin", () => {
    const admin = Keypair.random();
    const signer = Keypair.random();
    const { config, warnings } = load({ ...V1, admin: admin.publicKey() }, signer.secret());

    expect(warnings).toEqual([]);
    expect(config.deploymentsSchema).toBe(1);
    expect(config.release).toBeUndefined();
    expect(config.signerAccount).toBe(admin.publicKey());
    expect(config.adminAccount).toBe(admin.publicKey());
    expect(config.operatorAccount).toBeUndefined();
    expect(config.signerPublicKey).toBe(signer.publicKey());
    expect(config.contracts).toEqual({
      pool: V1["pool"],
      governance: V1["governance"],
      treasury: V1["treasury"],
      rewards: V1["rewards"],
      yield_adapter: V1["yield_adapter"],
      usdc_sac: V1["usdc_sac"],
    });
    // En v1 el código del activo es USDC: el archivo no lo dice.
    expect(config.asset).toEqual({ contract: V1["usdc_sac"], code: "USDC", issuer: V1["usdc_issuer"] });
    expect(config.blendPool).toBe(V1["blend_pool"]);
    expect(config.rolesByAddress[V1["blend_pool"] as string]).toBe("blend_pool");
  });

  it("blend_pool sigue siendo opcional en v1", () => {
    const { blend_pool: _blend, ...withoutBlend } = V1;
    const { config } = load({ ...withoutBlend, admin: Keypair.random().publicKey() });
    expect(config.blendPool).toBeUndefined();
    expect(Object.values(config.rolesByAddress)).not.toContain("blend_pool");
  });

  it("con la clave del admin arranca: en v1 el admin ES la cuenta firmante", () => {
    const admin = Keypair.random();
    const { config } = load({ ...V1, admin: admin.publicKey() }, admin.secret());
    expect(config.signerAccount).toBe(admin.publicKey());
    expect(config.signerPublicKey).toBe(admin.publicKey());
  });
});

describe("la clave del admin nunca va en el relayer (plan del SOW 2, 4.1)", () => {
  it("[TM-V2-06] con el esquema 2, si la clave firmante deriva a la cuenta admin, no arranca: con RELAYER_SIGNER_SECRET o con su alias, y sin repetir la clave", () => {
    const v2 = deploymentV2();
    const file = writeDeployments(v2.json);
    for (const variable of ["RELAYER_SIGNER_SECRET", "RELAYER_ADMIN_SECRET"]) {
      const message = failure(() => loadConfig(envWithoutSecret({ DEPLOYMENTS_FILE: file, [variable]: v2.admin.secret() })));
      expect(message, variable).toContain(variable);
      expect(message, variable).toContain(v2.admin.publicKey());
      expect(message, variable).toContain("la clave del admin nunca va en el relayer");
      expect(message, variable).not.toContain(v2.admin.secret());
    }
    // La del operador, con el mismo archivo, sí arranca.
    expect(loadConfig(envWithoutSecret({ DEPLOYMENTS_FILE: file, RELAYER_SIGNER_SECRET: v2.operator.secret() })).config.signerAccount).toBe(
      v2.operator.publicKey(),
    );
  });
});

describe("el secreto: RELAYER_SIGNER_SECRET y su alias RELAYER_ADMIN_SECRET", () => {
  const key = Keypair.random();
  const other = Keypair.random();

  it("solo el nuevo: arranca sin aviso", () => {
    const { config, signerKeypair, warnings } = loadConfig(envWithoutSecret({ RELAYER_SIGNER_SECRET: key.secret() }));
    expect(config.signerPublicKey).toBe(key.publicKey());
    expect(signerKeypair.publicKey()).toBe(key.publicKey());
    expect(warnings).toEqual([]);
  });

  it("solo el viejo: arranca con esa clave y devuelve UN aviso, sin el valor", () => {
    const { config, warnings } = loadConfig(envWithoutSecret({ RELAYER_ADMIN_SECRET: key.secret() }));
    expect(config.signerPublicKey).toBe(key.publicKey());
    expect(warnings).toEqual([SIGNER_SECRET_ALIAS_WARNING]);
    expect(SIGNER_SECRET_ALIAS_WARNING).toContain("RELAYER_ADMIN_SECRET");
    expect(SIGNER_SECRET_ALIAS_WARNING).toContain("RELAYER_SIGNER_SECRET");
    expect(warnings.join(" ")).not.toContain(key.secret());
    expect(JSON.stringify(redactConfig(config))).not.toContain(key.secret());
  });

  it("los dos iguales: arranca con esa clave y sin aviso", () => {
    const { config, warnings } = loadConfig(envWithoutSecret({ RELAYER_SIGNER_SECRET: key.secret(), RELAYER_ADMIN_SECRET: key.secret() }));
    expect(config.signerPublicKey).toBe(key.publicKey());
    expect(warnings).toEqual([]);
  });

  it("los dos distintos: no arranca, y el mensaje nombra las dos variables sin repetir ningún valor", () => {
    const message = failure(() => loadConfig(envWithoutSecret({ RELAYER_SIGNER_SECRET: key.secret(), RELAYER_ADMIN_SECRET: other.secret() })));
    expect(message).toContain("RELAYER_SIGNER_SECRET");
    expect(message).toContain("RELAYER_ADMIN_SECRET");
    expect(message).not.toContain(key.secret());
    expect(message).not.toContain(other.secret());
    expect(message).not.toContain(key.publicKey());
    expect(message).not.toContain(other.publicKey());
  });

  it("ninguno: no arranca y pide RELAYER_SIGNER_SECRET", () => {
    expect(failure(() => loadConfig(envWithoutSecret()))).toMatch(/Falta RELAYER_SIGNER_SECRET.*con la que firma el relayer/);
  });

  it("un valor que no es una seed se rechaza con el nombre de la variable que lo trae, y sin repetirlo", () => {
    const notASeed = `S${"A".repeat(55)}`;
    for (const variable of ["RELAYER_SIGNER_SECRET", "RELAYER_ADMIN_SECRET"]) {
      const message = failure(() => loadConfig(envWithoutSecret({ [variable]: notASeed })));
      expect(message, variable).toContain(`${variable} no es una seed ed25519 válida`);
      expect(message, variable).not.toContain(notASeed);
    }
  });
});

describe("TX_TIMEOUT_SECONDS", () => {
  it("el mínimo es 20 s: stellar-core no admite un sobre cuyo maxTime quede a menos de unos dos ledgers de su hora. 19 no arranca; 20 sí", () => {
    expect(failure(() => loadConfig(testEnv({ TX_TIMEOUT_SECONDS: "19" })))).toContain("TX_TIMEOUT_SECONDS");
    expect(failure(() => loadConfig(testEnv({ TX_TIMEOUT_SECONDS: "10" })))).toContain("TX_TIMEOUT_SECONDS");
    expect(loadConfig(testEnv({ TX_TIMEOUT_SECONDS: "20" })).config.txTimeoutSeconds).toBe(20);
    expect(loadConfig(testEnv()).config.txTimeoutSeconds).toBe(30);
  });
});
