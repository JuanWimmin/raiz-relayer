/** El texto del código QR de un pago sin señal, con los vectores del monorepo. */
import { describe, expect, it } from "vitest";
import { envelopeFromQr } from "../../src/pockets/container.js";
import { envelopeBody } from "../../src/schemas.js";
import { POCKET_VECTORS } from "../helpers/pocketVectors.js";

const { containers, envelopes, pocket } = POCKET_VECTORS;
const invalid = (reason: string): string[][] => containers.invalid.filter((v) => v.reason === reason).map((v) => [v.name, v.container]);

describe("envelopeFromQr", () => {
  it.each(envelopes.valid.map((v) => [v.name, v] as const))("saca el sobre: %s", (_name, { container, keyIndex, merchant, amount, contribute, signature }) => {
    const fields = envelopeFromQr(container);
    expect(fields).toEqual({ contract: pocket.contract, pocketId: pocket.pocketId, keyIndex, merchant, amount, contribute, signature });
    expect(envelopeBody.safeParse(fields).success).toBe(true);
  });

  it.each(invalid("format"))("no es un código de estos: %s", (_name, container) => {
    expect(envelopeFromQr(container)).toBeUndefined();
  });

  it.each([
    ["unknown_merchant_kind", "merchant"],
    ["unknown_contribute", "contribute"],
    ["zero_amount", "amount"],
    ["negative_amount", "amount"],
  ])("un campo que no puede ser: %s", (name, field) => {
    const container = containers.invalid.find((v) => v.name === name)?.container as string;
    expect(envelopeBody.safeParse(envelopeFromQr(container)).error?.issues).toMatchObject([{ path: [field] }]);
  });
});
