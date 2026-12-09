/**
 * Formato `raiz-invite-v1`: los vectores de referencia (anexo A del plan,
 * docs/vectors/raiz-invite-v1.json) y lo que el símbolo de control detecta.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  INVITE_ALPHABET,
  INVITE_CODE_LENGTH,
  INVITE_DATA_SYMBOLS,
  INVITE_FORMAT,
  formatInviteCode,
  generateInviteCode,
  hashInviteCode,
  inviteCheckSymbol,
  inviteCodeFromEntropy,
  normalizeInviteCode,
} from "../../src/invites/code.js";

interface Vectors {
  format: string;
  alphabet: string;
  dataSymbols: number;
  checkSymbols: number;
  vectors: Array<{ entropyHex: string; code: string; normalized: string; sha256: string }>;
  equivalents: Array<{ typed: string; normalized: string }>;
}

const reference = JSON.parse(
  readFileSync(new URL("../../docs/vectors/raiz-invite-v1.json", import.meta.url), "utf8"),
) as Vectors;

describe("vectores de referencia", () => {
  it("el formato es el del archivo de vectores", () => {
    expect(INVITE_FORMAT).toBe(reference.format);
    expect(INVITE_ALPHABET).toBe(reference.alphabet);
    expect(INVITE_DATA_SYMBOLS).toBe(reference.dataSymbols);
    expect(INVITE_CODE_LENGTH).toBe(reference.dataSymbols + reference.checkSymbols);
    expect(reference.vectors).toHaveLength(5);
  });

  it.each(reference.vectors)("$entropyHex → $code", (v) => {
    const normalized = inviteCodeFromEntropy(Buffer.from(v.entropyHex, "hex"));
    expect(normalized).toBe(v.normalized);
    expect(formatInviteCode(normalized)).toBe(v.code);
    expect(normalizeInviteCode(v.code)).toBe(v.normalized);
    expect(hashInviteCode(normalized).toString("hex")).toBe(v.sha256);
  });

  it.each(reference.equivalents)("lo tecleado como \"$typed\" es el mismo código", (e) => {
    expect(normalizeInviteCode(e.typed)).toBe(e.normalized);
  });

  it("el hash lleva el prefijo de dominio: no es el SHA-256 del código a secas", () => {
    const v = reference.vectors[2]!;
    expect(hashInviteCode(v.normalized)).toHaveLength(32);
    const bare = createHash("sha256").update(v.normalized, "ascii").digest("hex");
    expect(bare).not.toBe(v.sha256);
    const withDomain = createHash("sha256").update(`raiz-invite-v1\0${v.normalized}`, "ascii").digest("hex");
    expect(withDomain).toBe(v.sha256);
  });
});

describe("generación", () => {
  it("un código nuevo sale de 12 bytes del generador y se valida a sí mismo", () => {
    const sizes: number[] = [];
    const code = generateInviteCode((size) => {
      sizes.push(size);
      return Buffer.from("0123456789abcdef01234567", "hex");
    });
    expect(sizes).toEqual([12]);
    expect(code).toBe("04HMASW9NF6YY0938NKM");
    expect(normalizeInviteCode(code)).toBe(code);
  });

  it("con el generador del sistema: forma válida y sin repetirse", () => {
    const codes = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const code = generateInviteCode();
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{20}$/);
      expect(normalizeInviteCode(formatInviteCode(code))).toBe(code);
      codes.add(code);
    }
    expect(codes.size).toBe(200);
  });

  it("el bit más bajo de los 12 bytes no se usa: son 95 bits", () => {
    const a = inviteCodeFromEntropy(Buffer.from("0123456789abcdef01234566", "hex"));
    const b = inviteCodeFromEntropy(Buffer.from("0123456789abcdef01234567", "hex"));
    const c = inviteCodeFromEntropy(Buffer.from("0123456789abcdef01234565", "hex"));
    expect(a).toBe(b);
    expect(c).not.toBe(b);
  });

  it("rechaza una entropía que no mide 12 bytes", () => {
    expect(() => inviteCodeFromEntropy(Buffer.alloc(11))).toThrow(RangeError);
    expect(() => inviteCodeFromEntropy(Buffer.alloc(13))).toThrow(RangeError);
  });
});

describe("[TM-INV-04] forma y símbolo de control", () => {
  const valid = reference.vectors.map((v) => v.normalized);

  it("detecta toda sustitución de un símbolo (las 31 × 20 posibles de cada vector)", () => {
    let tried = 0;
    for (const code of valid) {
      for (let i = 0; i < code.length; i += 1) {
        for (const symbol of INVITE_ALPHABET) {
          if (symbol === code.charAt(i)) continue;
          const altered = code.slice(0, i) + symbol + code.slice(i + 1);
          expect(normalizeInviteCode(altered), `${code} → ${altered}`).toBeUndefined();
          tried += 1;
        }
      }
    }
    expect(tried).toBe(5 * 20 * 31);
  });

  it("detecta las transposiciones de dos símbolos vecinos de los vectores", () => {
    let tried = 0;
    for (const code of valid) {
      for (let i = 0; i + 1 < code.length; i += 1) {
        if (code.charAt(i) === code.charAt(i + 1)) continue;
        const swapped = code.slice(0, i) + code.charAt(i + 1) + code.charAt(i) + code.slice(i + 2);
        expect(normalizeInviteCode(swapped), `${code} → ${swapped}`).toBeUndefined();
        tried += 1;
      }
    }
    // Las mismas 56 que cuenta el plan (los vectores de ceros y de zetas casi no aportan).
    expect(tried).toBe(56);
  });

  it("no detecta TODAS las transposiciones: hay pares vecinos que dan el mismo control", () => {
    // Luhn mod 32: intercambiar dos símbolos cuyos valores son 0 y 31 no cambia la suma.
    const data = "0Z" + "0".repeat(17);
    const swapped = "Z0" + "0".repeat(17);
    expect(inviteCheckSymbol(data)).toBe(inviteCheckSymbol(swapped));
  });

  it.each([
    ["vacío", ""],
    ["corto", "04HMA-SW9NF-6YY09-38NK"],
    ["largo", "04HMA-SW9NF-6YY09-38NKM0"],
    ["con una U, que no está en el alfabeto", "U4HMA-SW9NF-6YY09-38NKM"],
    ["con un símbolo raro", "04HMA-SW9NF-6YY09-38NK!"],
    ["con una letra acentuada", "04HMÁ-SW9NF-6YY09-38NKM"],
    ["con un guion largo en vez del guion", "04HMA—SW9NF—6YY09—38NKM"],
    ["más de 64 caracteres tecleados", ` ${"04HMA-SW9NF-6YY09-38NKM"}${" ".repeat(64)}`],
  ])("mal formado (%s) → undefined", (_name, typed) => {
    expect(normalizeInviteCode(typed)).toBeUndefined();
  });

  it("espacios, tabuladores y saltos de línea alrededor o en medio no cuentan", () => {
    expect(normalizeInviteCode("\t04HMA SW9NF\n6YY09 38NKM\r\n")).toBe("04HMASW9NF6YY0938NKM");
  });
});
