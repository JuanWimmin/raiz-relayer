/**
 * El recibo: lo que firma el operador sobre una llave de un bolsillo, para que
 * un comercio sin señal sepa que está en la cadena, cuánto puede pagar y hasta
 * cuándo.
 *
 * El formato es el de la sección 7 de la especificación:
 * https://github.com/JuanWimmin/Protocolo_Raiz/blob/main/docs/protocol/pocket-envelope-v1.md
 */
import { StrKey } from "@stellar/stellar-sdk";
import type { Level } from "../attest/policy.js";
import { type PocketRef, addressBytes, pocketRefBytes } from "./ref.js";

const DOMAIN = Buffer.from("RAIZ/POCKET/RECEIPT/v1", "ascii");
const LEVEL_BYTE: Readonly<Record<Level, number>> = { A: 1, B: 2 };

export interface Receipt {
  /** El contrato del activo bloqueado (`C…`). */
  readonly asset: string;
  readonly keyIndex: number;
  /** 65 bytes sin comprimir, en hexadecimal. */
  readonly publicKey: string;
  readonly cap: bigint;
  readonly validUntil: number;
  readonly redeemUntil: number;
  readonly level: Level;
  /** El ledger en el que se leyó el bolsillo. */
  readonly observedLedger: number;
}

function u32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function i128(value: bigint): Buffer {
  const bytes = Buffer.alloc(16);
  bytes.writeBigInt64BE(value >> 64n);
  bytes.writeBigUInt64BE(BigInt.asUintN(64, value), 8);
  return bytes;
}

/** Los 264 bytes que se firman con Ed25519, sin pasarlos antes por un hash. */
export function receiptStatement(pocket: PocketRef, receipt: Receipt): Buffer {
  return Buffer.concat([
    DOMAIN,
    pocketRefBytes(pocket),
    addressBytes(receipt.asset),
    u32(receipt.keyIndex),
    Buffer.from(receipt.publicKey, "hex"),
    i128(receipt.cap),
    u32(receipt.validUntil),
    u32(receipt.redeemUntil),
    Buffer.from([LEVEL_BYTE[receipt.level]]),
    u32(receipt.observedLedger),
  ]);
}

/** El `key_id` de una clave del operador (`G…`): los últimos 4 bytes de la clave, en hexadecimal. */
export const receiptKeyId = (publicKey: string): string => Buffer.from(StrKey.decodeEd25519PublicKey(publicKey)).subarray(-4).toString("hex");
