/**
 * Matriz de puntos de caída [TM-DUR-03].
 *
 * El relayer se cae en cinco puntos de una misma operación, y en cada uno la
 * red se porta de cuatro maneras: veinte casos. En todos, después de la caída:
 *
 *   1. se tira todo lo que el proceso tenía en memoria (app, servicio, cola,
 *      diario) y se arranca otro sobre el MISMO archivo, con los pasos de
 *      src/index.ts;
 *   2. quien llamaba reintenta dos veces con la misma llave;
 *   3. la red vuelve a la normalidad y se reintenta hasta obtener un 200.
 *
 * Y se comprueba siempre lo mismo: cada tarea tuvo como mucho una aplicación en
 * la cadena, cada reintento devolvió lo que de verdad pasó en la cadena, nunca
 * salió un sobre nuevo mientras otro anterior podía aplicarse, y al final la
 * operación quedó aplicada exactamente una vez.
 *
 * La caída es una llamada de red que no vuelve nunca (helpers/chain.ts) seguida
 * de `kill()`: en disco queda lo confirmado hasta ese instante. La caída con un
 * SIGKILL de verdad a otro proceso está en test/journal/sigkill.test.ts.
 */
import { join } from "node:path";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { testConfig } from "../helpers/app.js";
import type { Behavior, FakeChain } from "../helpers/chain.js";
import { type ErrorBody, type Relayer, advance, bootRelayer, deposit, drive, fakeNetwork, flush, freshAmount } from "../helpers/relayer.js";
import { tmpDir } from "../helpers/tmp.js";

const KEY = "operacion-1";

interface Scene {
  chain: FakeChain;
  relayer: Relayer;
  /** La petición original: la que se queda sin respuesta. */
  send: () => Promise<LightMyRequestResponse>;
}

const lost = (request: Promise<unknown>): void => {
  request.catch(() => undefined);
};

/** Cómo llevar al primer proceso hasta cada punto de caída. Al volver, el proceso está a punto de morir. */
const CRASH_POINTS: Array<[name: string, reach: (scene: Scene) => Promise<void>]> = [
  [
    "después de aceptar la tarea",
    async ({ chain, relayer, send }) => {
      chain.freezeAt = "getAccount";
      lost(send());
      await flush();
      expect(relayer.jobs()).toMatchObject([{ state: "accepted" }]);
      expect(relayer.journal.attempts(1)).toEqual([]);
    },
  ],
  [
    "después de la escritura anticipada",
    async ({ chain, relayer, send }) => {
      chain.freezeAt = "send:before";
      lost(send());
      await flush();
      expect(relayer.journal.pendingAttempt()).toBeDefined();
      expect(chain.sendAttempts).toEqual([]);
    },
  ],
  [
    "después de que el sobre sale a la red",
    async ({ chain, relayer, send }) => {
      chain.freezeAt = "send:after";
      lost(send());
      await flush();
      expect(relayer.journal.pendingAttempt()).toBeDefined();
      expect(chain.sendAttempts).toHaveLength(1);
    },
  ],
  [
    "después de que la red cierra el ledger",
    async ({ chain, relayer, send }) => {
      // El relayer se queda sin la respuesta de su primera consulta; mientras, la red cierra un ledger.
      chain.freezeAt = "poll";
      const before = chain.ledger;
      lost(send());
      await advance(8_000);
      expect(chain.ledger).toBeGreaterThan(before);
      expect(relayer.journal.pendingAttempt()).toBeDefined();
    },
  ],
  [
    "después de asentar el resultado",
    async ({ relayer, send }) => {
      // La operación termina del todo en el primer proceso; lo único que se pierde es la respuesta.
      await drive(send());
      for (let i = 0; i < 60 && ["accepted", "in_flight"].includes(relayer.jobs()[0]?.state ?? ""); i += 1) await advance(1_000);
      expect(["succeeded", "failed"]).toContain(relayer.jobs()[0]?.state);
    },
  ],
];

const BEHAVIORS: Array<[name: string, behavior: Behavior]> = [
  ["aplica con éxito", "ok"],
  ["aplica con fallo", "fail"],
  ["nunca recibe el sobre", "never"],
  ["lo recibe y lo deja caducar", "expire"],
];

const CELLS = CRASH_POINTS.flatMap(([crash, reach]) => BEHAVIORS.map(([net, behavior]) => ({ crash, reach, net, behavior })));

/** Estado de cada sobre según la red; `undefined` si nunca salió hacia ella. */
const onChain = (chain: FakeChain, hash: string): string | undefined => chain.get(hash)?.state;

/**
 * Lo que tiene que ser verdad en cualquier momento, pase lo que pase: el diario
 * y la red cuentan la misma historia, y nadie rompió la regla de oro.
 */
function expectConsistent(chain: FakeChain, relayer: Relayer): void {
  // Nunca salió un sobre nuevo mientras otro anterior podía aplicarse.
  expect(chain.violations).toEqual([]);

  const jobs = relayer.jobs();
  const attempts = jobs.flatMap((job) => relayer.journal.attempts(job.id));
  const known = new Set(attempts.map((a) => a.txHash));
  // Escritura anticipada: todo lo que salió hacia la red estaba antes en el diario.
  for (const hash of chain.sendAttempts) expect(known.has(hash)).toBe(true);

  for (const job of jobs) {
    const mine = relayer.journal.attempts(job.id);
    // Como mucho una aplicación en la cadena por tarea.
    expect(mine.filter((a) => ["applied_ok", "applied_fail"].includes(onChain(chain, a.txHash) ?? "")).length).toBeLessThanOrEqual(1);
    for (const a of mine) {
      const state = onChain(chain, a.txHash);
      if (a.state === "success") {
        expect(chain.get(a.txHash)).toMatchObject({ state: "applied_ok", ledger: a.ledger });
        expect(job.state).toBe("succeeded");
        expect(JSON.parse(job.result ?? "null")).toMatchObject({ txHash: a.txHash, ledger: a.ledger });
      } else if (a.state === "failed") {
        expect(state).toBe("applied_fail");
      } else if (a.state === "expired" || a.state === "rejected") {
        // "No se aplicó" solo consta si de verdad no se aplicó.
        expect(["lost", "rejected", "dropped", undefined]).toContain(state);
      } else {
        // `pending`: todavía no se sabe. `unknown` no tiene cabida en esta matriz.
        expect(a.state).toBe("pending");
      }
    }
  }
  // Y al revés: lo que la red aplicó con éxito consta como éxito.
  for (const tx of chain.applied()) {
    const recorded = attempts.find((a) => a.txHash === tx.hash);
    if (recorded?.state !== "pending") expect(recorded?.state).toBe("success");
  }
}

/** Lo que dice una respuesta tiene que ser lo que pasó en la cadena. */
function expectTruthful(chain: FakeChain, res: LightMyRequestResponse): void {
  if (res.statusCode === 200) {
    const body = res.json<{ txHash: string; ledger: number }>();
    expect(chain.get(body.txHash)).toMatchObject({ state: "applied_ok", ledger: body.ledger });
    return;
  }
  const { error } = res.json<ErrorBody>();
  const hash = error.details?.["txHash"];
  if (error.code === "TX_FAILED") {
    expect(onChain(chain, String(hash))).toBe("applied_fail");
    expect(error.retryable).toBe(false);
    return;
  }
  // Lo demás es "todavía no se sabe" (TX_TIMEOUT) o "no se aplicó" (TX_EXPIRED): reintentable.
  expect(["TX_TIMEOUT", "TX_EXPIRED"]).toContain(error.code);
  expect(error.retryable).toBe(true);
  // "No se aplicó" solo se dice de un sobre que de verdad no se aplicó.
  if (error.code === "TX_EXPIRED") expect(["lost", "rejected", "dropped", undefined]).toContain(onChain(chain, String(hash)));
}

describe("matriz de puntos de caída", () => {
  it.each(CELLS)("[TM-DUR-03] caída $crash · la red $net", async ({ reach, behavior }) => {
    const config = testConfig();
    const chain = fakeNetwork({ behavior });
    const file = join(tmpDir(), "relayer.db");
    const amount = freshAmount();

    // ── Primer proceso: llega al punto y muere ──────────────────────────────
    const first = await bootRelayer(file, chain, { config });
    await reach({ chain, relayer: first, send: () => deposit(first, KEY, amount) });
    first.kill();
    chain.freezeAt = undefined;

    // ── Segundo proceso: mismo archivo, memoria nueva, recuperación ─────────
    const second = await bootRelayer(file, chain, { config });
    const retry = (): Promise<LightMyRequestResponse> => drive(deposit(second, KEY, amount));

    const one = await retry();
    expectTruthful(chain, one);
    expectConsistent(chain, second);
    const two = await retry();
    expectTruthful(chain, two);
    expectConsistent(chain, second);

    switch (behavior) {
      case "ok":
        // Se aplicó una vez, y los dos reintentos dicen lo mismo.
        expect(one.statusCode).toBe(200);
        expect(two.json()).toEqual(one.json());
        expect(chain.applied()).toHaveLength(1);
        // En toda la historia la red vio un solo sobre: o lo firmó el proceso muerto
        // y la recuperación usó ese, o no había ninguno y lo firmó el segundo.
        expect(chain.seen()).toHaveLength(1);
        break;
      case "fail":
        expect(one.statusCode).toBe(502);
        expect(two.statusCode).toBe(502);
        expect(chain.applied()).toEqual([]);
        break;
      default:
        // La red no llegó a aplicar nada: ningún reintento puede decir que sí.
        expect(one.statusCode).toBe(503);
        expect(two.statusCode).toBe(503);
        expect(chain.applied()).toEqual([]);
        expect(chain.applied("applied_fail")).toEqual([]);
    }

    // ── La red vuelve a la normalidad ───────────────────────────────────────
    chain.behavior = "ok";
    let last = await retry();
    for (let i = 0; i < 5 && last.statusCode !== 200; i += 1) {
      expectTruthful(chain, last);
      last = await retry();
    }
    expect(last.statusCode).toBe(200);
    expectTruthful(chain, last);
    expect((await retry()).json()).toEqual(last.json());

    // La operación quedó aplicada exactamente una vez, y el diario lo sabe.
    await advance(40_000);
    expectConsistent(chain, second);
    expect(chain.applied()).toHaveLength(1);
    expect(second.journal.pendingAttempt()).toBeUndefined();
    const jobs = second.jobs();
    expect(jobs.filter((job) => job.state === "succeeded")).toMatchObject([{ idempotencyKey: KEY }]);
    for (const job of jobs.filter((j) => j.state !== "succeeded")) {
      expect(["failed", "aborted"]).toContain(job.state);
      expect(job.idempotencyKey).toBeNull();
    }
  });

  it("[TM-DUR-03] si el primer proceso llegó a firmar y la red aplica, en toda la historia existe un solo sobre", async () => {
    // Las tres caídas con el sobre ya firmado: nunca enviado, enviado, y aplicado sin que el relayer lo supiera.
    for (const [, reach] of CRASH_POINTS.slice(1, 4)) {
      const config = testConfig();
      const chain = fakeNetwork({ behavior: "ok" });
      const file = join(tmpDir(), "relayer.db");
      const amount = freshAmount();
      const first = await bootRelayer(file, chain, { config });
      await reach({ chain, relayer: first, send: () => deposit(first, KEY, amount) });
      const signed = first.journal.pendingAttempt()?.txHash;
      first.kill();
      chain.freezeAt = undefined;

      const second = await bootRelayer(file, chain, { config });
      const res = await drive(deposit(second, KEY, amount));
      expect(res.statusCode).toBe(200);
      // El hash que devuelve el reintento es el del sobre que firmó el proceso muerto.
      expect(res.json<{ txHash: string }>().txHash).toBe(signed);
      expect(chain.seen().map((tx) => tx.hash)).toEqual([signed]);
      // La secuencia solo se pidió una vez, antes de la caída.
      expect(chain.accountReads).toBe(1);
      chain.stop();
    }
  });
});
