/** Bolsillos con llaves P-256 de verdad, que firman sus sobres como los firma un teléfono. */
import { type KeyObject, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { Networks } from "@stellar/stellar-sdk";
import { type Envelope, envelopeDigest, envelopeMessage } from "../../src/pockets/envelope.js";
import type { PocketRef } from "../../src/pockets/ref.js";
import type { PocketStatus } from "../../src/pockets/status.js";
import { newContract } from "./deployments.js";

const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** Firma con `s` en la mitad baja, como la convierte la app. Dos firmas del mismo mensaje no son iguales. */
export function signP256(key: KeyObject, message: Uint8Array): string {
  const raw = sign("sha256", message, { key, dsaEncoding: "ieee-p1363" }).toString("hex");
  const s = BigInt(`0x${raw.slice(64)}`);
  return raw.slice(0, 64) + (s > ORDER / 2n ? ORDER - s : s).toString(16).padStart(64, "0");
}

/** El cuerpo de `POST /v1/envelopes`. */
export interface EnvelopeBody {
  contract: string;
  pocketId: string;
  keyIndex: number;
  merchant: string;
  amount: string;
  contribute: boolean;
  signature: string;
}

const refOf = ({ contract, pocketId }: Pick<EnvelopeBody, "contract" | "pocketId">): PocketRef => ({
  networkPassphrase: Networks.TESTNET,
  contract,
  pocketId: Buffer.from(pocketId, "hex"),
});

export const digestOf = (body: EnvelopeBody): string => envelopeDigest(refOf(body), { ...body, amount: BigInt(body.amount) });

export interface TestPocket {
  id: string;
  contract: string;
  status: PocketStatus;
  /** Un sobre firmado por la llave `keyIndex`. */
  envelope: (envelope: Partial<Envelope> & Pick<Envelope, "merchant">) => EnvelopeBody;
}

export function newPocket(contract: string, over: Partial<PocketStatus> = {}, keys = 2): TestPocket {
  const id = randomBytes(32).toString("hex");
  const pairs = Array.from({ length: keys }, () => generateKeyPairSync("ec", { namedCurve: "P-256" }));
  const cap = 260_000_000n;
  return {
    id,
    contract,
    status: {
      refunded: false,
      asset: newContract(),
      cap,
      remaining: BigInt(keys) * (cap + (cap * 200n) / 10_000n),
      validUntil: 10_000,
      redeemUntil: 20_000,
      attestationHash: randomBytes(32).toString("hex"),
      keys: pairs.map(({ publicKey }) => ({ publicKey: publicKey.export({ format: "der", type: "spki" }).subarray(-65).toString("hex"), state: "unused" })),
      ...over,
    },
    envelope: ({ keyIndex = 0, merchant, amount = 125_000_000n, contribute = true }) => {
      const message = envelopeMessage(refOf({ contract, pocketId: id }), { keyIndex, merchant, amount, contribute });
      const signature = signP256((pairs[keyIndex] as { privateKey: KeyObject }).privateKey, message);
      return { contract, pocketId: id, keyIndex, merchant, amount: amount.toString(), contribute, signature };
    },
  };
}
