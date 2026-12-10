/**
 * El cruce de `audit reconcile` (src/audit/reconcile.ts), sin base: lo que la
 * orden no puede provocar desde la línea de comandos o que es más claro de ver
 * con lo leído escrito a mano. Lo demás, con una base y el indexador de verdad,
 * está en test/cli/reconcile.test.ts.
 */
import { describe, expect, it } from "vitest";
import { type CredentialRow, type IndexedSource, type ReconcileSnapshot, reconcile } from "../../src/audit/reconcile.js";

const GOVERNANCE = "CGOVERNANCE";
const TERRITORY = "aa".repeat(32);
const RESIDENT = "GRESIDENT";

const source = (startLedger: number, lastLedger: number | null, gaps: IndexedSource["gaps"] = []): IndexedSource => ({ startLedger, lastLedger, gaps });

function snapshot(over: Partial<ReconcileSnapshot> = {}): ReconcileSnapshot {
  return { governance: GOVERNANCE, sources: { issued: undefined, revoked: undefined }, events: [], rows: [], openJobs: [], ...over };
}

const row = (over: Partial<CredentialRow> = {}): CredentialRow => ({
  side: "issued",
  ledger: 1_200,
  txHash: "ab".repeat(32),
  territoryId: TERRITORY,
  resident: RESIDENT,
  contract: GOVERNANCE,
  ...over,
});

describe("el rango", () => {
  const read = snapshot({ sources: { issued: source(1_000, 5_000), revoked: source(1_000, 5_000) } });

  it("si se da un extremo y el de por defecto quedaría al otro lado, el de por defecto se ajusta al dado", () => {
    expect(reconcile(read, { toLedger: 500 }).range).toEqual({ fromLedger: 500, toLedger: 500 });
    expect(reconcile(read, { fromLedger: 6_000 }).range).toEqual({ fromLedger: 6_000, toLedger: 6_000 });
    // Y el que se dio no se toca.
    expect(reconcile(read, { toLedger: 500 }).coverage.issued.uncovered).toEqual([{ fromLedger: 500, toLedger: 500, reason: "before_start" }]);
  });

  it("sin nada conocido, un extremo solo da un rango de un ledger, y ninguno, ningún rango", () => {
    expect(reconcile(snapshot(), { toLedger: 900 }).range).toEqual({ fromLedger: 900, toLedger: 900 });
    expect(reconcile(snapshot(), { fromLedger: 900 }).range).toEqual({ fromLedger: 900, toLedger: 900 });
    expect(reconcile(snapshot()).range).toBeNull();
    expect(reconcile(snapshot(), { fromLedger: 900 })).toMatchObject({
      exitCode: 3,
      coverage: { complete: false, issued: { uncovered: [{ fromLedger: 900, toLedger: 900, reason: "no_source" }] } },
    });
  });

  it("un rango pedido al revés no se adivina: es un error (la CLI lo rechaza antes, con 2)", () => {
    expect(() => reconcile(read, { fromLedger: 20, toLedger: 10 })).toThrow(RangeError);
  });
});

describe("la cobertura", () => {
  it("una fuente que todavía no ha leído ningún ledger no cubre nada: lo de su rango sale sin cobertura, no como descuadre", () => {
    const report = reconcile(snapshot({ sources: { issued: source(1_000, null), revoked: source(1_000, null) }, rows: [row()] }));
    expect(report.range).toEqual({ fromLedger: 1_000, toLedger: 1_200 });
    expect(report.coverage.issued).toEqual({ startLedger: 1_000, lastLedger: null, gapCount: 0, uncovered: [{ fromLedger: 1_000, toLedger: 1_200, reason: "not_read" }] });
    expect(report.mismatches).toEqual([]);
    expect(report.uncovered).toEqual([{ type: "redemption", territoryId: TERRITORY, resident: RESIDENT, txHash: "ab".repeat(32), ledger: 1_200 }]);
    expect(report.exitCode).toBe(3);
  });

  it("un hueco que empieza antes del rango y termina después cuenta una vez y se recorta al rango", () => {
    const gaps: IndexedSource["gaps"] = [{ fromLedger: 900, toLedger: 3_000, reason: "retention" }];
    const report = reconcile(snapshot({ sources: { issued: source(800, 5_000, gaps), revoked: source(800, 5_000) } }), { fromLedger: 1_000, toLedger: 2_000 });
    expect(report.coverage.issued).toEqual({ startLedger: 800, lastLedger: 5_000, gapCount: 1, uncovered: [{ fromLedger: 1_000, toLedger: 2_000, reason: "retention" }] });
    expect(report.coverage.revoked.uncovered).toEqual([]);
    expect(report.exitCode).toBe(3);
  });
});

describe("filas y tareas a las que les falta algo", () => {
  const read = { sources: { issued: source(1_000, 5_000), revoked: source(1_000, 5_000) } };

  it("una fila sin ledger cuenta en cualquier rango y, sin evento, sale sin cobertura: no se puede saber dónde buscarlo", () => {
    const report = reconcile(snapshot({ ...read, rows: [row({ ledger: null, txHash: null }), row({ side: "revoked", ledger: null, txHash: null, contract: null })] }), {
      fromLedger: 4_000,
    });
    expect(report.counts.issued.redemptions).toBe(1);
    expect(report.uncovered).toEqual([{ type: "redemption", territoryId: TERRITORY, resident: RESIDENT, txHash: null, ledger: null }]);
    expect(report.unattributed).toEqual([{ type: "revocation", territoryId: TERRITORY, resident: RESIDENT, txHash: null, ledger: null, eventFound: false }]);
    expect(report.mismatches).toEqual([]);
  });

  it("una tarea abierta sin sobres está en curso sin transacción; una cuyo evento cae fuera del rango no se lista", () => {
    const report = reconcile(
      snapshot({
        ...read,
        events: [{ side: "issued", ledger: 4_500, txHash: "cd".repeat(32), territoryId: TERRITORY, resident: RESIDENT }],
        openJobs: [
          { side: "revoked", jobId: 7, txHashes: [], territoryId: null, resident: null },
          { side: "issued", jobId: 8, txHashes: ["cd".repeat(32)], territoryId: TERRITORY, resident: RESIDENT },
        ],
      }),
      { toLedger: 4_000 },
    );
    expect(report.inFlight).toEqual([{ type: "revocation", jobId: 7, territoryId: null, resident: null, txHash: null, ledger: null }]);
    expect(report.mismatches).toEqual([]);
  });

  it("un evento sin territorio no es de ningún territorio con admin propio: es un descuadre", () => {
    const report = reconcile(snapshot({ ...read, events: [{ side: "revoked", ledger: 1_500, txHash: "ef".repeat(32), territoryId: null, resident: RESIDENT }] }), {
      adminTerritories: [TERRITORY],
    });
    expect(report.mismatches).toEqual([{ type: "revoked_outside_relayer", territoryId: null, resident: RESIDENT, txHash: "ef".repeat(32), ledger: 1_500 }]);
  });

  it("las listas salen siempre en el mismo orden: por ledger, los que no lo tienen al final, después por tipo y por transacción", () => {
    const events = [
      { side: "revoked" as const, ledger: 1_500, txHash: "02".repeat(32), territoryId: TERRITORY, resident: RESIDENT },
      { side: "issued" as const, ledger: 1_500, txHash: "03".repeat(32), territoryId: TERRITORY, resident: RESIDENT },
      { side: "issued" as const, ledger: 1_500, txHash: "01".repeat(32), territoryId: TERRITORY, resident: RESIDENT },
    ];
    // Filas de otra dirección: no se cruzan con esos eventos.
    const other = "GOTHER";
    const rows = [
      row({ resident: other, ledger: null, txHash: "04".repeat(32) }),
      row({ resident: other, ledger: 1_100, txHash: "05".repeat(32) }),
      row({ resident: other, ledger: 900, txHash: "06".repeat(32) }),
    ];
    const report = reconcile(snapshot({ ...read, events, rows }));
    expect(report.mismatches.map((item) => [item.ledger, item.type, item.txHash?.slice(0, 2)])).toEqual([
      [1_100, "redemption_without_event", "05"],
      [1_500, "issued_outside_redemption", "01"],
      [1_500, "issued_outside_redemption", "03"],
      [1_500, "revoked_outside_relayer", "02"],
    ]);
    // La de antes del índice y la que no dice ledger no se pueden afirmar: la que no lo dice, al final.
    expect(report.uncovered.map((item) => [item.ledger, item.txHash?.slice(0, 2)])).toEqual([
      [900, "06"],
      [null, "04"],
    ]);
  });
});
