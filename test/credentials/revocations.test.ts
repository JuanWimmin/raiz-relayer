/**
 * El almacén de revocaciones de credenciales de v2 (src/credentials/revocations.ts),
 * sobre la base de verdad y a través del diario de tareas: qué anota cuando una
 * tarea cambia de estado, y cómo lista las revocaciones aplicadas.
 *
 * El camino entero (la ruta firmada, la red, la recuperación tras un corte) se
 * prueba en test/operator/credentials.test.ts.
 */
import { describe, expect, it } from "vitest";
import { encodePayload } from "../../src/journal/store.js";
import { REVOCATION_LIST_MAX, REVOKE_CREDENTIAL_JOB_KIND, credentialSubject, revocationKey } from "../../src/credentials/revocations.js";
import { sqliteState } from "../../src/state.js";
import { freshAddr } from "../helpers/app.js";
import { freshDatabase } from "../helpers/db.js";
import { newContract } from "../helpers/deployments.js";

const TERRITORY = "cd".repeat(32);
const GOVERNANCE = newContract();

function scene() {
  const state = sqliteState(freshDatabase());
  /** Una tarea de revocación aceptada en el diario, con `input` como payload. */
  const accept = (input: unknown, kind: string = REVOKE_CREDENTIAL_JOB_KIND): number =>
    state.journal.accept({ kind, scope: kind, requestHash: "00".repeat(32), payload: encodePayload(input), ttlMs: 60_000 });
  const revoked = () => state.audit.tail(1_000).filter((event) => event.kind === "credential.revoked");
  return { state, accept, revoked };
}

describe("lo que anota de cada tarea", () => {
  it("una revocación que termina bien deja `credential.revoked` con la credencial, el Governance de la tarea y la transacción, en la misma unidad", () => {
    const { state, accept, revoked } = scene();
    const resident = freshAddr();
    const credential = { resident, territoryId: TERRITORY, issuedAt: 1_796_000_000, contract: GOVERNANCE };
    const jobId = accept(credential);
    expect(revoked()).toEqual([]);
    state.journal.succeed(jobId, { txHash: "ef".repeat(32), ledger: 77 });

    expect(revoked()).toMatchObject([
      {
        actor: "relayer",
        subject: credentialSubject(resident),
        requestId: null,
        detail: { jobId, resident, territoryId: TERRITORY, issuedAt: 1_796_000_000, txHash: "ef".repeat(32), ledger: 77, contract: GOVERNANCE },
      },
    ]);
    expect(state.revocations.listApplied()).toEqual([
      {
        auditId: revoked()[0]?.id,
        at: revoked()[0]?.at,
        jobId,
        resident,
        territoryId: TERRITORY,
        issuedAt: 1_796_000_000,
        txHash: "ef".repeat(32),
        ledger: 77,
        contract: GOVERNANCE,
      },
    ]);
    // Cerrarla otra vez no la cierra dos veces, ni anota otra.
    state.journal.succeed(jobId, { txHash: "ef".repeat(32), ledger: 77 });
    expect(revoked()).toHaveLength(1);
    expect(state.audit.verify()).toMatchObject({ ok: true });
  });

  it("no anota nada de una revocación que falla, ni de una tarea de otro tipo", () => {
    const { state, accept, revoked } = scene();
    const failed = accept({ resident: freshAddr(), territoryId: TERRITORY, issuedAt: 1 });
    state.journal.fail(failed, new Error("no se aplicó"));
    const other = accept({ address: freshAddr(), inviteId: 1 }, "redeem-invite");
    state.journal.succeed(other, { txHash: "ab".repeat(32), ledger: 1 });
    expect(revoked()).toEqual([]);
    expect(state.revocations.listApplied()).toEqual([]);
  });

  it("[TM-V2-24] una revocación en revisión: si quien opera la cierra como aplicada (`jobs settle --applied`), consta con el hash de su sobre y ese ledger; como no aplicada, no consta", () => {
    for (const applied of [true, false]) {
      const { state, accept, revoked } = scene();
      const resident = freshAddr();
      const jobId = accept({ resident, territoryId: TERRITORY, issuedAt: 1_796_000_000 });
      const hash = "cf".repeat(32);
      state.journal.forJob(jobId).signed({ hash, envelopeXdr: "AAAA", sequence: "1001", maxTime: Math.floor(Date.now() / 1000) + 60 });
      state.journal.resolve(hash, { state: "unknown" });
      expect(state.journal.get(jobId)?.state).toBe("needs_review");
      expect(revoked()).toEqual([]);

      // Lo que hace `jobs settle`: el estado completo, en una sola unidad.
      state.atomic(() => expect(state.journal.settleByOperator(jobId, applied ? { applied: true, ledger: 900 } : { applied: false })).toBe(true));
      if (applied) {
        expect(state.revocations.listApplied()).toMatchObject([
          { jobId, resident, territoryId: TERRITORY, issuedAt: 1_796_000_000, txHash: hash, ledger: 900 },
        ]);
      } else {
        expect(state.journal.get(jobId)?.state).toBe("failed");
        expect(revoked()).toEqual([]);
      }
      expect(state.audit.verify()).toMatchObject({ ok: true });
    }
  });

  it("si la tarea no trae lo que espera (no debería pasar), anota lo que haya y deja el resto en null, sin romper el cierre de la tarea", () => {
    const { state, accept } = scene();
    const jobId = accept({ territoryId: 7, contract: 3 });
    state.journal.succeed(jobId, null);
    expect(state.journal.get(jobId)?.state).toBe("succeeded");
    expect(state.revocations.listApplied()).toMatchObject([
      { jobId, resident: null, territoryId: null, issuedAt: null, txHash: null, ledger: null, contract: null },
    ]);
    expect(state.audit.tail(1)[0]).toMatchObject({ kind: "credential.revoked", subject: null });
  });
});

describe("el listado de revocaciones aplicadas", () => {
  it("en orden, por páginas, con el id del evento como cursor; `limit` va de 1 a REVOCATION_LIST_MAX", () => {
    const { state, accept } = scene();
    const residents = [freshAddr(), freshAddr(), freshAddr()];
    for (const [i, resident] of residents.entries()) {
      const jobId = accept({ resident, territoryId: TERRITORY, issuedAt: 100 + i });
      // Entre medias, otros eventos de la auditoría: el listado solo trae las revocaciones.
      state.audit.append({ kind: "job.settled", actor: "operator:cli", subject: `job:${jobId}` });
      state.journal.succeed(jobId, { txHash: String(i).repeat(64), ledger: 10 + i });
    }
    const all = state.revocations.listApplied();
    expect(all.map((row) => [row.resident, row.issuedAt, row.ledger])).toEqual(residents.map((resident, i) => [resident, 100 + i, 10 + i]));
    expect(all.map((row) => row.auditId)).toEqual([...all.map((row) => row.auditId)].sort((a, b) => a - b));
    expect(state.revocations.listApplied({ after: all[0]!.auditId, limit: 1 }).map((row) => row.resident)).toEqual([residents[1]]);
    expect(state.revocations.listApplied({ after: all[2]!.auditId })).toEqual([]);
    expect(state.revocations.listApplied({ limit: 0 })).toHaveLength(1);
    expect(state.revocations.listApplied({ limit: REVOCATION_LIST_MAX * 10 })).toHaveLength(3);
  });

  it("la llave de una revocación es la credencial: la misma dirección con otra emisión es otra llave", () => {
    const resident = freshAddr();
    expect(revocationKey({ resident, territoryId: TERRITORY, issuedAt: 5 })).toBe(`${resident}:${TERRITORY}:5`);
    expect(revocationKey({ resident, territoryId: TERRITORY, issuedAt: 6 })).not.toBe(revocationKey({ resident, territoryId: TERRITORY, issuedAt: 5 }));
  });
});
