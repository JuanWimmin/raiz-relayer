/**
 * Escribe los vectores del verificador de atestaciones:
 *
 *   npm run attest:vectors
 *
 * La receta está en test/helpers/attestVectors.ts. Las llaves son nuevas cada
 * vez, así que cambian todos los paquetes aunque no cambie ningún caso.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildAttestVectors } from "../test/helpers/attestVectors.js";

const file = fileURLToPath(new URL("../docs/vectors/raiz-attest-v1.json", import.meta.url));
const vectors = buildAttestVectors();
writeFileSync(file, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`${file}: ${vectors.cases.length} casos`);
