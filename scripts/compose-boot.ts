/**
 * compose-boot.ts — el test de arranque del despliegue de referencia. Sin secretos.
 *
 *   BOOT_DIR=<carpeta fuera del repo> RELAYER_IMAGE=<imagen> npm run boot -- prepare
 *   docker compose up -d
 *   BOOT_DIR=… RELAYER_IMAGE=… npm run boot -- check
 *   docker compose restart relayer
 *   BOOT_DIR=… RELAYER_IMAGE=… npm run boot -- recheck
 *   BOOT_DIR=… RELAYER_IMAGE=… npm run boot -- restore   (respalda y restaura; para y arranca el relayer)
 *
 * Es lo que corre el workflow `compose-boot` en cada push, con
 * COMPOSE_FILE=compose.yaml:.github/compose.boot.yaml. Qué comprueba cada paso
 * está en scripts/deploy/boot.ts. La evidencia queda en
 * $BOOT_DIR/compose-boot.json; `summary` la imprime en Markdown.
 *
 * `prepare` escribe un `.env` en esta carpeta (o donde diga BOOT_ENV_FILE) y se
 * niega si ya existe: no pisa el de nadie.
 *
 * Con BOOT_DOCKER=0 se salta lo que necesita Docker, para probar el script
 * contra un relayer que corre aquí mismo (BOOT_RELAYER_LOG=<archivo> le dice
 * dónde está su log).
 */
import { PHASES, bootSettings, runPhase, summaryMarkdown } from "./deploy/boot.js";

const phase = PHASES.find((name) => name === process.argv[2]);
if (process.argv[2] === "summary" && process.argv.length === 3) {
  /* La evidencia en Markdown, por la salida estándar: para el resumen del run. */
  process.stdout.write(summaryMarkdown(bootSettings(process.env)));
} else if (phase === undefined || process.argv.length > 3) {
  console.error(`Uso: npm run boot -- <${PHASES.join("|")}|summary>`);
  process.exitCode = 2;
} else {
  try {
    process.exitCode = await runPhase(phase, bootSettings(process.env));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 2;
  }
}
