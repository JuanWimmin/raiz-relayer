/**
 * Los vectores del pago diferido, copiados byte a byte del monorepo
 * (contracts/vectors/pocket/):
 *
 *  - `envelope-v1.json`, en el commit 374709e: el sobre, el recibo y la
 *    atestación. Los mismos bytes los comprueban el contrato (Rust) y la app
 *    (Kotlin).
 *  - `contract-v1.json`, en el commit 656203e: lo que recibe y devuelve el
 *    contrato de verdad.
 *
 * Si cambian allí, se copia el archivo tal cual y se pone aquí su SHA-256.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export interface PocketVectors {
  pocket: {
    networkPassphrase: string;
    networkId: string;
    contract: string;
    pocketId: string;
    asset: string;
    cap: string;
    validUntil: number;
    redeemUntil: number;
    publicKeys: string[];
  };
  attestation: { challenge: string; bundle: { chains: string[][]; bytes: string; sha256: string } };
  /** La clave del operador que firma los recibos de los vectores. */
  operatorKey: string;
  envelopes: {
    valid: (EnvelopeVector & {
      digest: string;
      receipt: { level: "A" | "B"; observedLedger: number; statement: string; signature: string };
      /** El texto del código QR: el sobre y el recibo. */
      container: string;
    })[];
    /** Sobres que el contrato rechaza por su firma. `message` es lo que rearma con esos campos. */
    invalid: (EnvelopeVector & { why: string })[];
  };
  /** Códigos QR que quien comprueba sin señal tiene que rechazar, y por qué. */
  containers: { invalid: { name: string; reason: string; container: string }[] };
}

export interface EnvelopeVector {
  name: string;
  keyIndex: number;
  merchant: string;
  amount: string;
  contribute: boolean;
  /** Lo que firma la llave, en hexadecimal. */
  message: string;
  /** r ‖ s, en hexadecimal. */
  signature: string;
}

export interface PocketContractVectors {
  calls: {
    function: string;
    /** Los argumentos en orden, con su `ScVal` en base64. */
    args: { name: string; xdr: string }[];
    /** El bolsillo como queda tras la llamada. `xdr` es lo que devuelve `status`, en base64. */
    status: {
      state: "Open" | "Refunded";
      asset: string;
      cap: string;
      remaining: string;
      validUntil: number;
      redeemUntil: number;
      attestationHash: string;
      keys: { publicKey: string; state: "Unused" | "Redeemed" | "Refunded"; digest?: string }[];
      xdr: string;
    };
  }[];
}

function copyOf<T>(file: string, expected: string): T {
  const bytes = readFileSync(new URL(`../fixtures/vectors/${file}`, import.meta.url));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== expected) throw new Error(`${file} no es la copia del monorepo: su SHA-256 es ${sha256}.`);
  return JSON.parse(bytes.toString("utf8")) as T;
}

export const POCKET_VECTORS = copyOf<PocketVectors>("pocket-envelope-v1.json", "7d886dc87bef046213d7e02d0630f019e15006f4d9e9d75c6735a9b18bf6d78a");
export const POCKET_CONTRACT_VECTORS = copyOf<PocketContractVectors>(
  "pocket-contract-v1.json",
  "17ed8355ac5012fd6e80c46ae5ffdd537a89e25f47039916e12164b0c682494c",
);
