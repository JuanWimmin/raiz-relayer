/**
 * El archivo de despliegue de `pocket`, el contrato del pago diferido: el
 * `deployments.pocket.json` que publica el monorepo.
 *
 * No va dentro del archivo de los cinco contratos porque `pocket` se despliega
 * aparte, contra un Pool que ya está en uso. Por eso aquí se exige que los dos
 * hablen de lo mismo: con un `pocket` de otro Pool, de otro activo o de otra red
 * el relayer firmaría recibos de bolsillos que sus comercios no pueden cobrar.
 */
import { readFileSync } from "node:fs";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";

/** El despliegue contra el que se comprueba: el de `DEPLOYMENTS_FILE`. */
export interface PocketHost {
  readonly network: string;
  readonly networkPassphrase: string;
  readonly pool: string;
  readonly asset: { readonly contract: string; readonly code: string; readonly issuer: string };
}

const schemaFor = ({ network, networkPassphrase, pool, asset }: PocketHost) =>
  z.strictObject({
    schema: z.literal("raiz-pocket-deployment/1"),
    network: z.literal(network),
    networkPassphrase: z.literal(networkPassphrase),
    release: z.string().min(1),
    id: z.string().refine((s) => StrKey.isValidContract(s), "no es un contrato C… válido"),
    wasmHash: z.string().regex(/^[0-9a-f]{64}$/, "debe ser el hash del Wasm: 64 caracteres hexadecimales en minúsculas"),
    pool: z.literal(pool),
    asset: z.strictObject({ contract: z.literal(asset.contract), code: z.literal(asset.code), issuer: z.literal(asset.issuer) }),
  });

/** El contrato `pocket` de ese archivo. Lanza si el archivo no se entiende o no es de este despliegue. */
export function readPocketContract(path: string, host: PocketHost): string {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`POCKET_DEPLOYMENT_FILE: no se pudo leer ${path}: ${(e as Error).message}`);
  }
  const parsed = schemaFor(host).safeParse(json);
  if (parsed.success) return parsed.data.id;
  const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(raíz)"}: ${issue.message}`);
  throw new Error(`POCKET_DEPLOYMENT_FILE: ${path} no es el despliegue de \`pocket\` contra el Pool de DEPLOYMENTS_FILE. ${issues.join("; ")}`);
}
