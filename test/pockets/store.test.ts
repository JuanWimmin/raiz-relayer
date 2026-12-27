import { describe, expect, it } from "vitest";
import { ReceiptStore, type ReceiptsOf, type SignedReceipt } from "../../src/pockets/store.js";
import { freshDatabase } from "../helpers/db.js";

const of: ReceiptsOf = { contract: "CPOCKET", pocketId: "ab".repeat(32), signer: "GSIGNER" };
const receipt = (keyIndex: number, over: Partial<SignedReceipt> = {}): SignedReceipt => ({
  keyIndex,
  level: keyIndex % 2 === 0 ? "A" : "B",
  observedLedger: 5_000_000,
  signature: `${keyIndex.toString(16).padStart(2, "0")}`.repeat(64),
  ...over,
});

describe("los recibos guardados", () => {
  it("se leen por índice de llave, y cada bolsillo, contrato y clave tiene los suyos", () => {
    const store = new ReceiptStore(freshDatabase());
    expect(store.find(of)).toEqual([]);
    const receipts = [receipt(1), receipt(0), receipt(2)];
    expect(store.save(of, receipts)).toEqual(receipts);
    expect(store.find(of)).toEqual([receipt(0), receipt(1), receipt(2)]);
    for (const other of [{ ...of, contract: "COTHER" }, { ...of, pocketId: "cd".repeat(32) }, { ...of, signer: "GOTHER" }]) {
      expect(store.find(other)).toEqual([]);
      store.save(other, [receipt(0, { observedLedger: 6_000_000 })]);
    }
    expect(store.find(of)).toHaveLength(3);
  });

  it("si otra petición se adelantó, valen los suyos", () => {
    const store = new ReceiptStore(freshDatabase());
    const first = [receipt(0), receipt(1)];
    store.save(of, first);
    expect(store.save(of, [receipt(0, { observedLedger: 5_000_001 }), receipt(1, { observedLedger: 5_000_001 })])).toEqual(first);
    expect(store.find(of)).toEqual(first);
  });

  it("o todos o ninguno", () => {
    const store = new ReceiptStore(freshDatabase());
    for (const wrong of [receipt(0), receipt(1, { level: "C" as never }), receipt(1, { signature: "00" }), receipt(-1)]) {
      expect(() => store.save(of, [receipt(0), wrong])).toThrow(/constraint/i);
      expect(store.find(of)).toEqual([]);
    }
  });

  it("guarda cuándo se firmó cada uno", () => {
    const db = freshDatabase();
    new ReceiptStore(db, { now: () => 1_798_000_000_000 }).save(of, [receipt(0)]);
    expect(db.prepare("SELECT issued_at FROM pocket_receipts").all()).toEqual([{ issued_at: 1_798_000_000_000 }]);
  });
});
