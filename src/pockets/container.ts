/**
 * El texto del código QR de un pago sin señal: el sobre y su recibo, en 324
 * bytes de posición fija. Es el formato de la sección 8 de la especificación:
 * https://github.com/JuanWimmin/Protocolo_Raiz/blob/main/docs/protocol/pocket-envelope-v1.md
 *
 * Aquí solo se lee el sobre. El recibo es para quien comprueba sin señal; para
 * cobrar, lo que vale es lo que dice la cadena.
 */
import { StrKey } from "@stellar/stellar-sdk";

const CONTAINER_RE = /^raiz:sobre:2:([A-Za-z0-9_-]{432})$/;

/** Cómo se escribe la dirección del comercio según su byte de tipo: una cuenta o un contrato. */
const MERCHANT_KINDS = [StrKey.encodeEd25519PublicKey, StrKey.encodeContract];

/**
 * Los campos del sobre, como los pide `envelopeBody` (src/schemas.ts), que es
 * quien los valida: un byte de tipo o de aporte que no existe deja su campo sin
 * valor. `undefined` si el texto no es un código de estos.
 */
export function envelopeFromQr(text: string): Record<string, unknown> | undefined {
  const encoded = CONTAINER_RE.exec(text)?.[1];
  if (encoded === undefined) return undefined;
  const bytes = Buffer.from(encoded, "base64url");
  return {
    contract: StrKey.encodeContract(bytes.subarray(0, 32)),
    pocketId: bytes.toString("hex", 32, 64),
    keyIndex: bytes.readUInt8(64),
    merchant: MERCHANT_KINDS[bytes.readUInt8(65)]?.(bytes.subarray(66, 98)),
    amount: bytes.readBigInt64BE(98).toString(),
    contribute: [false, true][bytes.readUInt8(106)],
    signature: bytes.toString("hex", 107, 171),
  };
}
