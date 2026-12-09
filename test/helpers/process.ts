import { type ChildProcess, fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";

const HOLDER = fileURLToPath(new URL("./holder.ts", import.meta.url));

export interface Holder {
  child: ChildProcess;
  /** Cierre ordenado: el proceso cierra la base y sale. */
  close(): Promise<void>;
  /** Muerte súbita: SIGKILL, sin cerrar nada. */
  kill(): Promise<void>;
}

/**
 * Lanza otro proceso de Node que abre la base y la mantiene abierta. Resuelve
 * cuando ese proceso ya la tiene abierta (y, si `rows` > 0, con sus filas
 * confirmadas; con `checkpoint`, ya pasadas al archivo principal).
 */
export function startHolder(dbPath: string, rows = 0, options: { checkpoint?: boolean } = {}): Promise<Holder> {
  const child = fork(HOLDER, [dbPath, String(rows), ...(options.checkpoint === true ? ["checkpoint"] : [])], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  const holder: Holder = {
    child,
    close: async () => {
      child.send("close");
      await exited;
    },
    kill: async () => {
      child.kill("SIGKILL");
      await exited;
    },
  };
  return new Promise<Holder>((resolve, reject) => {
    child.once("message", () => resolve(holder));
    child.once("error", reject);
    child.once("exit", (code, signal) => reject(new Error(`el proceso auxiliar salió antes de avisar (código ${code}, señal ${signal})`)));
  });
}
