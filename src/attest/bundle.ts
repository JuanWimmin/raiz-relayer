/**
 * El paquete de atestación de un bolsillo: las cadenas de certificados de todas
 * sus llaves en un solo archivo. Y el reto, que las liga a ese bolsillo.
 *
 * Los formatos son los de la sección 6 de la especificación:
 * https://github.com/JuanWimmin/Protocolo_Raiz/blob/main/docs/protocol/pocket-envelope-v1.md
 */
import { createHash } from "node:crypto";
import { AttestationError } from "./errors.js";

const BUNDLE_DOMAIN = Buffer.from("RAIZ/POCKET/BUNDLE/v1", "ascii");
const CHALLENGE_DOMAIN = Buffer.from("RAIZ/POCKET/ATTEST/v1", "ascii");
/** Las llaves que admite un bolsillo en el contrato. */
const MAX_KEYS = 16;

/** El reto con el que se crean todas las llaves de un bolsillo (src/pockets/ref.ts). */
export function attestationChallenge(pocketRef: Uint8Array): Buffer {
  return createHash("sha256").update(CHALLENGE_DOMAIN).update(pocketRef).digest();
}

/**
 * Las cadenas del paquete, en el orden de las llaves. Cada certificado, en DER.
 * Lo que lleva dentro cada uno lo mira src/attest/chain.ts.
 */
export function readBundle(bundle: Uint8Array): Buffer[][] {
  const bytes = Buffer.from(bundle);
  let at = 0;
  const take = (length: number): Buffer => {
    if (length > bytes.length - at) throw new AttestationError("malformed_bundle", "El paquete de atestación está cortado.");
    at += length;
    return bytes.subarray(at - length, at);
  };
  const u32 = (): number => take(4).readUInt32BE();

  if (!take(BUNDLE_DOMAIN.length).equals(BUNDLE_DOMAIN)) {
    throw new AttestationError("malformed_bundle", `El archivo no es un paquete de atestación: no empieza por ${BUNDLE_DOMAIN.toString("ascii")}.`);
  }
  const keys = u32();
  if (keys < 1 || keys > MAX_KEYS) throw new AttestationError("malformed_bundle", `El paquete dice que trae ${keys} llaves, y un bolsillo tiene de 1 a ${MAX_KEYS}.`);
  const chains: Buffer[][] = [];
  while (chains.length < keys) {
    const chain: Buffer[] = [];
    for (let left = u32(); left > 0; left--) chain.push(take(u32()));
    chains.push(chain);
  }
  if (at !== bytes.length) throw new AttestationError("malformed_bundle", `Al paquete le sobran ${bytes.length - at} bytes.`);
  return chains;
}
