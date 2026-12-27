/** El lector de DER admite una sola forma de escribir cada cosa. */
import { describe, expect, it } from "vitest";
import { DerError, boolean, enumerated, explicit, integer, octetString, oid, readAll, readOne, sequence, setOf } from "../../src/attest/der.js";

const hex = (text: string): Buffer => Buffer.from(text.replaceAll(" ", ""), "hex");
const one = (text: string) => readOne(hex(text));

describe("lo que se lee", () => {
  it("enteros sin signo", () => {
    expect(["02 01 00", "02 01 7f", "02 02 00 80", "02 02 01 00", "02 07 1f ff ff ff ff ff ff"].map((text) => integer(one(text)))).toEqual([
      0,
      127,
      128,
      256,
      Number.MAX_SAFE_INTEGER,
    ]);
    expect(enumerated(one("0a 01 02"))).toBe(2);
  });

  it("booleanos: TRUE es ff, y también cualquier otro byte que no sea cero", () => {
    expect(["01 01 ff", "01 01 00", "01 01 01"].map((text) => boolean(one(text)))).toEqual([true, false, true]);
  });

  it("OID, con números de más de un byte", () => {
    expect(oid(one("06 0a 2b 06 01 04 01 d6 79 02 01 11"))).toBe("1.3.6.1.4.1.11129.2.1.17");
    expect(oid(one("06 03 55 04 03"))).toBe("2.5.4.3");
    expect(oid(one("06 03 88 37 01"))).toBe("2.999.1");
  });

  it("secuencias, conjuntos y etiquetas de contexto, también las largas", () => {
    expect(sequence(one("30 06 02 01 01 02 01 02")).map(integer)).toEqual([1, 2]);
    expect(setOf(one("31 00"))).toEqual([]);
    const tag405 = one("bf 83 15 03 02 01 01");
    expect(tag405).toMatchObject({ class: "context", constructed: true, tag: 405 });
    expect(integer(explicit(tag405))).toBe(1);
  });

  it("largos de uno, dos y tres bytes", () => {
    for (const [header, length] of [["04 7f", 127], ["04 81 80", 128], ["04 82 01 00", 256], ["04 83 01 00 00", 65536]] as const) {
      expect(octetString(readOne(Buffer.concat([hex(header), Buffer.alloc(length)])))).toHaveLength(length);
    }
  });
});

describe("lo que no se admite", () => {
  it.each([
    ["nada", ""],
    ["una etiqueta sin largo", "02"],
    ["un contenido cortado", "02 02 01"],
    ["un largo cortado", "04 82 01"],
    ["bytes detrás", "02 01 01 00"],
    ["un largo indefinido", "30 80 02 01 01 00 00"],
    ["un largo corto escrito como largo", "02 81 01 01"],
    ["un largo con ceros delante", `04 82 00 80 ${"00".repeat(128)}`],
    ["un largo enorme", `04 fe ${"ff".repeat(126)}`],
    ["una etiqueta corta escrita como larga", "bf 1e 00"],
    ["una etiqueta con ceros delante", "bf 80 1f 00"],
    ["una etiqueta enorme", "bf ff ff ff 7f 00"],
    ["una etiqueta cortada", "bf 83"],
  ])("%s", (_, text) => {
    expect(() => one(text)).toThrow(DerError);
  });

  it.each([
    ["un entero vacío", "02 00", integer],
    ["un entero con un cero de más", "02 02 00 01", integer],
    ["un entero negativo", "02 01 ff", integer],
    ["un entero demasiado grande", "02 07 20 00 00 00 00 00 00", integer],
    ["un entero enorme", `02 81 80 ${"7f".repeat(128)}`, integer],
    ["un booleano de dos bytes", "01 02 ff ff", boolean],
    ["un booleano vacío", "01 00", boolean],
    ["un OID vacío", "06 00", oid],
    ["un OID cortado", "06 02 2b 86", oid],
    ["un OID con ceros delante", "06 03 2b 80 01", oid],
    ["un OID con un número enorme", `06 0a 2b ${"ff".repeat(8)} 7f`, oid],
    ["un entero donde va un texto", "02 01 01", octetString],
    ["un texto partido en trozos", "24 03 04 01 61", octetString],
    ["una secuencia sin elementos dentro", "10 00", sequence],
    ["una secuencia donde va un conjunto", "30 00", setOf],
    ["una etiqueta de contexto donde va un entero", "82 01 01", integer],
    ["una etiqueta de contexto sin nada dentro", "a1 00", explicit],
    ["una etiqueta de contexto con dos elementos", "a1 06 02 01 01 02 01 01", explicit],
    ["una etiqueta de contexto que no dice que lleva algo dentro", "81 03 02 01 01", explicit],
    ["un elemento universal donde va uno de contexto", "30 03 02 01 01", explicit],
  ] as const)("%s", (_, text, read) => {
    expect(() => read(one(text))).toThrow(DerError);
  });

  it("un elemento que se sale del que lo contiene", () => {
    expect(() => sequence(one("30 03 02 02 01"))).toThrow(DerError);
    expect(() => readAll(hex("02 01 01 02"))).toThrow(DerError);
  });
});
