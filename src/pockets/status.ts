/**
 * Un bolsillo tal como está en la cadena: lo que devuelve `status` del contrato
 * `pocket` (sección 5.4 de la especificación).
 */
import { StrKey, type xdr } from "@stellar/stellar-sdk";
import { z } from "zod";
import { safeScValToNative } from "../errors.js";

const bytes = (length: number) =>
  z.custom<Uint8Array>((value) => value instanceof Uint8Array && value.length === length).transform((value) => Buffer.from(value).toString("hex"));
const u32 = z.number().int().min(0).max(0xffff_ffff);

/** Un enum del contrato llega como un vector: el nombre de la variante y, si lleva algo, su valor. */
const keyState = z.union([
  z.tuple([z.literal("Unused")]).transform(() => ({ state: "unused" }) as const),
  z.tuple([z.literal("Refunded")]).transform(() => ({ state: "refunded" }) as const),
  z.tuple([z.literal("Redeemed"), bytes(32)]).transform(([, digest]) => ({ state: "redeemed", digest }) as const),
]);

const statusSchema = z
  .strictObject({
    state: z.tuple([z.enum(["Open", "Refunded"])]),
    asset: z.string().refine((s) => StrKey.isValidContract(s)),
    cap: z.bigint().positive(),
    remaining: z.bigint().nonnegative(),
    valid_until: u32,
    redeem_until: u32,
    attestation_hash: bytes(32),
    keys: z.array(z.strictObject({ public_key: bytes(65), state: keyState })).min(1),
  })
  .transform((s) => ({
    refunded: s.state[0] === "Refunded",
    /** El contrato del activo bloqueado (`C…`). */
    asset: s.asset,
    /** Lo más que puede pagar cada llave. */
    cap: s.cap,
    /** Lo que queda bloqueado. */
    remaining: s.remaining,
    validUntil: s.valid_until,
    redeemUntil: s.redeem_until,
    attestationHash: s.attestation_hash,
    /** Por índice. La clave pública son 65 bytes; el digest de una llave cobrada, 32. */
    keys: s.keys.map(({ public_key, state }) => ({ publicKey: public_key, ...state })),
  }));

/** Los bytes van en hexadecimal; los montos, en la unidad mínima del activo. */
export type PocketStatus = z.output<typeof statusSchema>;

/** Un bolsillo y en qué ledger se leyó. */
export interface PocketReading {
  readonly pocket: PocketStatus;
  readonly ledger: number;
}

/** `undefined` si el valor no tiene la forma de `PocketStatus`. */
export function pocketFromScVal(value: xdr.ScVal | undefined): PocketStatus | undefined {
  return statusSchema.safeParse(safeScValToNative(value)).data;
}
