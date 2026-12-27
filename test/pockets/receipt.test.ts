import { describe, expect, it } from "vitest";
import { type Receipt, receiptKeyId, receiptStatement } from "../../src/pockets/receipt.js";
import { VECTORS_OPERATOR } from "../helpers/pocket.js";
import { POCKET_VECTORS } from "../helpers/pocketVectors.js";

const { pocket, operatorKey, envelopes } = POCKET_VECTORS;
const ref = { ...pocket, pocketId: Buffer.from(pocket.pocketId, "hex") };
const receiptOf = (keyIndex: number, level: "A" | "B", observedLedger: number): Receipt => ({
  asset: pocket.asset,
  keyIndex,
  publicKey: pocket.publicKeys[keyIndex] as string,
  cap: BigInt(pocket.cap),
  validUntil: pocket.validUntil,
  redeemUntil: pocket.redeemUntil,
  level,
  observedLedger,
});

describe("el recibo", () => {
  it.each(envelopes.valid)("$name: los bytes y la firma son los de los vectores", ({ keyIndex, receipt }) => {
    const statement = receiptStatement(ref, receiptOf(keyIndex, receipt.level, receipt.observedLedger));
    expect(statement).toHaveLength(264);
    expect(statement.toString("hex")).toBe(receipt.statement);
    expect(Buffer.from(VECTORS_OPERATOR.sign(statement)).toString("hex")).toBe(receipt.signature);
  });

  it("los vectores traen los dos niveles", () => {
    expect(new Set(envelopes.valid.map(({ receipt }) => receipt.level))).toEqual(new Set(["A", "B"]));
  });

  it("el tope son 16 bytes: cabe entero hasta el mayor i128, y no más", () => {
    const capOf = (cap: bigint): string =>
      receiptStatement(ref, { ...receiptOf(0, "A", 1), cap })
        .subarray(235, 251)
        .toString("hex");
    expect(capOf(1n)).toBe(`${"00".repeat(15)}01`);
    expect(capOf(2n ** 64n + 2n)).toBe("00000000000000010000000000000002");
    expect(capOf(2n ** 127n - 1n)).toBe(`7f${"ff".repeat(15)}`);
    expect(() => capOf(2n ** 127n)).toThrow(RangeError);
  });

  it("el key_id son los últimos 4 bytes de la clave pública", () => {
    expect(VECTORS_OPERATOR.publicKey()).toBe(operatorKey);
    expect(receiptKeyId(operatorKey)).toBe(Buffer.from(VECTORS_OPERATOR.rawPublicKey()).toString("hex").slice(-8));
  });
});
