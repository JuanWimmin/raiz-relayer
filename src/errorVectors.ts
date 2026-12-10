/**
 * Los errores de los contratos de v2, con su nombre y su número: la copia de
 * `contracts/vectors/errors.json` del monorepo.
 *
 * Ese archivo lo genera el test `vectors` de contracts/vectors a partir de la
 * especificación que viaja en cada Wasm. En cadena un error llega como
 * `Error(Contract, #N)`, y N se lee según el contrato que lo devolvió: quién lo
 * devolvió lo dice la atribución de src/errors.ts (`parseContractError` y el
 * rol de cada dirección), y aquí se busca qué nombre tiene ese número en ese
 * contrato. El mensaje y el código del relayer de cada nombre están en
 * `V2_CONTRACT_ERRORS` (src/errors.ts). Con el esquema 1 no se usa: los
 * contratos de v1 tienen sus tablas en src/errors.ts.
 *
 * Solo vale la copia exacta: antes de leerla se comprueba su SHA-256, y con el
 * esquema 2 el relayer no arranca sin ella (src/config.ts). La ruta es relativa
 * a este módulo (`../config/vectors/errors.json`): vale igual desde src/ (tsx)
 * que desde dist/ (el build, que no copia nada), y en la imagen, que lleva
 * `config/` junto a `dist/` (Dockerfile).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/**
 * SHA-256 de config/vectors/errors.json: el `contracts/vectors/errors.json` del
 * monorepo en b7790b9 (C4). C5 y C6 no lo cambian.
 *
 * Cuando los contratos cambien sus errores:
 *  1. En el monorepo, `UPDATE_VECTORS=1 cargo test -p raiz-vectors` regenera
 *     contracts/vectors/errors.json.
 *  2. Se copia aquí byte a byte, sin pasar por un editor:
 *     `cp <monorepo>/contracts/vectors/errors.json config/vectors/errors.json`.
 *     `.gitattributes` impide que git le cambie el fin de línea.
 *  3. Se pone aquí su SHA-256 (`sha256sum config/vectors/errors.json`) y, en
 *     este comentario, el commit del monorepo del que sale.
 *  4. Se escribe en `V2_CONTRACT_ERRORS` (src/errors.ts) el mensaje de cada
 *     nombre nuevo y se quitan los que ya no estén. test/errorsV2.test.ts falla
 *     mientras la tabla y el archivo no tengan los mismos nombres.
 */
export const ERROR_VECTORS_SHA256 = "e9b87b963c3dfe131889e3ff169db5b01134eac90b0047bfb737ca539840e131";

/** Dónde está la copia: `config/vectors/errors.json`, en la raíz del relayer. */
export const ERROR_VECTORS_FILE = new URL("../config/vectors/errors.json", import.meta.url);

/** Los cinco contratos de v2, con los nombres del archivo (y de `ContractRole`). */
export const V2_CONTRACTS = ["pool", "governance", "treasury", "rewards", "yield_adapter"] as const;
export type V2Contract = (typeof V2_CONTRACTS)[number];

export function isV2Contract(role: string): role is V2Contract {
  return (V2_CONTRACTS as readonly string[]).includes(role);
}

export interface ErrorVectors {
  /** SHA-256 de los bytes leídos, en hexadecimal. */
  readonly sha256: string;
  /** El nombre del error número `code` de ese contrato; undefined si ese contrato no lo tiene. */
  nameOf(contract: V2Contract, code: number): string | undefined;
  /** El número del error `name` de ese contrato; undefined si ese contrato no lo tiene. */
  codeOf(contract: V2Contract, name: string): number | undefined;
  /** Los nombres de los errores de ese contrato, en el orden del archivo. */
  names(contract: V2Contract): string[];
}

/** La copia no está, no se puede leer o no es la que espera esta versión. Con el esquema 2, el relayer no arranca. */
export class ErrorVectorsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ErrorVectorsError";
  }
}

const entrySchema = z.strictObject({
  name: z.string().regex(/^[A-Z][A-Za-z0-9]*$/),
  code: z.number().int().min(1).max(0xffff_ffff),
});
const fileSchema = z.object({
  schema: z.literal("raiz-vectors/errors/1"),
  notes: z.array(z.string()).optional(),
  contracts: z.strictObject({
    pool: z.array(entrySchema),
    governance: z.array(entrySchema),
    treasury: z.array(entrySchema),
    rewards: z.array(entrySchema),
    yield_adapter: z.array(entrySchema),
  }),
});

const WHAT = "la tabla de errores de los contratos de v2 (config/vectors/errors.json)";

/**
 * Lee el contenido del archivo. Si su SHA-256 no es `expectedSha256` no lo
 * interpreta: ni un byte de más, ni otro fin de línea.
 */
export function parseErrorVectors(bytes: Uint8Array, expectedSha256: string = ERROR_VECTORS_SHA256): ErrorVectors {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== expectedSha256) {
    throw new ErrorVectorsError(
      `${WHAT} no es la que espera esta versión: su SHA-256 es ${sha256} y tiene que ser ${expectedSha256}. ` +
        "Es una copia byte a byte de contracts/vectors/errors.json del monorepo; para cambiarla, sigue los pasos de src/errorVectors.ts.",
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new ErrorVectorsError(`${WHAT} no es JSON válido.`);
  }
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) {
    const where = parsed.error.issues.map((issue) => issue.path.map(String).join(".") || "(raíz)").join(", ");
    throw new ErrorVectorsError(`${WHAT} no tiene la forma esperada (${where}).`);
  }

  const byCode = new Map<V2Contract, Map<number, string>>();
  const byName = new Map<V2Contract, Map<string, number>>();
  for (const contract of V2_CONTRACTS) {
    const codes = new Map<number, string>();
    const names = new Map<string, number>();
    for (const { name, code } of parsed.data.contracts[contract]) {
      if (codes.has(code) || names.has(name)) {
        throw new ErrorVectorsError(`${WHAT} repite el error ${name} (#${code}) en ${contract}.`);
      }
      codes.set(code, name);
      names.set(name, code);
    }
    byCode.set(contract, codes);
    byName.set(contract, names);
  }
  return {
    sha256,
    nameOf: (contract, code) => byCode.get(contract)?.get(code),
    codeOf: (contract, name) => byName.get(contract)?.get(name),
    names: (contract) => [...(byName.get(contract)?.keys() ?? [])],
  };
}

/** Lee y comprueba la copia (por defecto, la de `ERROR_VECTORS_FILE`). */
export function loadErrorVectors(file: URL | string = ERROR_VECTORS_FILE): ErrorVectors {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (e) {
    const path = file instanceof URL ? fileURLToPath(file) : file;
    throw new ErrorVectorsError(`No se pudo leer ${WHAT} en ${path}: ${(e as Error).message}`);
  }
  return parseErrorVectors(bytes);
}

let loaded: ErrorVectors | undefined;

/** La copia del relayer, leída y comprobada una vez por proceso. Lanza ErrorVectorsError si no está o no es la esperada. */
export function errorVectors(): ErrorVectors {
  loaded ??= loadErrorVectors();
  return loaded;
}
