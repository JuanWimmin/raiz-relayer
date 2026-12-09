/**
 * Dónde vive la base de datos. Lo comparten el servidor (`config.ts`) y el CLI,
 * que no carga el resto de la configuración: `migrate`, `backup` y `restore` no
 * necesitan la clave del firmante.
 */

/** Relativa al directorio de trabajo. En la imagen de contenedor, `DATABASE_PATH=/data/relayer.db`. */
export const DEFAULT_DATABASE_PATH = "./data/relayer.db";

/** Sin valor, o vacío, vale la ruta por defecto. */
export function resolveDatabasePath(value: string | undefined): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : DEFAULT_DATABASE_PATH;
}
