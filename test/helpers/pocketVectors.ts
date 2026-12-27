/**
 * Los vectores del pago diferido, copiados byte a byte del monorepo:
 * contracts/vectors/pocket/envelope-v1.json, en el commit 374709e. Los mismos
 * bytes los comprueban el contrato (Rust) y la app (Kotlin).
 *
 * Si cambian allí, se copia el archivo tal cual y se pone aquí su SHA-256.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const SHA256 = "7d886dc87bef046213d7e02d0630f019e15006f4d9e9d75c6735a9b18bf6d78a";

export interface PocketVectors {
  pocket: { networkPassphrase: string; networkId: string; contract: string; pocketId: string };
  attestation: { challenge: string; bundle: { chains: string[][]; bytes: string; sha256: string } };
}

const bytes = readFileSync(new URL("../fixtures/vectors/pocket-envelope-v1.json", import.meta.url));
const sha256 = createHash("sha256").update(bytes).digest("hex");
if (sha256 !== SHA256) throw new Error(`pocket-envelope-v1.json no es la copia del monorepo: su SHA-256 es ${sha256}.`);

export const POCKET_VECTORS = JSON.parse(bytes.toString("utf8")) as PocketVectors;
