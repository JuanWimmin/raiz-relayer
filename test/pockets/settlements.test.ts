import { describe, expect, it } from "vitest";
import { RelayerError } from "../../src/errors.js";
import { type Job, encodePayload } from "../../src/journal/store.js";
import { REDEEM_JOB_KIND, SettlementStore } from "../../src/pockets/settlements.js";
import { sqliteState } from "../../src/state.js";
import { freshDatabase } from "../helpers/db.js";

const DIGEST = "ab".repeat(32);
const PAID = { txHash: "cd".repeat(32), ledger: 5_000_123 };
const job = (over: Partial<Job> = {}): Job => ({ kind: REDEEM_JOB_KIND, state: "succeeded", idempotencyKey: DIGEST, result: JSON.stringify(PAID), ...over }) as Job;

describe("los cobros guardados", () => {
  it("guarda con qué transacción se cobró cada sobre, y cuándo", () => {
    const db = freshDatabase();
    const store = sqliteState(db, { now: () => 1_798_000_000_000 }).settlements;
    expect(store.find(DIGEST)).toBeUndefined();
    store.onJobClosed(job());
    expect(store.find(DIGEST)).toEqual(PAID);
    expect(store.find("ef".repeat(32))).toBeUndefined();
    expect(db.prepare("SELECT settled_at FROM pocket_settlements").all()).toEqual([{ settled_at: 1_798_000_000_000 }]);
  });

  it("solo cuenta un cobro que salió bien", () => {
    const store = new SettlementStore(freshDatabase());
    for (const state of ["failed", "aborted", "needs_review"] as const) store.onJobClosed(job({ state, result: null }));
    store.onJobClosed(job({ kind: "revoke_credential" }));
    expect(store.find(DIGEST)).toBeUndefined();
  });

  it("si ya constaba no lanza, que dejaría la tarea sin cerrar, y vale lo que había", () => {
    const store = new SettlementStore(freshDatabase());
    store.onJobClosed(job());
    store.onJobClosed(job({ result: JSON.stringify({ ...PAID, ledger: 1 }) }));
    expect(store.find(DIGEST)).toEqual(PAID);
  });
});

describe("lo que pasó con los intentos de cobrar una llave", () => {
  const TARGET = { contract: "C1", pocketId: "ab".repeat(32), keyIndex: 3 };

  it("sale del diario: el último ledger, cuántos fallaron y cuándo se olvida el primero", () => {
    const db = freshDatabase();
    let now = 1_000;
    const { journal, settlements } = sqliteState(db, { now: () => now });
    let n = 0;
    /** Una tarea con una sola transacción, que acaba así. */
    const attempt = (o: { state: "success" | "failed" | "rejected"; ledger?: number }, target: object = TARGET, kind = REDEEM_JOB_KIND): void => {
      const hash = String((n += 1)).padStart(64, "0");
      const id = journal.accept({ kind, scope: kind, idempotencyKey: hash, requestHash: "h", payload: encodePayload(target), ttlMs: 10_000 });
      const task = journal.forJob(id);
      task.signed({ hash, envelopeXdr: "x", sequence: "1", maxTime: 1 });
      task.settled(hash, o);
      if (o.state !== "success") journal.fail(id, new RelayerError("TX_FAILED", "falló"));
    };
    expect(settlements.historyOf(TARGET)).toEqual({ lastLedger: 0, failures: 0, forgottenAt: 0 });

    attempt({ state: "rejected" });
    expect(settlements.historyOf(TARGET)).toEqual({ lastLedger: 0, failures: 0, forgottenAt: 0 });
    now = 2_000;
    attempt({ state: "failed", ledger: 70 });
    now = 3_000;
    attempt({ state: "failed", ledger: 90 });
    now = 4_000;
    attempt({ state: "success", ledger: 95 });
    expect(settlements.historyOf(TARGET)).toEqual({ lastLedger: 95, failures: 2, forgottenAt: 12_000 });

    // Ni las de otra llave, ni las de otro bolsillo, ni otra clase de tarea.
    attempt({ state: "failed", ledger: 200 }, { ...TARGET, keyIndex: 4 });
    attempt({ state: "failed", ledger: 200 }, { ...TARGET, pocketId: "cd".repeat(32) });
    attempt({ state: "failed", ledger: 200 }, TARGET, "faucet");
    expect(settlements.historyOf(TARGET)).toEqual({ lastLedger: 95, failures: 2, forgottenAt: 12_000 });

    // Pasado el plazo no cuentan, aunque el diario todavía no las haya borrado.
    now = 12_000;
    expect(settlements.historyOf(TARGET)).toEqual({ lastLedger: 95, failures: 1, forgottenAt: 13_000 });
    now = 14_000;
    expect(settlements.historyOf(TARGET)).toEqual({ lastLedger: 0, failures: 0, forgottenAt: 0 });
  });
});
