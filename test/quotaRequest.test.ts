/**
 * Los cupos de una petición (por address, por IP y global) se consumen todos o
 * ninguno (`relay`, en src/app.ts). Los mismos casos corren con el estado en
 * memoria y en SQLite.
 */
import { describe, expect, it, vi } from "vitest";
import { type RelayerState, memoryState, sqliteState } from "../src/state.js";
import type { ServiceHooks } from "../src/types.js";
import { FAUCET_TX, fakeService, freshAddr, fromIp, makeApp, post } from "./helpers/app.js";
import { freshDatabase } from "./helpers/db.js";

// 2026-12-01T12:00:00Z
const NOON = Date.UTC(2026, 11, 1, 12, 0, 0);

type ErrorBody = { error: { code: string; details?: { limit?: string } } };
type Health = { faucet: { remainingToday: number } };

const STATES: [string, () => RelayerState][] = [
  ["memoria", () => memoryState()],
  ["SQLite", () => sqliteState(freshDatabase())],
];

describe.each(STATES)("los cupos de una petición, con el estado en %s", (_name, makeState) => {
  it("dos peticiones a la vez para la misma dirección: pasa una, y la otra no consume ningún cupo", async () => {
    const state = makeState();
    // El preflight del servicio tarda: las dos pasan el primer chequeo antes de que ninguna consuma.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const faucet = vi.fn(async (_input: unknown, hooks?: ServiceHooks) => {
      await gate;
      hooks?.afterPreflight?.();
      return FAUCET_TX;
    });
    const app = await makeApp({ state, service: fakeService({ faucet }), now: () => NOON });
    const address = freshAddr();

    const first = post(app, "/v1/faucet", { address }, fromIp("203.0.113.10"));
    const second = post(app, "/v1/faucet", { address }, fromIp("203.0.113.11"));
    await vi.waitFor(() => expect(faucet).toHaveBeenCalledTimes(2));
    release();
    const responses = await Promise.all([first, second]);

    expect(responses.map((res) => res.statusCode).sort()).toEqual([200, 429]);
    const rejected = responses.find((res) => res.statusCode === 429)!;
    expect((rejected.json() as ErrorBody).error.details?.limit).toBe("faucet por address");
    // Quedó consumido lo de UNA petición: su dirección, su IP y el global. La otra no dejó nada,
    // tampoco el cupo de su IP ni una unidad del global.
    expect(state.quotas.size()).toBe(3);
    expect(((await app.inject({ method: "GET", url: "/v1/health" })).json() as Health).faucet.remainingToday).toBe(49);
    // La que perdió conserva su cupo por IP: puede pedir para otra dirección.
    expect((await post(app, "/v1/faucet", { address: freshAddr() }, fromIp("203.0.113.11"))).statusCode).toBe(200);
  });

  it("si guardar un cupo falla a medias, la petición no sigue y no queda consumido ninguno", async () => {
    const state = makeState();
    const put = state.quotas.put.bind(state.quotas);
    let puts = 0;
    let failing = true;
    state.quotas.put = (bucket, key, window) => {
      puts += 1;
      // El primero (por address) se guarda; el segundo (global) falla.
      if (failing && puts === 2) throw new Error("disco lleno");
      put(bucket, key, window);
    };
    const service = fakeService();
    const app = await makeApp({ state, service, now: () => NOON });
    const address = freshAddr();

    const failed = await post(app, "/v1/faucet", { address }, fromIp("203.0.113.10"));
    expect(failed.statusCode).toBe(500);
    expect((failed.json() as ErrorBody).error.code).toBe("INTERNAL");
    expect(puts).toBe(2);
    // Ni siquiera el que sí llegó a escribirse.
    expect(state.quotas.size()).toBe(0);
    expect(state.db?.inTransaction ?? false).toBe(false);

    // Arreglado el almacén, la misma dirección puede pedir: el intento fallido no le costó su turno.
    failing = false;
    expect((await post(app, "/v1/faucet", { address }, fromIp("203.0.113.10"))).statusCode).toBe(200);
    expect(state.quotas.size()).toBe(3);
  });

  it("un cupo agotado se detecta antes de tocar la red y no gasta los demás", async () => {
    const state = makeState();
    const service = fakeService();
    const app = await makeApp({ state, service, env: { FAUCET_PER_IP_DAILY: "1" }, now: () => NOON });

    expect((await post(app, "/v1/faucet", { address: freshAddr() }, fromIp("203.0.113.10"))).statusCode).toBe(200);
    const second = await post(app, "/v1/faucet", { address: freshAddr() }, fromIp("203.0.113.10"));
    expect(second.statusCode).toBe(429);
    expect((second.json() as ErrorBody).error.details?.limit).toBe("faucet diario de esta red/IP");
    expect(service.faucet).toHaveBeenCalledTimes(1);
    // La segunda no abrió ventana para su dirección ni gastó el global.
    expect(state.quotas.size()).toBe(3);
    expect(((await app.inject({ method: "GET", url: "/v1/health" })).json() as Health).faucet.remainingToday).toBe(49);
  });
});
