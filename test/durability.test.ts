/**
 * Los cupos sobreviven a un reinicio del relayer.
 *
 * Hasta la 0.3.1 vivían en memoria: reiniciar (o un despliegue) los devolvía
 * todos. Ahora están en la base. Aquí se comprueba con un cierre ordenado y con
 * un SIGKILL real a otro proceso en mitad del tráfico.
 */
import { fork } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { openDatabase } from "../src/db/open.js";
import { memoryState, sqliteState } from "../src/state.js";
import { fakeService, freshAddr, fromIp, makeApp, post, testEnv } from "./helpers/app.js";
import { fakeClock, freshDatabase } from "./helpers/db.js";
import { closing, tmpDir } from "./helpers/tmp.js";

const WORKER = fileURLToPath(new URL("./helpers/quotaWorker.ts", import.meta.url));
const MINUTE = 60_000;
// 2026-12-01T12:00:00Z
const NOON = Date.UTC(2026, 11, 1, 12, 0, 0);
const CLIENT = fromIp("203.0.113.10");

type ErrorBody = { error: { code: string; details: { limit: string; retryAfterSeconds: number } } };
type Health = { faucet: { remainingToday: number } };

describe("los cupos y un reinicio", () => {
  it("[TM-DUR-02] tras un cierre ordenado, el relayer que arranca sigue contando donde lo dejó el anterior", async () => {
    const dir = tmpDir();
    const file = join(dir, "relayer.db");
    const clock = fakeClock(NOON);
    const env = { RATE_FAUCET_DAILY: "50", FAUCET_PER_IP_DAILY: "3" };
    const address = freshAddr();

    // Primer relayer: un faucet a `address` y otro a otra dirección, los dos desde la misma IP.
    const firstDb = freshDatabase(dir);
    const first = await makeApp({ env, state: sqliteState(firstDb), now: clock.now });
    expect((await post(first, "/v1/faucet", { address }, CLIENT)).statusCode).toBe(200);
    expect((await post(first, "/v1/faucet", { address: freshAddr() }, CLIENT)).statusCode).toBe(200);
    expect(((await first.inject({ method: "GET", url: "/v1/health" })).json() as Health).faucet.remainingToday).toBe(48);
    await first.close();
    firstDb.close();

    // Cuatro minutos después arranca otro, sobre el mismo archivo.
    clock.advance(4 * MINUTE);
    const secondDb = closing(openDatabase(file));
    const second = await makeApp({ env, state: sqliteState(secondDb), now: clock.now });

    // El cupo global del día no se devolvió.
    expect(((await second.inject({ method: "GET", url: "/v1/health" })).json() as Health).faucet.remainingToday).toBe(48);
    // La ventana de 10 minutos de la dirección sigue corriendo desde su primer uso, no desde el reinicio.
    const again = await post(second, "/v1/faucet", { address }, CLIENT);
    expect(again.statusCode).toBe(429);
    expect((again.json() as ErrorBody).error.details).toEqual({ limit: "faucet por address", retryAfterSeconds: 6 * 60 });
    // El cupo por IP tampoco: la sal del día está en la base, así que la IP sigue siendo la misma clave.
    expect((await post(second, "/v1/faucet", { address: freshAddr() }, CLIENT)).statusCode).toBe(200);
    const fourth = await post(second, "/v1/faucet", { address: freshAddr() }, CLIENT);
    expect(fourth.statusCode).toBe(429);
    expect((fourth.json() as ErrorBody).error.details.limit).toBe("faucet diario de esta red/IP");
    // Otra IP sí puede.
    expect((await post(second, "/v1/faucet", { address: freshAddr() }, fromIp("203.0.113.11"))).statusCode).toBe(200);

    // Pasados los 10 minutos desde el PRIMER uso, la dirección vuelve a poder pedir (desde otra IP: la primera agotó su día).
    clock.advance(6 * MINUTE);
    expect((await post(second, "/v1/faucet", { address }, fromIp("203.0.113.12"))).statusCode).toBe(200);
    expect(((await second.inject({ method: "GET", url: "/v1/health" })).json() as Health).faucet.remainingToday).toBe(45);
  });

  it("control: con el estado en memoria, como hasta la 0.3.1, un reinicio devuelve todos los cupos", async () => {
    const env = { FAUCET_PER_IP_DAILY: "1" };
    const address = freshAddr();
    const first = await makeApp({ env, state: memoryState(), now: () => NOON });
    expect((await post(first, "/v1/faucet", { address }, CLIENT)).statusCode).toBe(200);
    expect((await post(first, "/v1/faucet", { address }, CLIENT)).statusCode).toBe(429);
    await first.close();

    const second = await makeApp({ env, service: fakeService(), state: memoryState(), now: () => NOON });
    expect((await post(second, "/v1/faucet", { address }, CLIENT)).statusCode).toBe(200);
  });

  it(
    "[TM-DUR-02] tras un SIGKILL real en mitad del tráfico, cada consumo confirmado sigue ahí y los tres cupos de cada petición quedaron todos o ninguno",
    async () => {
      const dir = tmpDir();
      const file = join(dir, "relayer.db");
      const big = { RATE_FAUCET_DAILY: "1000000", FAUCET_PER_IP_DAILY: "1000000" };

      const worker = fork(WORKER, [file], {
        execArgv: ["--import", "tsx"],
        env: { ...process.env, ...testEnv(big), TEST_NOW: String(NOON) },
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      });
      const exited = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
      onTestFinished(async () => {
        if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
        await exited;
      });

      // Deja que atienda unas cuantas y lo mata sin avisar, mientras sigue atendiendo.
      let acknowledged = 0;
      await new Promise<void>((resolve, reject) => {
        worker.on("message", (served) => {
          acknowledged = served as number;
          if (acknowledged >= 40) resolve();
        });
        worker.once("error", reject);
        worker.once("exit", (code, signal) => reject(new Error(`el proceso auxiliar salió antes de tiempo (código ${code}, señal ${signal})`)));
      });
      worker.kill("SIGKILL");
      await exited;
      // No hubo cierre ordenado: ni `db.close()` ni checkpoint.
      expect(worker.exitCode === null || worker.exitCode !== 0).toBe(true);
      const confirmed = acknowledged;
      expect(confirmed).toBeGreaterThanOrEqual(40);

      const db = closing(openDatabase(file));
      expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      const globalDay = db.prepare<{ count: number }>("SELECT count FROM quota_windows WHERE bucket = 'faucet:day'").all();
      const perIp = db.prepare<{ key: string; count: number }>("SELECT key, count FROM quota_windows WHERE bucket = 'faucet:ip-day'").all();
      const perAddress = db.prepare<{ n: number; total: number }>("SELECT count(*) AS n, sum(count) AS total FROM quota_windows WHERE bucket = 'faucet:addr'").get()!;
      expect(globalDay).toHaveLength(1);
      expect(perIp).toHaveLength(1);
      const used = globalDay[0]!.count;

      // Durabilidad: todo lo que el proceso muerto llegó a confirmar está en disco.
      expect(used).toBeGreaterThanOrEqual(confirmed);
      // Atomicidad: los tres cupos de cada petición cuentan lo mismo. Ninguna quedó a medias.
      expect(perIp[0]!.count).toBe(used);
      expect(perAddress).toEqual({ n: used, total: used });
      expect(perIp[0]!.key).toMatch(/^[A-Za-z0-9_-]{22}$/);

      // El relayer que arranca después cuenta desde ahí: con un cupo por IP de `used + 1`, cabe una más y ninguna otra.
      const app = await makeApp({ env: { ...big, FAUCET_PER_IP_DAILY: String(used + 1) }, state: sqliteState(db), now: () => NOON });
      expect((await post(app, "/v1/faucet", { address: freshAddr() }, CLIENT)).statusCode).toBe(200);
      const over = await post(app, "/v1/faucet", { address: freshAddr() }, CLIENT);
      expect(over.statusCode).toBe(429);
      expect((over.json() as ErrorBody).error.details.limit).toBe("faucet diario de esta red/IP");
      expect(((await app.inject({ method: "GET", url: "/v1/health" })).json() as Health).faucet.remainingToday).toBe(1_000_000 - used - 1);
    },
    30_000,
  );
});
