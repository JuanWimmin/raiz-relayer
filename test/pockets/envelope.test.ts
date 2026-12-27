/** El sobre: su mensaje, su digest y su firma, contra los vectores del monorepo; y qué dice de él la cadena. */
import { describe, expect, it } from "vitest";
import { type Envelope, assertPayable, envelopeDigest, envelopeMessage, isPaid, isSignedBy } from "../../src/pockets/envelope.js";
import type { PocketRef } from "../../src/pockets/ref.js";
import type { PocketStatus } from "../../src/pockets/status.js";
import { newContract } from "../helpers/deployments.js";
import { type EnvelopeVector, POCKET_VECTORS } from "../helpers/pocketVectors.js";

const { pocket, envelopes } = POCKET_VECTORS;
const REF: PocketRef = { networkPassphrase: pocket.networkPassphrase, contract: pocket.contract, pocketId: Buffer.from(pocket.pocketId, "hex") };
const envelopeOf = ({ keyIndex, merchant, amount, contribute }: EnvelopeVector): Envelope => ({ keyIndex, merchant, amount: BigInt(amount), contribute });
const keyOf = (index: number): string => pocket.publicKeys[index] as string;

const STATUS: PocketStatus = {
  refunded: false,
  asset: pocket.asset,
  cap: BigInt(pocket.cap),
  remaining: BigInt(pocket.cap) * 18n,
  validUntil: pocket.validUntil,
  redeemUntil: pocket.redeemUntil,
  attestationHash: "00".repeat(32),
  keys: pocket.publicKeys.map((publicKey) => ({ publicKey, state: "unused" })),
};

describe("el sobre", () => {
  it.each(envelopes.valid)("$name: el mensaje, el digest y la firma son los de la especificación", (vector) => {
    const message = envelopeMessage(REF, envelopeOf(vector));
    expect(message.toString("hex")).toBe(vector.message);
    expect(envelopeDigest(REF, envelopeOf(vector))).toBe(vector.digest);
    expect(isSignedBy(keyOf(vector.keyIndex), message, vector.signature)).toBe(true);
  });

  it.each(envelopes.invalid)("$name: la firma no vale. $why", (vector) => {
    const message = envelopeMessage(REF, envelopeOf(vector));
    expect(message.toString("hex")).toBe(vector.message);
    expect(isSignedBy(keyOf(vector.keyIndex), message, vector.signature)).toBe(false);
  });

  it("el monto ocupa 16 bytes, y cabe uno que no cabría en 8", () => {
    const message = envelopeMessage(REF, { ...envelopeOf(envelopes.valid[0] as EnvelopeVector), amount: (1n << 64n) + 5n });
    expect(message.subarray(-17, -1).toString("hex")).toBe("00000000000000010000000000000005");
  });

  it("una clave que la red no lee no firma nada, aunque OpenSSL sí la lea", () => {
    const vector = envelopes.valid[0] as EnvelopeVector;
    const message = envelopeMessage(REF, envelopeOf(vector));
    const xy = keyOf(vector.keyIndex).slice(2);
    // La forma híbrida: la misma clave, con la paridad de `y` en el primer byte.
    const hybrid = (6 + (Number.parseInt(xy.slice(-1), 16) & 1)).toString(16).padStart(2, "0");
    expect(isSignedBy(hybrid + xy, message, vector.signature)).toBe(false);
    // Y un punto que no está en la curva.
    expect(isSignedBy("04" + "11".repeat(64), message, vector.signature)).toBe(false);
  });
});

describe("comprobar un sobre contra su bolsillo", () => {
  const vector = envelopes.valid[0] as EnvelopeVector;
  const signed = { ...envelopeOf(vector), signature: vector.signature };
  const reasonOf = (over: Partial<typeof signed>, ref = REF): unknown => {
    try {
      return assertPayable(ref, STATUS, { ...signed, ...over });
    } catch (e) {
      return (e as { details: { reason: unknown } }).details.reason;
    }
  };

  it("bien firmado y dentro del tope, se puede cobrar", () => {
    expect(() => assertPayable(REF, STATUS, signed)).not.toThrow();
  });

  it("dice por qué no se puede cobrar", () => {
    expect(reasonOf({ keyIndex: 16 })).toBe("unknown_key");
    expect(reasonOf({ amount: STATUS.cap + 1n })).toBe("amount_over_cap");
    expect(reasonOf({ amount: STATUS.cap })).toBe("invalid_signature");
    expect(reasonOf({ keyIndex: 1 })).toBe("invalid_signature");
    expect(reasonOf({}, { ...REF, contract: newContract() })).toBe("invalid_signature");
  });

  it("con la firma en la otra forma, la de `s` alta, tampoco: lo dice, porque la firma sí es de esa llave", () => {
    const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    const { signature } = signed;
    const high = signature.slice(0, 64) + (ORDER - BigInt(`0x${signature.slice(64)}`)).toString(16).padStart(64, "0");
    expect(reasonOf({ signature: high })).toBe("invalid_signature");
    expect(() => assertPayable(REF, STATUS, { ...signed, signature: high })).toThrow(/mitad alta/);
  });

  it("rechazado es ENVELOPE_REJECTED, y no se reintenta", () => {
    expect(() => assertPayable(REF, STATUS, { ...signed, contribute: !signed.contribute })).toThrow(
      expect.objectContaining({ code: "ENVELOPE_REJECTED", http: 422, retryable: false }),
    );
  });
});

describe("qué dice la cadena de un sobre", () => {
  const MINE = "aa".repeat(32);
  const OTHER = "bb".repeat(32);
  const reading = (key: Partial<PocketStatus["keys"][number]> = {}, ledger = pocket.redeemUntil - 1) => ({
    pocket: { ...STATUS, keys: STATUS.keys.map((k, i) => (i === 1 ? ({ ...k, ...key } as PocketStatus["keys"][number]) : k)) },
    ledger,
  });

  it("con la llave sin usar y el plazo abierto, todavía se puede cobrar", () => {
    expect(isPaid(reading(), 1, MINE)).toBe(false);
    // Que otra llave pagara no cambia nada.
    expect(isPaid(reading({ state: "redeemed", digest: OTHER }), 0, MINE)).toBe(false);
  });

  it("si la llave pagó este sobre, está pagado, aunque ya pasara el plazo", () => {
    expect(isPaid(reading({ state: "redeemed", digest: MINE }), 1, MINE)).toBe(true);
    expect(isPaid(reading({ state: "redeemed", digest: MINE }, pocket.redeemUntil + 1), 1, MINE)).toBe(true);
  });

  it("si pagó otro, hay conflicto, y dice cuál, aunque ya pasara el plazo", () => {
    for (const ledger of [pocket.redeemUntil - 1, pocket.redeemUntil + 1]) {
      expect(() => isPaid(reading({ state: "redeemed", digest: OTHER }, ledger), 1, MINE)).toThrow(
        expect.objectContaining({ code: "ENVELOPE_CONFLICT", http: 409, retryable: false, details: { paidDigest: OTHER } }),
      );
    }
  });

  it("vence cuando se cierra el ledger `redeem_until`: lo que se envíe después cae en el siguiente", () => {
    for (const ledger of [pocket.redeemUntil, pocket.redeemUntil + 1]) {
      expect(() => isPaid(reading({}, ledger), 1, MINE)).toThrow(
        expect.objectContaining({ code: "ENVELOPE_EXPIRED", http: 410, retryable: false, details: { redeemUntil: pocket.redeemUntil, ledger } }),
      );
    }
    expect(() => isPaid(reading({ state: "refunded" }, pocket.redeemUntil + 1), 1, MINE)).toThrow(expect.objectContaining({ code: "ENVELOPE_EXPIRED" }));
  });
});
