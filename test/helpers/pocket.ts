/** Un bolsillo y un despliegue de `pocket` para los tests. */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, Networks, nativeToScVal, scvSortedMap, xdr } from "@stellar/stellar-sdk";
import type { PocketStatus } from "../../src/pockets/status.js";
import { type DeploymentV2Json, newWasmHash } from "./deployments.js";
import { tmpDir } from "./tmp.js";

/**
 * La clave que firma los recibos de los vectores. Es pública: su semilla está en
 * las notas de envelope-v1.json, y no protege nada.
 */
export const VECTORS_OPERATOR = Keypair.fromRawEd25519Seed(createHash("sha256").update("raiz/vectors/pocket/operator").digest());

/** El `deployments.pocket.json` de ese contrato contra el Pool de `host`. */
export const pocketDeployment = (host: DeploymentV2Json, id: string) => ({
  schema: "raiz-pocket-deployment/1",
  network: "testnet",
  networkPassphrase: Networks.TESTNET as string,
  release: "v0.6.0-alpha.1",
  id,
  wasmHash: newWasmHash(),
  pool: host.contracts.pool.id,
  asset: { ...host.asset },
});

/** Lo escribe en una carpeta temporal del test y devuelve su ruta. */
export function writePocketDeployment(json: unknown): string {
  const file = join(tmpDir(), "deployments.pocket.json");
  writeFileSync(file, typeof json === "string" ? json : JSON.stringify(json, null, 2));
  return file;
}

const field = (key: string, val: xdr.ScVal): xdr.ScMapEntry => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
const enumOf = (name: string, ...values: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), ...values]);
const hex = (value: string): xdr.ScVal => xdr.ScVal.scvBytes(Buffer.from(value, "hex"));

const keyStateScVal = (key: PocketStatus["keys"][number]): xdr.ScVal => {
  if (key.state === "redeemed") return enumOf("Redeemed", hex(key.digest));
  return enumOf(key.state === "unused" ? "Unused" : "Refunded");
};

/** Los campos de ese bolsillo, como los devuelve `status` en el contrato. */
export const statusFields = (pocket: PocketStatus): Record<string, xdr.ScVal> => ({
  asset: nativeToScVal(pocket.asset, { type: "address" }),
  attestation_hash: hex(pocket.attestationHash),
  cap: nativeToScVal(pocket.cap, { type: "i128" }),
  keys: xdr.ScVal.scvVec(pocket.keys.map((key) => structScVal({ public_key: hex(key.publicKey), state: keyStateScVal(key) }))),
  redeem_until: xdr.ScVal.scvU32(pocket.redeemUntil),
  remaining: nativeToScVal(pocket.remaining, { type: "i128" }),
  state: enumOf(pocket.refunded ? "Refunded" : "Open"),
  valid_until: xdr.ScVal.scvU32(pocket.validUntil),
});

export const structScVal = (fields: Record<string, xdr.ScVal>): xdr.ScVal => scvSortedMap(Object.entries(fields).map(([key, val]) => field(key, val)));
export const statusScVal = (pocket: PocketStatus): xdr.ScVal => structScVal(statusFields(pocket));
