/**
 * Regenera la instantánea conocida del test de respaldo y restauración.
 *
 *   npm run fixture             # se niega si ya existe
 *   npm run fixture -- --force  # la reemplaza
 *
 * La receta (esquema y filas) está en test/helpers/fixture.ts. Después de
 * regenerarla hay que copiar el SHA-256 que imprime a FIXTURE_SHA256, en ese
 * mismo archivo: así el cambio se ve en la revisión.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checksumPathOf } from "../src/db/backup.js";
import { FIXTURE_FILE, buildFixtureSnapshot } from "../test/helpers/fixture.js";

const force = process.argv.includes("--force");
if (force) {
  rmSync(FIXTURE_FILE, { force: true });
  rmSync(checksumPathOf(FIXTURE_FILE), { force: true });
}

const workDir = mkdtempSync(join(tmpdir(), "raiz-relayer-fixture-"));
try {
  const info = buildFixtureSnapshot(workDir, FIXTURE_FILE);
  console.log(`Instantánea: ${info.path} (${info.bytes} bytes)`);
  console.log(`SHA-256:     ${info.sha256}`);
  console.log("Copia ese SHA-256 a FIXTURE_SHA256 en test/helpers/fixture.ts.");
} finally {
  rmSync(workDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
}
