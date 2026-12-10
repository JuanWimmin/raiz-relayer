/**
 * La copia de `contracts/vectors/errors.json` (R2): que es la del monorepo byte
 * a byte, que el lector no acepta otra, que viaja en el build y en la imagen, y
 * que con el esquema 2 el relayer no arranca sin ella.
 *
 * Qué significa cada error, y cómo se traduce, está en test/errorsV2.test.ts.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import {
  ERROR_VECTORS_FILE,
  ERROR_VECTORS_SHA256,
  ErrorVectorsError,
  V2_CONTRACTS,
  errorVectors,
  loadErrorVectors,
  parseErrorVectors,
} from "../src/errorVectors.js";
import { testEnv } from "./helpers/app.js";
import { deploymentV2, writeDeployments } from "./helpers/deployments.js";
import { tmpDir } from "./helpers/tmp.js";

// El lector de verdad, envuelto: un test lo hace fallar una vez para ver qué hace el arranque.
vi.mock("../src/errorVectors.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/errorVectors.js")>();
  return { ...actual, errorVectors: vi.fn(actual.errorVectors) };
});

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Un archivo de vectores con la forma del de verdad y los errores que se le den. */
function vectorsFile(contracts: Partial<Record<(typeof V2_CONTRACTS)[number], Array<{ name: string; code: number }>>>): Buffer {
  const all = Object.fromEntries(V2_CONTRACTS.map((contract) => [contract, contracts[contract] ?? []]));
  return Buffer.from(JSON.stringify({ schema: "raiz-vectors/errors/1", notes: ["de prueba"], contracts: all }, null, 2));
}

describe("la copia de contracts/vectors/errors.json", () => {
  it("es la del monorepo, byte a byte: su SHA-256 es el de la constante", () => {
    const bytes = readFileSync(ERROR_VECTORS_FILE);
    expect(sha256(bytes)).toBe(ERROR_VECTORS_SHA256);
    expect(errorVectors().sha256).toBe(ERROR_VECTORS_SHA256);
    // Y el lector la entiende: cinco contratos, con sus errores.
    const vectors = errorVectors();
    expect(V2_CONTRACTS.map((contract) => [contract, vectors.names(contract).length])).toEqual([
      ["pool", 14],
      ["governance", 12],
      ["treasury", 2],
      ["rewards", 9],
      ["yield_adapter", 3],
    ]);
  });

  it("el lector no acepta otra cosa: un byte de más, otro fin de línea, un archivo que no está", () => {
    const bytes = readFileSync(ERROR_VECTORS_FILE);
    expect(() => parseErrorVectors(Buffer.concat([bytes, Buffer.from("\n")]))).toThrow(ErrorVectorsError);
    expect(() => parseErrorVectors(Buffer.from(bytes.toString("utf8").replace(/\n/g, "\r\n")))).toThrow(/SHA-256/);
    expect(() => loadErrorVectors(join(tmpDir(), "errors.json"))).toThrow(/No se pudo leer/);
    // Aunque el SHA-256 cuadre, lo que no tiene la forma del archivo tampoco.
    const odd = Buffer.from(JSON.stringify({ schema: "raiz-vectors/errors/2", contracts: {} }));
    expect(() => parseErrorVectors(odd, sha256(odd))).toThrow(/no tiene la forma esperada/);
    const repeated = vectorsFile({ pool: [{ name: "Unauthorized", code: 101 }, { name: "Otra", code: 101 }] });
    expect(() => parseErrorVectors(repeated, sha256(repeated))).toThrow(/repite/);
    const notJson = Buffer.from("{");
    expect(() => parseErrorVectors(notJson, sha256(notJson))).toThrow(/JSON/);
  });

  it("un número se lee según el contrato: el mismo número en dos contratos son dos errores distintos", () => {
    const bytes = vectorsFile({
      pool: [{ name: "TerritoryExists", code: 7 }],
      governance: [{ name: "AlreadyResident", code: 7 }],
    });
    const vectors = parseErrorVectors(bytes, sha256(bytes));
    expect(vectors.nameOf("pool", 7)).toBe("TerritoryExists");
    expect(vectors.nameOf("governance", 7)).toBe("AlreadyResident");
    expect(vectors.nameOf("treasury", 7)).toBeUndefined();
    expect(vectors.codeOf("governance", "AlreadyResident")).toBe(7);
    expect(vectors.codeOf("pool", "AlreadyResident")).toBeUndefined();
  });

  it("viaja en el build y en la imagen: el código la busca en config/, junto a src/ y a dist/, y la imagen copia las dos", () => {
    const expected = join(ROOT, "config", "vectors", "errors.json");
    expect(fileURLToPath(ERROR_VECTORS_FILE)).toBe(expected);
    // El build deja el módulo en dist/errorVectors.js (tsc no copia el JSON): la misma ruta relativa llega al mismo archivo.
    expect(fileURLToPath(new URL("../config/vectors/errors.json", pathToFileURL(join(ROOT, "dist", "errorVectors.js"))))).toBe(expected);
    const dockerfile = read("Dockerfile");
    expect(dockerfile).toMatch(/^COPY --from=build \/app\/dist \.\/dist$/m);
    expect(dockerfile).toMatch(/^COPY config \.\/config$/m);
    const ignored = read(".dockerignore").split(/\r?\n/);
    for (const entry of ["config", "config/", "config/vectors", "*.json"]) expect(ignored).not.toContain(entry);
    // Y git la guarda y la saca sin tocarle el fin de línea.
    expect(read(".gitattributes")).toMatch(/^config\/vectors\/errors\.json -text$/m);
  });
});

describe("al arrancar", () => {
  it("con el esquema 2 la lee y, si falta o no es la esperada, el relayer no arranca; con el 1 no la necesita", () => {
    const v2 = testEnv({ DEPLOYMENTS_FILE: writeDeployments(deploymentV2().json) });
    const reader = vi.mocked(errorVectors);

    reader.mockClear();
    expect(() => loadConfig(v2)).not.toThrow();
    expect(reader).toHaveBeenCalledTimes(1);

    reader.mockImplementationOnce(() => {
      throw new ErrorVectorsError("No se pudo leer la tabla de errores de los contratos de v2 (prueba).");
    });
    expect(() => loadConfig(v2)).toThrow(ConfigError);
    reader.mockImplementationOnce(() => {
      throw new ErrorVectorsError("No se pudo leer la tabla de errores de los contratos de v2 (prueba).");
    });
    expect(() => loadConfig(v2)).toThrow("Configuración inválida:\n  - No se pudo leer la tabla de errores de los contratos de v2 (prueba).");

    reader.mockClear();
    expect(() => loadConfig(testEnv())).not.toThrow();
    expect(reader).not.toHaveBeenCalled();
  });
});
