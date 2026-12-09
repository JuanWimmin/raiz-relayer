#!/usr/bin/env node
/**
 * Binario `raiz-relayer`: herramientas de operación (migrar, respaldar,
 * restaurar, diario, auditoría e invitaciones). La lógica está en `cli/run.ts`;
 * aquí solo se conecta con el proceso.
 */
import { runCliAsync } from "./cli/run.js";

process.exitCode = await runCliAsync(process.argv.slice(2), {
  env: process.env,
  out: (line) => console.log(line),
  err: (line) => console.error(line),
});
