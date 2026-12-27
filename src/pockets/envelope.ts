/**
 * El sobre: un pago a un comercio que firma, sin señal, una llave de un
 * bolsillo. Se cobra con `redeem` del contrato `pocket`, y lo puede enviar
 * cualquier cuenta.
 *
 * El formato es el de la sección 4 de la especificación:
 * https://github.com/JuanWimmin/Protocolo_Raiz/blob/main/docs/protocol/pocket-envelope-v1.md
 */
import { type KeyObject, createHash, createPublicKey, verify } from "node:crypto";
import { RelayerError } from "../errors.js";
import { i128, u32 } from "./bytes.js";
import { type PocketRef, addressBytes, pocketRefBytes } from "./ref.js";
import type { PocketReading, PocketStatus } from "./status.js";

export interface Envelope {
  readonly keyIndex: number;
  /** A quién paga: una cuenta (`G…`) o un contrato (`C…`). */
  readonly merchant: string;
  readonly amount: bigint;
  readonly contribute: boolean;
}

export interface SignedEnvelope extends Envelope {
  /** r ‖ s: 64 bytes, en hexadecimal. */
  readonly signature: string;
}

const DOMAIN = Buffer.from("RAIZ/POCKET/ENVELOPE/v1", "ascii");
/** Lo que va delante de los 65 bytes de una clave P-256 en su SubjectPublicKeyInfo. */
const SPKI_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");
/** La mitad del orden de la curva P-256. */
const HALF_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n / 2n;

/** Lo que firma la llave. El contrato lo rearma con los argumentos de `redeem`. */
export function envelopeMessage(pocket: PocketRef, { keyIndex, merchant, amount, contribute }: Envelope): Buffer {
  return Buffer.concat([DOMAIN, pocketRefBytes(pocket), u32(keyIndex), addressBytes(merchant), i128(amount), Buffer.from([contribute ? 1 : 0])]);
}

/** El identificador del sobre, en hexadecimal: es lo que guarda el contrato al pagarlo. */
export const envelopeDigest = (pocket: PocketRef, envelope: Envelope): string => createHash("sha256").update(envelopeMessage(pocket, envelope)).digest("hex");

/**
 * ¿Firmó esa clave el mensaje? Con las reglas de la red: la clave, sin comprimir
 * (`04`), y `s` en la mitad baja. OpenSSL admite más de una forma de las dos.
 */
export function isSignedBy(publicKey: string, message: Uint8Array, signature: string): boolean {
  if (!publicKey.startsWith("04") || BigInt(`0x${signature.slice(64)}`) > HALF_ORDER) return false;
  let key: KeyObject;
  try {
    key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(publicKey, "hex")]), format: "der", type: "spki" });
  } catch {
    return false; // No es un punto de la curva: el contrato no lo mira al abrir el bolsillo.
  }
  return verify("sha256", message, { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "hex"));
}

/** Por qué no se puede cobrar un sobre. */
export type EnvelopeFault = "unknown_key" | "amount_over_cap" | "invalid_signature";

export const envelopeRejected = (reason: EnvelopeFault, message: string): RelayerError => new RelayerError("ENVELOPE_REJECTED", message, { reason });

/** Lanza ENVELOPE_REJECTED si ese bolsillo no puede pagar el sobre, lo haya pagado ya o no. */
export function assertPayable(ref: PocketRef, pocket: PocketStatus, envelope: SignedEnvelope): void {
  const key = pocket.keys[envelope.keyIndex];
  if (key === undefined) throw envelopeRejected("unknown_key", `El bolsillo no tiene una llave ${envelope.keyIndex}.`);
  if (envelope.amount > pocket.cap) throw envelopeRejected("amount_over_cap", `El monto pasa del tope del bolsillo, que es ${pocket.cap}.`);
  if (!isSignedBy(key.publicKey, envelopeMessage(ref, envelope), envelope.signature)) {
    throw envelopeRejected("invalid_signature", "La firma no vale: no es de esa llave del bolsillo para este contrato, comercio, monto y aporte, o tiene `s` en la mitad alta.");
  }
}

/**
 * Lo que la cadena ya decidió de un sobre: `true` si está pagado, y `false` si
 * todavía se puede cobrar. Lanza si ya no se podrá: la llave pagó otro
 * (ENVELOPE_CONFLICT) o el plazo pasó sin que pagara ninguno (ENVELOPE_EXPIRED).
 *
 * `redeemUntil` es el último ledger en el que paga el contrato. Si es el último
 * que se cerró, lo que se envíe ahora caería en el siguiente.
 */
export function isPaid({ pocket, ledger }: PocketReading, keyIndex: number, digest: string): boolean {
  const key = pocket.keys[keyIndex];
  if (key?.state === "redeemed") {
    if (key.digest === digest) return true;
    throw new RelayerError("ENVELOPE_CONFLICT", "Esa llave del bolsillo ya pagó otro sobre: este no se puede cobrar.", { paidDigest: key.digest });
  }
  const { redeemUntil } = pocket;
  if (ledger >= redeemUntil) throw new RelayerError("ENVELOPE_EXPIRED", "El plazo para cobrar los sobres de este bolsillo ya pasó.", { redeemUntil, ledger });
  return false;
}
