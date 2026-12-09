#!/usr/bin/env node
/**
 * Binario `raiz-relayer`: herramientas de operación (migrar, respaldar, restaurar).
 * La lógica está en `cli/run.ts`; aquí solo se conecta con el proceso.
 */
import { runCli } from "./cli/run.js";

process.exitCode = runCli(process.argv.slice(2), {
  env: process.env,
  out: (line) => console.log(line),
  err: (line) => console.error(line),
});
