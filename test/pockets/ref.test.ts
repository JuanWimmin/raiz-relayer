import { describe, expect, it } from "vitest";
import { pocketRefBytes } from "../../src/pockets/ref.js";
import { POCKET_VECTORS } from "../helpers/pocketVectors.js";

const { networkPassphrase, networkId, contract, pocketId } = POCKET_VECTORS.pocket;
const id = Buffer.from(pocketId, "hex");

describe("de qué bolsillo se habla", () => {
  it("son 104 bytes: la red, el contrato y el bolsillo", () => {
    const ref = pocketRefBytes({ networkPassphrase, contract, pocketId: id });
    expect(ref).toHaveLength(104);
    expect(ref.subarray(0, 32).toString("hex")).toBe(networkId);
    expect(ref.subarray(32, 40).toString("hex")).toBe("0000001200000001");
    expect(ref.subarray(72).equals(id)).toBe(true);
  });

  it("solo admite un contrato y 32 bytes", () => {
    const account = "GBQ5EGCMRZPGRGTCFF7AMNDKKJJDAB3NMO6KUAQVLN6OYIKZB7YP25UP";
    for (const wrong of [account, contract.slice(1), ""]) expect(() => pocketRefBytes({ networkPassphrase, contract: wrong, pocketId: id })).toThrow(TypeError);
    for (const wrong of [id.subarray(1), Buffer.concat([id, Buffer.from([0])])]) {
      expect(() => pocketRefBytes({ networkPassphrase, contract, pocketId: wrong })).toThrow(RangeError);
    }
  });
});
