/**
 * El diario de tareas y un SIGKILL de verdad [TM-DUR-02].
 *
 * La matriz de test/journal/crashMatrix.test.ts simula la caída dentro del
 * mismo proceso. Aquí el relayer es OTRO proceso (helpers/journalWorker.ts: la
 * app y el servicio reales sobre una base en disco) y muere de un SIGKILL: sin
 * cierre ordenado, sin `db.close()`, sin checkpoint. Lo único que queda de él
 * es el archivo.
 *
 * La red es este proceso: las llamadas del relayer al RPC y a Horizon llegan
 * por IPC y las contesta una `FakeChain`. Así el test elige el instante exacto
 * de la muerte (la llamada de red que ya no recibe respuesta) y, cuando arranca
 * otro relayer sobre la misma base, la red sigue ahí para decirle qué pasó.
 *
 * El reloj es el de verdad: la red cierra un ledger por segundo y el relayer
 * espera sus 3 s entre consulta y consulta. Por eso estos tests tardan.
 *
 * Los dos últimos son canjes de una invitación: además de la tarea, lo que tiene
 * que sobrevivir es el código reservado para ella.
 */
import { type ChildProcess, fork } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it, onTestFinished } from "vitest";
import { AuditLog } from "../../src/audit/log.js";
import { migrate } from "../../src/db/migrate.js";
import { openDatabase } from "../../src/db/open.js";
import { generateInviteCode, hashInviteCode } from "../../src/invites/code.js";
import { sqliteState } from "../../src/state.js";
import { BARRIO, freshAddr, testConfig, testEnv } from "../helpers/app.js";
import { FakeChain, hashOf } from "../helpers/chain.js";
import { type Fate, type NetCall, type NetMethod, type NetworkServer, serveNetwork } from "../helpers/ipcNetwork.js";
import type { HttpCommand, HttpReply, WorkerReady } from "../helpers/journalWorker.js";
import { KEY_ID, OPERATOR_ENV, operatorKey } from "../helpers/operator.js";
import { closing, tmpDir } from "../helpers/tmp.js";

const WORKER = fileURLToPath(new URL("../helpers/journalWorker.ts", import.meta.url));
const PASSPHRASE = testConfig().networkPassphrase;
const KEY = "operacion-1";
/** Monto del depósito de ejemplo, en stroops. */
const AMOUNT = "1000001";
const TIMEOUT_MS = 60_000;

interface Reply {
  statusCode: number;
  body: unknown;
}

interface RelayerProcess {
  /** Lo que este proceso encontró en el diario al arrancar. */
  recovery: WorkerReady["recovery"];
  /** Sus llamadas a la red. */
  net: NetworkServer;
  /** Un POST cualquiera. Si el proceso muere antes de contestar, la promesa no termina nunca. */
  post(url: string, payload: unknown, headers?: Record<string, string>): Promise<Reply>;
  /** POST /v1/vault/deposit con llave de idempotencia. */
  deposit(key: string, amountStroops: string): Promise<Reply>;
  sigkill(): Promise<void>;
}

const isRecord = (m: unknown): m is Record<string, unknown> => typeof m === "object" && m !== null;

/** Arranca un relayer en otro proceso sobre `file` y espera a que atienda. `env` se suma a su configuración. */
async function start(
  file: string,
  chain: FakeChain,
  fate?: (call: NetCall) => Fate,
  env: Record<string, string> = {},
): Promise<RelayerProcess> {
  const child: ChildProcess = fork(WORKER, [file], {
    execArgv: ["--import", "tsx"],
    env: { ...process.env, ...testEnv(env) },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const alive = (): boolean => child.exitCode === null && child.signalCode === null;
  // La red se conecta antes que nada: un relayer que hereda un sobre pregunta por él nada más arrancar.
  const net = serveNetwork(chain, child, PASSPHRASE, fate);
  const sigkill = async (): Promise<void> => {
    if (alive()) child.kill("SIGKILL");
    await exited;
    net.stop();
  };
  onTestFinished(sigkill);

  const replies = new Map<number, (reply: Reply) => void>();
  let nextId = 1;
  const ready = await new Promise<WorkerReady>((resolve, reject) => {
    child.on("message", (message: unknown) => {
      if (!isRecord(message)) return;
      if (message["type"] === "ready") resolve(message as unknown as WorkerReady);
      if (message["type"] === "http-reply") {
        const reply = message as unknown as HttpReply;
        replies.get(reply.id)?.({ statusCode: reply.statusCode, body: reply.body });
        replies.delete(reply.id);
      }
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => reject(new Error(`el relayer salió antes de estar listo (código ${code}, señal ${signal})`)));
  });

  const post = (url: string, payload: unknown, headers: Record<string, string> = {}): Promise<Reply> =>
    new Promise<Reply>((resolve) => {
      const command: HttpCommand = { type: "http", id: nextId, url, headers: { "fly-client-ip": "203.0.113.10", ...headers }, payload };
      nextId += 1;
      replies.set(command.id, resolve);
      child.send(command);
    });

  return {
    recovery: ready.recovery,
    net,
    post,
    deposit: (key, amountStroops) => post("/v1/vault/deposit", { barrioId: BARRIO, amountStroops }, { "idempotency-key": key }),
    sigkill: async () => {
      await sigkill();
      // Murió de la señal, no por su cuenta: no hubo cierre ordenado.
      expect(child.exitCode === null || child.exitCode !== 0).toBe(true);
    },
  };
}

/** Una red con reloj de verdad: un ledger por segundo. */
function realTimeChain(): FakeChain {
  const chain = new FakeChain({ ledgerEveryMs: 1_000 });
  onTestFinished(() => chain.stop());
  return chain;
}

async function waitFor(what: string, condition: () => boolean, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > until) throw new Error(`no llegó a pasar en ${timeoutMs} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const methods = (process: RelayerProcess): NetMethod[] => process.net.calls.map((call) => call.method);
const envelopesSent = (process: RelayerProcess): string[] =>
  process.net.calls.filter((call) => call.method === "sendTransaction").map((call) => String(call.params["envelope"]));
const envelopeHash = (envelope: string): string => hashOf(TransactionBuilder.fromXDR(envelope, PASSPHRASE) as Transaction);

/** Lo que quedó en el archivo cuando ya no hay ningún proceso. */
function onDisk(file: string) {
  const db = closing(openDatabase(file, { readOnly: true }));
  const parsed = (json: string | null): unknown => (json === null ? null : JSON.parse(json));
  return {
    integrity: db.prepare("PRAGMA integrity_check").all(),
    jobs: db
      .prepare<{ state: string; key: string | null; result: string | null; error: string | null }>(
        "SELECT state, idempotency_key AS key, result, error FROM jobs ORDER BY id",
      )
      .all()
      .map((job) => ({ ...job, result: parsed(job.result), error: parsed(job.error) })),
    attempts: db
      .prepare<{ job: number; hash: string; state: string; ledger: number | null }>(
        "SELECT job_id AS job, tx_hash AS hash, state, ledger FROM job_attempts ORDER BY job_id, n",
      )
      .all(),
    /** Cuántas veces se consumió cada cupo de la operación. */
    quotaUse: db.prepare<{ used: number }>("SELECT sum(count) AS used FROM quota_windows WHERE bucket LIKE 'vault%' GROUP BY bucket").all(),
  };
}

/** Antes de que arranque ningún relayer: el operador ya emitió un código sobre esa base. Devuelve el código. */
function issueOneCode(file: string): string {
  const db = openDatabase(file);
  try {
    migrate(db);
    const state = sqliteState(db);
    state.operatorKeys.sync([operatorKey()]);
    const code = generateInviteCode();
    state.invites.issue({ issuerKeyId: KEY_ID, territoryId: BARRIO, expiresAt: Date.now() + 86_400_000, codeHashes: [hashInviteCode(code)] });
    return code;
  } finally {
    db.close();
  }
}

/** Las invitaciones y la auditoría tal como quedaron en el archivo cuando ya no hay ningún proceso. */
function invitesOnDisk(file: string) {
  const db = closing(openDatabase(file));
  return {
    invites: db
      .prepare<{ status: string; address: string | null; hash: string | null; ledger: number | null }>(
        "SELECT status, resident_address AS address, tx_hash AS hash, ledger FROM invites ORDER BY id",
      )
      .all(),
    auditKinds: db.prepare<{ kind: string }>("SELECT kind FROM audit_events ORDER BY id").all().map((row) => row.kind),
    audit: new AuditLog(db).verify(),
    mintQuota: db.prepare<{ used: number }>("SELECT count AS used FROM quota_windows WHERE bucket = 'mint:day'").all(),
  };
}

describe("el diario de tareas y un SIGKILL real", () => {
  it(
    "[TM-DUR-02][TM-DUR-03] muerto con el sobre firmado y sin salir: el siguiente relayer envía ESE sobre y el reintento devuelve lo que pasó en la cadena; muerto otra vez, la respuesta sigue saliendo del diario",
    async () => {
      const file = join(tmpDir(), "relayer.db");
      const chain = realTimeChain();

      // Primer proceso: muere en el instante en que el sobre iba a salir. La red no llega a verlo.
      let lost: NetCall | undefined;
      const first = await start(file, chain, (call) => {
        if (call.method !== "sendTransaction") return "deliver";
        lost = call;
        return "lose";
      });
      expect(first.recovery).toEqual({ aborted: 0, completed: 0, pendingTxHash: null });
      void first.deposit(KEY, AMOUNT);
      await waitFor("el primer relayer intenta enviar el sobre", () => lost !== undefined);
      await first.sigkill();
      const envelope = String(lost?.params["envelope"]);
      const hash = envelopeHash(envelope);
      expect(chain.seen()).toEqual([]);

      // Segundo proceso, misma base. Lo primero que ve es la escritura anticipada del muerto…
      const second = await start(file, chain);
      expect(second.recovery).toEqual({ aborted: 0, completed: 0, pendingTxHash: hash });
      const retried = await second.deposit(KEY, AMOUNT);
      expect(retried.statusCode).toBe(200);
      expect(retried.body).toEqual({ ok: true, txHash: hash, ledger: chain.get(hash)?.ledger });
      // …y lo que mandó a la red es ese mismo sobre, byte a byte. No pidió la secuencia ni firmó nada.
      expect(new Set(envelopesSent(second))).toEqual(new Set([envelope]));
      expect(methods(second)).not.toContain("getAccount");
      expect(chain.seen().map((tx) => tx.hash)).toEqual([hash]);
      expect(chain.applied()).toHaveLength(1);

      // Tercer proceso, después de otro SIGKILL: la tarea ya estaba asentada y la red no hace falta.
      await second.sigkill();
      const third = await start(file, chain);
      expect(third.recovery).toEqual({ aborted: 0, completed: 0, pendingTxHash: null });
      expect(await third.deposit(KEY, AMOUNT)).toEqual(retried);
      expect(methods(third)).toEqual([]);
      await third.sigkill();

      expect(chain.violations).toEqual([]);
      expect(chain.applied()).toHaveLength(1);
      const disk = onDisk(file);
      expect(disk.integrity).toEqual([{ integrity_check: "ok" }]);
      expect(disk.jobs).toEqual([{ state: "succeeded", key: KEY, result: { txHash: hash, ledger: chain.get(hash)?.ledger }, error: null }]);
      expect(disk.attempts).toEqual([{ job: 1, hash, state: "success", ledger: chain.get(hash)?.ledger }]);
      // Tres procesos y tres peticiones con la misma llave: los cupos se consumieron una vez.
      expect(disk.quotaUse.length).toBeGreaterThan(0);
      for (const quota of disk.quotaUse) expect(quota.used).toBe(1);
    },
    TIMEOUT_MS,
  );

  it(
    "[TM-DUR-02][TM-DUR-03] muerto con el sobre ya aplicado en la red y sin haberse enterado: el reintento devuelve ese resultado y no sale ningún sobre más",
    async () => {
      const file = join(tmpDir(), "relayer.db");
      const chain = realTimeChain();

      // Primer proceso: el sobre llega a la red, pero a él no le vuelve ni el acuse.
      const first = await start(file, chain, (call) => (call.method === "sendTransaction" ? "swallow" : "deliver"));
      void first.deposit(KEY, AMOUNT);
      await waitFor("la red aplica el sobre", () => chain.applied().length === 1);
      await first.sigkill();
      const [applied] = chain.applied();

      const second = await start(file, chain);
      expect(second.recovery).toEqual({ aborted: 0, completed: 0, pendingTxHash: applied?.hash });
      const retried = await second.deposit(KEY, AMOUNT);
      expect(retried).toEqual({ statusCode: 200, body: { ok: true, txHash: applied?.hash, ledger: applied?.ledger } });
      // Le bastó con preguntar: ni reenvió, ni pidió la secuencia, ni firmó.
      expect(envelopesSent(second)).toEqual([]);
      expect(methods(second)).not.toContain("getAccount");
      await second.sigkill();

      expect(chain.sendAttempts).toEqual([applied?.hash]);
      expect(chain.violations).toEqual([]);
      const disk = onDisk(file);
      expect(disk.integrity).toEqual([{ integrity_check: "ok" }]);
      expect(disk.jobs).toEqual([{ state: "succeeded", key: KEY, result: { txHash: applied?.hash, ledger: applied?.ledger }, error: null }]);
      expect(disk.attempts).toEqual([{ job: 1, hash: applied?.hash, state: "success", ledger: applied?.ledger }]);
      expect(disk.quotaUse.length).toBeGreaterThan(0);
      for (const quota of disk.quotaUse) expect(quota.used).toBe(1);
    },
    TIMEOUT_MS,
  );

  it(
    "[TM-DUR-02][TM-DUR-03] muerto con la tarea aceptada y nada firmado: el siguiente relayer la cierra como abortada, y el reintento la ejecuta una sola vez",
    async () => {
      const file = join(tmpDir(), "relayer.db");
      const chain = realTimeChain();

      // Primer proceso: muere esperando la secuencia de la cuenta. Aún no existe ningún sobre.
      let asked = false;
      const first = await start(file, chain, (call) => {
        if (call.method !== "getAccount") return "deliver";
        asked = true;
        return "lose";
      });
      void first.deposit(KEY, AMOUNT);
      await waitFor("el primer relayer pide la secuencia", () => asked);
      await first.sigkill();

      const second = await start(file, chain);
      expect(second.recovery).toEqual({ aborted: 1, completed: 0, pendingTxHash: null });
      const retried = await second.deposit(KEY, AMOUNT);
      expect(retried.statusCode).toBe(200);
      const [applied] = chain.applied();
      expect(retried.body).toEqual({ ok: true, txHash: applied?.hash, ledger: applied?.ledger });
      await second.sigkill();

      expect(chain.seen()).toHaveLength(1);
      expect(chain.violations).toEqual([]);
      const disk = onDisk(file);
      expect(disk.integrity).toEqual([{ integrity_check: "ok" }]);
      expect(disk.jobs).toMatchObject([
        { state: "aborted", key: null, result: null, error: { code: "RELAYER_RESTARTED", retryable: true } },
        { state: "succeeded", key: KEY, result: { txHash: applied?.hash, ledger: applied?.ledger }, error: null },
      ]);
      expect(disk.attempts).toEqual([{ job: 2, hash: applied?.hash, state: "success", ledger: applied?.ledger }]);
    },
    TIMEOUT_MS,
  );
  it(
    "[TM-DUR-02] un canje muerto con el sobre ya aplicado en la red: el siguiente relayer deja el código canjeado, quien canjeó recibe su resultado y nadie más puede usarlo",
    async () => {
      const file = join(tmpDir(), "relayer.db");
      const chain = realTimeChain();
      const code = issueOneCode(file);
      const address = freshAddr();
      const redeem = { code, address };

      // Primer proceso: el sobre llega a la red, pero a él no le vuelve ni el acuse.
      const first = await start(file, chain, (call) => (call.method === "sendTransaction" ? "swallow" : "deliver"), OPERATOR_ENV);
      void first.post("/v1/invites/redeem", redeem);
      await waitFor("la red aplica el sobre", () => chain.applied().length === 1);
      await first.sigkill();
      const [applied] = chain.applied();
      // Murió sin enterarse: en el archivo el código está reservado para esa dirección, sin transacción.
      expect(invitesOnDisk(file).invites).toEqual([{ status: "reserved", address, hash: null, ledger: null }]);

      const second = await start(file, chain, undefined, OPERATOR_ENV);
      expect(second.recovery).toEqual({ aborted: 0, completed: 0, pendingTxHash: applied?.hash });
      const retried = await second.post("/v1/invites/redeem", redeem);
      expect(retried).toEqual({ statusCode: 200, body: { ok: true, txHash: applied?.hash, ledger: applied?.ledger, territoryId: BARRIO } });
      const other = await second.post("/v1/invites/redeem", { code, address: freshAddr() });
      expect(other.statusCode).toBe(409);
      expect(other.body).toMatchObject({ error: { code: "INVITE_ALREADY_REDEEMED" } });
      // Le bastó con preguntar por el sobre: no reenvió, no pidió la secuencia y no firmó nada.
      expect(envelopesSent(second)).toEqual([]);
      expect(methods(second)).not.toContain("getAccount");
      await second.sigkill();

      // Tercer proceso, después de otro SIGKILL: el resultado sale de la invitación, sin tocar la red.
      const third = await start(file, chain, undefined, OPERATOR_ENV);
      expect(third.recovery).toEqual({ aborted: 0, completed: 0, pendingTxHash: null });
      expect(await third.post("/v1/invites/redeem", redeem)).toEqual(retried);
      expect(methods(third)).toEqual([]);
      await third.sigkill();

      expect(chain.minted).toEqual([{ address, territoryId: BARRIO, hash: applied?.hash }]);
      expect(chain.sendAttempts).toEqual([applied?.hash]);
      expect(chain.violations).toEqual([]);
      const disk = invitesOnDisk(file);
      expect(disk.invites).toEqual([{ status: "redeemed", address, hash: applied?.hash, ledger: applied?.ledger }]);
      expect(disk.auditKinds).toEqual(["operator_key.added", "invites.issued", "invite.reserved", "invite.redeemed", "invite.rejected"]);
      expect(disk.audit).toMatchObject({ ok: true, count: 5 });
      expect(disk.mintQuota).toEqual([{ used: 1 }]);
      expect(onDisk(file).integrity).toEqual([{ integrity_check: "ok" }]);
    },
    TIMEOUT_MS,
  );

  it(
    "[TM-DUR-02] un canje muerto con el código reservado y nada firmado: el siguiente relayer lo libera al arrancar, y el reintento emite una sola credencial",
    async () => {
      const file = join(tmpDir(), "relayer.db");
      const chain = realTimeChain();
      const code = issueOneCode(file);
      const address = freshAddr();
      const redeem = { code, address };

      // La primera vez que pide la cuenta es la lectura previa; la segunda, para firmar. Muere esperando esa.
      let accountReads = 0;
      const first = await start(
        file,
        chain,
        (call) => {
          if (call.method !== "getAccount") return "deliver";
          accountReads += 1;
          return accountReads === 1 ? "deliver" : "lose";
        },
        OPERATOR_ENV,
      );
      void first.post("/v1/invites/redeem", redeem);
      await waitFor("el primer relayer pide la secuencia para firmar", () => accountReads === 2);
      await first.sigkill();
      expect(invitesOnDisk(file).invites).toEqual([{ status: "reserved", address, hash: null, ledger: null }]);
      expect(chain.seen()).toEqual([]);

      // El siguiente relayer aborta la tarea al arrancar y, en la misma transacción, suelta el código.
      const second = await start(file, chain, undefined, OPERATOR_ENV);
      expect(second.recovery).toEqual({ aborted: 1, completed: 0, pendingTxHash: null });
      const retried = await second.post("/v1/invites/redeem", redeem);
      expect(retried.statusCode).toBe(200);
      const [applied] = chain.applied();
      expect(retried.body).toEqual({ ok: true, txHash: applied?.hash, ledger: applied?.ledger, territoryId: BARRIO });
      await second.sigkill();

      expect(chain.minted).toEqual([{ address, territoryId: BARRIO, hash: applied?.hash }]);
      expect(chain.seen()).toHaveLength(1);
      expect(chain.violations).toEqual([]);
      const disk = invitesOnDisk(file);
      expect(disk.invites).toEqual([{ status: "redeemed", address, hash: applied?.hash, ledger: applied?.ledger }]);
      expect(disk.auditKinds).toEqual([
        "operator_key.added",
        "invites.issued",
        "invite.reserved",
        "invite.released",
        "invite.reserved",
        "invite.redeemed",
      ]);
      expect(disk.audit).toMatchObject({ ok: true, count: 6 });
      expect(onDisk(file).jobs).toMatchObject([
        { state: "aborted", key: null, error: { code: "RELAYER_RESTARTED" } },
        { state: "succeeded", key: `1:${address}`, result: { txHash: applied?.hash, ledger: applied?.ledger } },
      ]);
    },
    TIMEOUT_MS,
  );
});
