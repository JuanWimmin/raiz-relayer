/** Lo que se lee de `status`, con los bytes que devuelve el contrato de verdad. */
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { type PocketStatus, pocketFromScVal } from "../../src/pockets/status.js";
import { statusFields, statusScVal, structScVal } from "../helpers/pocket.js";
import { POCKET_CONTRACT_VECTORS } from "../helpers/pocketVectors.js";

const { calls } = POCKET_CONTRACT_VECTORS;
const read = (base64: string): PocketStatus => pocketFromScVal(xdr.ScVal.fromXDR(base64, "base64")) as PocketStatus;

describe("un bolsillo leído de la cadena", () => {
  it.each(calls)("después de $function", ({ status: { xdr: encoded, state, cap, remaining, keys, ...rest } }) => {
    expect(read(encoded)).toEqual({
      ...rest,
      refunded: state === "Refunded",
      cap: BigInt(cap),
      remaining: BigInt(remaining),
      keys: keys.map((key) => ({ ...key, state: key.state.toLowerCase() })),
    });
  });

  it("los vectores traen los tres estados de una llave y los dos del bolsillo", () => {
    expect(new Set(calls.map(({ status }) => status.state))).toEqual(new Set(["Open", "Refunded"]));
    expect(new Set(calls.flatMap(({ status }) => status.keys.map(({ state }) => state)))).toEqual(new Set(["Unused", "Redeemed", "Refunded"]));
  });

  it("otra cosa no es un bolsillo", () => {
    const pocket = read((calls[1] as (typeof calls)[number]).status.xdr);
    const good = statusFields(pocket);
    expect(pocketFromScVal(statusScVal(pocket))).toEqual(pocket);

    const { cap: _cap, ...withoutCap } = good;
    const [first] = pocket.keys;
    const keys = (key: Record<string, xdr.ScVal>): xdr.ScVal => xdr.ScVal.scvVec([structScVal(key)]);
    const publicKey = xdr.ScVal.scvBytes(Buffer.from((first as PocketStatus["keys"][number]).publicKey, "hex"));
    const unused = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Unused")]);
    const symbol = (name: string): xdr.ScVal => xdr.ScVal.scvSymbol(name);
    const cases: [string, xdr.ScVal | undefined][] = [
      ["nada", undefined],
      ["void", xdr.ScVal.scvVoid()],
      ["sin cap", structScVal(withoutCap)],
      ["un campo de más", structScVal({ ...good, version: xdr.ScVal.scvU32(2) })],
      ["un tope de cero", structScVal({ ...good, cap: nativeToScVal(0n, { type: "i128" }) })],
      ["un resto negativo", structScVal({ ...good, remaining: nativeToScVal(-1n, { type: "i128" }) })],
      ["un activo que es una cuenta", structScVal({ ...good, asset: nativeToScVal("GBQ5EGCMRZPGRGTCFF7AMNDKKJJDAB3NMO6KUAQVLN6OYIKZB7YP25UP", { type: "address" }) })],
      ["un plazo con signo", structScVal({ ...good, valid_until: xdr.ScVal.scvI32(-1) })],
      ["un hash de 31 bytes", structScVal({ ...good, attestation_hash: xdr.ScVal.scvBytes(Buffer.alloc(31)) })],
      ["otro estado", structScVal({ ...good, state: xdr.ScVal.scvVec([symbol("Closed")]) })],
      ["un estado con un valor", structScVal({ ...good, state: xdr.ScVal.scvVec([symbol("Open"), xdr.ScVal.scvU32(1)]) })],
      ["sin llaves", structScVal({ ...good, keys: xdr.ScVal.scvVec([]) })],
      ["una clave de 64 bytes", structScVal({ ...good, keys: keys({ public_key: xdr.ScVal.scvBytes(Buffer.alloc(64)), state: unused }) })],
      ["una llave sin estado", structScVal({ ...good, keys: keys({ public_key: publicKey }) })],
      ["una llave en otro estado", structScVal({ ...good, keys: keys({ public_key: publicKey, state: xdr.ScVal.scvVec([symbol("Expired")]) }) })],
      ["una llave cobrada sin digest", structScVal({ ...good, keys: keys({ public_key: publicKey, state: xdr.ScVal.scvVec([symbol("Redeemed")]) }) })],
    ];
    for (const [what, value] of cases) expect(pocketFromScVal(value), what).toBeUndefined();
    expect(pocketFromScVal(structScVal({ ...good, keys: keys({ public_key: publicKey, state: unused }) }))?.keys).toEqual([
      { publicKey: (first as PocketStatus["keys"][number]).publicKey, state: "unused" },
    ]);
  });
});
