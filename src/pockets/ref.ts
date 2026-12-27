/**
 * De qué bolsillo se habla: red, contrato y bolsillo. Son los mismos 104 bytes
 * en el sobre, en el recibo y en el reto de la atestación, y así ninguno de los
 * tres vale en otra red, en otro contrato ni en otro bolsillo.
 *
 * El formato es el de la sección 2 de la especificación:
 * https://github.com/JuanWimmin/Protocolo_Raiz/blob/main/docs/protocol/pocket-envelope-v1.md
 */
import { Address, StrKey, hash } from "@stellar/stellar-sdk";

export interface PocketRef {
  readonly networkPassphrase: string;
  /** El contrato `pocket` (`C…`). */
  readonly contract: string;
  /** 32 bytes. */
  readonly pocketId: Uint8Array;
}

/** Una dirección como la escribe el contrato: el XDR de su `ScVal`. 40 bytes un contrato, 44 una cuenta. */
export const addressBytes = (address: string): Uint8Array => Address.fromString(address).toScVal().toXDR();

/** `network_id ‖ address(contrato) ‖ pocket_id`. */
export function pocketRefBytes({ networkPassphrase, contract, pocketId }: PocketRef): Buffer {
  if (!StrKey.isValidContract(contract)) throw new TypeError(`No es un contrato: ${contract}`);
  if (pocketId.length !== 32) throw new RangeError(`Un pocket_id son 32 bytes, y estos son ${pocketId.length}.`);
  return Buffer.concat([hash(Buffer.from(networkPassphrase, "utf8")), addressBytes(contract), pocketId]);
}
