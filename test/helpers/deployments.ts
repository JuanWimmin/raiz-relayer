/**
 * Archivos de despliegue de esquema 2 (`raiz-deployments/2`, plan del SOW 2,
 * 4.5) para los tests: la forma exacta del ejemplo, con direcciones válidas
 * generadas en cada llamada. Las cuentas llevan su `Keypair` para que el test
 * pueda configurar al relayer con la clave del operador (o, a propósito, con la
 * del admin).
 */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Asset, Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { tmpDir } from "./tmp.js";

export const SCHEMA_2 = "raiz-deployments/2";

/** Un contrato C… nuevo (32 bytes al azar). */
export const newContract = (): string => StrKey.encodeContract(randomBytes(32));
/** Un hash de Wasm: 64 caracteres hexadecimales en minúsculas. */
export const newWasmHash = (): string => randomBytes(32).toString("hex");
/** El contrato del activo (SAC) de `code:issuer` en testnet: se calcula sin red. */
export const sacOf = (code: string, issuer: string): string => new Asset(code, issuer).contractId(Networks.TESTNET);

export interface ContractEntry {
  id: string;
  wasmHash: string;
}

export interface DeploymentV2Json {
  schema: string;
  network: string;
  networkPassphrase: string;
  release: string;
  admin: string;
  operator: string;
  asset: { contract: string; code: string; issuer: string };
  blendPool: string;
  contracts: {
    pool: ContractEntry;
    governance: ContractEntry;
    treasury: ContractEntry;
    rewards: ContractEntry;
    yield_adapter: ContractEntry;
  };
}

export interface DeploymentV2 {
  admin: Keypair;
  operator: Keypair;
  json: DeploymentV2Json;
}

const entry = (): ContractEntry => ({ id: newContract(), wasmHash: newWasmHash() });

/** El ejemplo de 4.5 con direcciones válidas recién generadas. El contrato del activo es el SAC de su código y su emisor. */
export function deploymentV2(): DeploymentV2 {
  const admin = Keypair.random();
  const operator = Keypair.random();
  const issuer = Keypair.random().publicKey();
  return {
    admin,
    operator,
    json: {
      schema: SCHEMA_2,
      network: "testnet",
      networkPassphrase: Networks.TESTNET,
      release: "v0.5.0-alpha.1",
      admin: admin.publicKey(),
      operator: operator.publicKey(),
      asset: { contract: sacOf("USDC", issuer), code: "USDC", issuer },
      blendPool: newContract(),
      contracts: {
        pool: entry(),
        governance: entry(),
        treasury: entry(),
        rewards: entry(),
        yield_adapter: entry(),
      },
    },
  };
}

/** Escribe el archivo en una carpeta temporal del test y devuelve su ruta. Solo dentro de un test. */
export function writeDeployments(json: unknown, dir: string = tmpDir()): string {
  const file = join(dir, "deployments.json");
  writeFileSync(file, typeof json === "string" ? json : JSON.stringify(json, null, 2));
  return file;
}

/** Copia profunda, para estropear un campo sin tocar el original. */
export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
