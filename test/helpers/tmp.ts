import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

/** Carpeta temporal propia del test; se borra cuando termina. */
export function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "raiz-relayer-test-"));
  // Reintentos: en Windows un archivo recién cerrado puede tardar un instante en soltarse.
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  return dir;
}

/**
 * Registra el cierre de una conexión al terminar el test, pase o falle. Los
 * cierres corren antes de borrar la carpeta (los ganchos van en orden inverso).
 */
export function closing<T extends { close(): void }>(resource: T): T {
  onTestFinished(() => resource.close());
  return resource;
}
