/**
 * `raiz-relayer audit reconcile` (R7 del plan del SOW 2): cruza las credenciales
 * que el Governance configurado emitió y revocó en la cadena con los canjes y
 * las revocaciones que constan en la base.
 *
 * Todo sobre un archivo de base de datos creado por las migraciones, sin red:
 *  - los canjes y las revocaciones entran por los caminos del relayer: el diario
 *    de tareas y sus suscriptores, que dejan la invitación canjeada y anotan
 *    `invite.redeemed` o `credential.revoked` con el Governance que la ruta
 *    guardó en la tarea;
 *  - los eventos, por el indexador de verdad y sus decodificadores, leyendo de
 *    un RPC de mentira que los entrega con el XDR de los vectores de los
 *    contratos (el de los vectores tal cual, o armado con su misma forma para
 *    otras direcciones: el primer test comprueba que sale idéntico).
 *
 *  - TM-V2-04  una credencial emitida por fuera del canje se detecta: sale como
 *              descuadre, con su territorio, su residente, su transacción y su
 *              ledger, y la orden sale con 1.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Address, type rpc as sdkRpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { readSnapshot, reconcile as reconcileSnapshot } from "../../src/audit/reconcile.js";
import { type CliIo, USAGE, runCli } from "../../src/cli/run.js";
import { REVOKE_CREDENTIAL_JOB_KIND, revocationKey } from "../../src/credentials/revocations.js";
import { createBackup } from "../../src/db/backup.js";
import { migrate } from "../../src/db/migrate.js";
import { MIGRATIONS } from "../../src/db/migrations/index.js";
import { openDatabase } from "../../src/db/open.js";
import { EventIndexer } from "../../src/events/indexer.js";
import { eventSourcesV2For } from "../../src/events/sources.js";
import { formatInviteCode, hashInviteCode } from "../../src/invites/code.js";
import { REDEEM_JOB_KIND } from "../../src/invites/store.js";
import { encodePayload } from "../../src/journal/store.js";
import { type RelayerState, sqliteState } from "../../src/state.js";
import { freshAddr } from "../helpers/app.js";
import { newContract, writeDeployments } from "../helpers/deployments.js";
import { FakeEventsRpc, envelope, recordingLogger, txHashOf } from "../helpers/events.js";
import { issueCodes, operatorKey } from "../helpers/operator.js";
import { closing, tmpDir } from "../helpers/tmp.js";
import { EVENTS, addr, deploymentWithVectorContracts, rawOf, rawParts, valueOf, vectorEvent } from "../helpers/vectors.js";

type RawEvent = sdkRpc.Api.RawEventResponse;
type CredentialKind = "credential_issued" | "credential_revoked";

/** El Governance de los vectores: el del despliegue de estos tests. */
const GOVERNANCE = addr("governance");
/** El territorio de los vectores (la-candelaria). */
const TERRITORY = EVENTS.territory.id;
const OTHER_TERRITORY = "7e".repeat(32);
/** El Governance del archivo de despliegue de v1 que trae el repositorio. */
const V1_GOVERNANCE = "CBBYI45J3VWQ53QATRWTARCFWNIG7EEZTFCS5OXJWS7KRCPOHQXHAL32";
const START = 1_000;
const HOUR = 3_600_000;
const ISSUED_AT = 1_800_000_000;

const b64 = (value: xdr.ScVal): string => value.toXDR("base64");

interface CredentialFields {
  resident: string;
  territory?: string | undefined;
  issuedAt?: number | undefined;
}

/** Los temas y los datos de un evento de credencial de Governance, con la forma exacta de los vectores. */
function credentialParts(kind: CredentialKind, fields: CredentialFields): { topic: string[]; value: string } {
  const topic = [
    xdr.ScVal.scvSymbol(kind),
    xdr.ScVal.scvBytes(Buffer.from(fields.territory ?? TERRITORY, "hex")),
    new Address(fields.resident).toScVal(),
  ].map(b64);
  const issuedAt = xdr.ScVal.scvU64(xdr.Uint64.fromString(String(fields.issuedAt ?? ISSUED_AT)));
  const value = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("issued_at"), val: issuedAt })]);
  return { topic, value: b64(value) };
}

/** El evento como lo entregaría `getEvents` en esa posición. Su transacción es `txHashOf(ledger, tx)`. */
function credentialEvent(kind: CredentialKind, at: { ledger: number; tx?: number }, fields: CredentialFields, contractId = GOVERNANCE): RawEvent {
  const { topic, value } = credentialParts(kind, fields);
  return envelope({ ledger: at.ledger, tx: at.tx ?? 1 }, contractId, topic, value);
}

interface Scene {
  file: string;
  env: NodeJS.ProcessEnv;
  state: RelayerState;
  rpc: FakeEventsRpc;
  /** Una pasada del indexador por las dos fuentes de credenciales del Governance. */
  index(): Promise<void>;
}

/** Una base migrada, el despliegue de los vectores y un indexador de sus credenciales, desde el ledger START. */
function scene(opts: { latest?: number } = {}): Scene {
  const file = join(tmpDir(), "relayer.db");
  const db = closing(openDatabase(file));
  migrate(db);
  const state = sqliteState(db);
  state.operatorKeys.sync([operatorKey()]);
  const env = { DATABASE_PATH: file, DEPLOYMENTS_FILE: writeDeployments(deploymentWithVectorContracts().json) };
  const rpc = new FakeEventsRpc({ oldest: START, latest: opts.latest ?? 5_000 });
  const sources = eventSourcesV2For({ pool: addr("pool"), treasury: addr("treasury"), governance: GOVERNANCE }).filter(
    (source) => source.contractId === GOVERNANCE,
  );
  const indexer = new EventIndexer({ rpc, store: state.events, sources, startLedger: START, logger: recordingLogger().logger });
  const index = async (): Promise<void> => {
    const reports = await indexer.tick();
    expect(reports.map((report) => [report.kind, report.outcome])).toEqual([
      ["credential_issued", "caught-up"],
      ["credential_revoked", "caught-up"],
    ]);
  };
  return { file, env, state, rpc, index };
}

interface RowFields {
  resident: string;
  territory?: string | undefined;
  txHash: string | null;
  ledger: number | null;
  /** El Governance que la ruta guardó en la tarea. Por defecto, el del despliegue; `null`: una tarea de antes de que lo guardara. */
  contract?: string | null | undefined;
}

/** La carga de la tarea como la escribe la ruta: con el Governance, salvo en una tarea anterior a que lo guardara. */
const withContract = <T extends object>(input: T, contract: string | null | undefined): T | (T & { contract: string }) =>
  contract === null ? input : { ...input, contract: contract ?? GOVERNANCE };

/**
 * Registra el canje en el diario y reserva su invitación, en una unidad, como la ruta; devuelve el
 * código, la invitación y la tarea. La tarea queda abierta.
 */
function acceptRedemption(state: RelayerState, fields: Omit<RowFields, "txHash" | "ledger">): { code: string; inviteId: number; jobId: number } {
  const {
    codes: [code],
    ids: [inviteId],
  } = issueCodes(state, 1, { territoryId: fields.territory ?? TERRITORY });
  const jobId = state.atomic(() => {
    const id = state.journal.accept({
      kind: REDEEM_JOB_KIND,
      scope: REDEEM_JOB_KIND,
      idempotencyKey: `${inviteId}:${fields.resident}`,
      requestHash: "h",
      payload: encodePayload(withContract({ inviteId, address: fields.resident }, fields.contract)),
      ttlMs: HOUR,
    });
    state.invites.reserve(inviteId, id, fields.resident);
    return id;
  });
  return { code, inviteId, jobId };
}

/** Un canje aplicado: la tarea termina bien, y con ella la invitación queda canjeada y la auditoría anota `invite.redeemed`. */
function redeemedInDb(state: RelayerState, fields: RowFields): { code: string; jobId: number } {
  const { code, jobId } = acceptRedemption(state, fields);
  state.journal.succeed(jobId, { txHash: fields.txHash, ledger: fields.ledger });
  return { code, jobId };
}

/** Registra una revocación en el diario, como la ruta. La tarea queda abierta. */
function acceptRevocation(state: RelayerState, fields: Omit<RowFields, "txHash" | "ledger">, issuedAt = ISSUED_AT): number {
  const credential = { resident: fields.resident, territoryId: fields.territory ?? TERRITORY, issuedAt };
  return state.journal.accept({
    kind: REVOKE_CREDENTIAL_JOB_KIND,
    scope: REVOKE_CREDENTIAL_JOB_KIND,
    idempotencyKey: revocationKey(credential),
    requestHash: "h",
    payload: encodePayload(withContract(credential, fields.contract)),
    ttlMs: HOUR,
  });
}

/** Una revocación aplicada: la tarea termina bien y la auditoría anota `credential.revoked`. */
function revokedInDb(state: RelayerState, fields: RowFields, issuedAt = ISSUED_AT): number {
  const jobId = acceptRevocation(state, fields, issuedAt);
  state.journal.succeed(jobId, { txHash: fields.txHash, ledger: fields.ledger });
  return jobId;
}

/** Deja la tarea con un sobre firmado y sin resultado (en vuelo). */
function signed(state: RelayerState, jobId: number, hash: string): void {
  state.journal.forJob(jobId).signed({ hash, envelopeXdr: "AAAA", sequence: String(jobId), maxTime: Math.floor(Date.now() / 1000) + 60 });
}

/** Lo que deja un canje de verdad: su fila en la base y su `credential_issued` en la cadena, con la misma transacción. */
function redemption(s: Scene, resident: string, ledger: number, territory: string = TERRITORY, issuedAt = ISSUED_AT): { code: string; txHash: string } {
  s.rpc.chain.push(credentialEvent("credential_issued", { ledger }, { resident, territory, issuedAt }));
  const txHash = txHashOf(ledger, 1);
  return { code: redeemedInDb(s.state, { resident, territory, txHash, ledger }).code, txHash };
}

/** Lo que deja una revocación de verdad: su fila en la base y su `credential_revoked` en la cadena, de la credencial emitida en `issuedAt`. */
function revocation(s: Scene, resident: string, ledger: number, territory: string = TERRITORY, issuedAt = ISSUED_AT): string {
  s.rpc.chain.push(credentialEvent("credential_revoked", { ledger }, { resident, territory, issuedAt }));
  const txHash = txHashOf(ledger, 1);
  revokedInDb(s.state, { resident, territory, txHash, ledger }, issuedAt);
  return txHash;
}

function cli(args: string[], env: NodeJS.ProcessEnv): { code: number; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { env, out: (line) => out.push(line), err: (line) => err.push(line) };
  return { code: runCli(args, io), out, err };
}

interface Item {
  type: string;
  territoryId: string | null;
  resident: string | null;
  txHash: string | null;
  ledger: number | null;
  jobId?: number;
  eventFound?: boolean;
}
interface SourceCoverage {
  startLedger: number | null;
  lastLedger: number | null;
  gapCount: number;
  uncovered: Array<{ fromLedger: number; toLedger: number; reason: string }>;
}
interface Report {
  ok: boolean;
  exitCode: number;
  governance: string;
  range: { fromLedger: number; toLedger: number } | null;
  coverage: { complete: boolean; issued: SourceCoverage; revoked: SourceCoverage };
  counts: {
    issued: { events: number; redemptions: number; matched: number };
    revoked: { events: number; revocations: number; matched: number };
    mismatches: number;
    uncovered: number;
    unattributed: number;
    inFlight: number;
    territoryAdmin: number;
    otherContract: number;
  };
  mismatches: Item[];
  uncovered: Item[];
  unattributed: Item[];
  inFlight: Item[];
  territoryAdmin: Item[];
}

/** La orden con `--json`: su código de salida y el informe. */
function reconcile(env: NodeJS.ProcessEnv, ...args: string[]): { code: number; report: Report } {
  const r = cli(["audit", "reconcile", "--json", ...args], env);
  expect(r.err).toEqual([]);
  const report = JSON.parse(r.out.join("\n")) as Report;
  expect(report.exitCode).toBe(r.code);
  return { code: r.code, report };
}

/** La misma orden, en texto. */
function reconcileText(env: NodeJS.ProcessEnv, ...args: string[]): { code: number; text: string } {
  const r = cli(["audit", "reconcile", ...args], env);
  expect(r.err).toEqual([]);
  return { code: r.code, text: r.out.join("\n") };
}

/** Una fuente leída de START a 5000 sin ningún hueco. */
const fullCoverage = (): SourceCoverage => ({ startLedger: START, lastLedger: 5_000, gapCount: 0, uncovered: [] });

describe("los eventos de estos tests", () => {
  it("se arman con la forma exacta de los vectores: con sus valores, salen idénticos a los de events.json", () => {
    for (const kind of ["credential_issued", "credential_revoked"] as const) {
      const vector = vectorEvent(kind);
      const fields = { resident: valueOf(vector, "resident") as string, territory: valueOf(vector, "territory") as string, issuedAt: Number(valueOf(vector, "issued_at")) };
      expect(credentialParts(kind, fields)).toEqual(rawParts(vector));
    }
  });
});

describe("raiz-relayer audit reconcile", () => {
  it("todo cuadra: cada emisión con su canje y cada revocación con la suya, con el rango cubierto entero; sale con 0, también contra una instantánea", async () => {
    const s = scene();
    const [a, b] = [freshAddr(), freshAddr()];
    redemption(s, a, 1_100);
    redemption(s, b, 1_200, OTHER_TERRITORY);
    revocation(s, a, 1_300);
    await s.index();
    const head = s.state.audit.head();

    const { code, report } = reconcile(s.env);
    expect(code).toBe(0);
    expect(report).toMatchObject({
      ok: true,
      governance: GOVERNANCE,
      range: { fromLedger: START, toLedger: 5_000 },
      coverage: { complete: true, issued: fullCoverage(), revoked: fullCoverage() },
      counts: {
        issued: { events: 2, redemptions: 2, matched: 2 },
        revoked: { events: 1, revocations: 1, matched: 1 },
        mismatches: 0,
        uncovered: 0,
        unattributed: 0,
        inFlight: 0,
        territoryAdmin: 0,
        otherContract: 0,
      },
      mismatches: [],
      uncovered: [],
    });
    const text = reconcileText(s.env);
    expect(text.code).toBe(0);
    expect(text.text).toContain(`Governance ${GOVERNANCE}`);
    expect(text.text).toContain("ledgers 1000 a 5000");
    expect(text.text).toContain("Todo cuadra");
    // Solo lectura: no escribió nada.
    expect(s.state.audit.head()).toEqual(head);

    // Contra una instantánea (la copia restaurada de un respaldo): lo mismo.
    const snapshot = join(tmpDir(), "copia.snapshot");
    createBackup(s.state.db as NonNullable<RelayerState["db"]>, snapshot);
    const copy = reconcile({ DEPLOYMENTS_FILE: s.env.DEPLOYMENTS_FILE }, "--db", snapshot);
    expect(copy).toEqual({ code, report });
  });

  it("[TM-V2-04] una credencial emitida por fuera del canje se detecta: sale como descuadre con su territorio, su residente, su transacción y su ledger, y la orden sale con 1", async () => {
    const s = scene();
    redemption(s, freshAddr(), 1_100);
    // La credencial de los vectores, tal como la emite Governance, sin ningún canje en la base.
    const vector = vectorEvent("credential_issued");
    s.rpc.chain.push(rawOf(vector, { ledger: 2_600, tx: 3 }, GOVERNANCE));
    await s.index();

    const outside = {
      type: "issued_outside_redemption",
      territoryId: valueOf(vector, "territory") as string,
      resident: valueOf(vector, "resident") as string,
      txHash: txHashOf(2_600, 3),
      ledger: 2_600,
    };
    const { code, report } = reconcile(s.env);
    expect(code).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.mismatches).toEqual([outside]);
    expect(report.counts).toMatchObject({ issued: { events: 2, redemptions: 1, matched: 1 }, mismatches: 1 });

    const { code: textCode, text } = reconcileText(s.env);
    expect(textCode).toBe(1);
    const line = text.split("\n").find((l) => l.includes("credencial emitida por fuera del canje"));
    expect(line).toBeDefined();
    for (const value of [outside.territoryId, outside.resident, outside.txHash, "2600"]) expect(line).toContain(value);
  });

  it("un canje aplicado sin su `credential_issued`, en un tramo cubierto, es un descuadre", async () => {
    const s = scene();
    const resident = freshAddr();
    redeemedInDb(s.state, { resident, txHash: "ab".repeat(32), ledger: 1_500 });
    await s.index();

    const { code, report } = reconcile(s.env);
    expect(code).toBe(1);
    expect(report.mismatches).toEqual([
      { type: "redemption_without_event", territoryId: TERRITORY, resident, txHash: "ab".repeat(32), ledger: 1_500 },
    ]);
    expect(reconcileText(s.env).text).toContain("canje sin su credential_issued");
  });

  it("una revocación en la cadena sin su fila en la base es un descuadre, y una de la base sin su evento, también", async () => {
    const s = scene();
    const [c, d] = [freshAddr(), freshAddr()];
    redemption(s, c, 1_100);
    redemption(s, d, 1_200);
    // Revocada en la cadena por fuera del relayer.
    s.rpc.chain.push(credentialEvent("credential_revoked", { ledger: 1_600 }, { resident: c }));
    // Revocada según la base, sin su evento.
    revokedInDb(s.state, { resident: d, txHash: "cd".repeat(32), ledger: 1_700 });
    await s.index();

    const { code, report } = reconcile(s.env);
    expect(code).toBe(1);
    expect(report.mismatches).toEqual([
      { type: "revoked_outside_relayer", territoryId: TERRITORY, resident: c, txHash: txHashOf(1_600, 1), ledger: 1_600 },
      { type: "revocation_without_event", territoryId: TERRITORY, resident: d, txHash: "cd".repeat(32), ledger: 1_700 },
    ]);
    expect(report.counts).toMatchObject({ issued: { matched: 2 }, revoked: { events: 1, revocations: 1, matched: 0 }, mismatches: 2 });
    const { text } = reconcileText(s.env);
    expect(text).toContain("revocación hecha por fuera del relayer");
    expect(text).toContain("revocación sin su credential_revoked");
  });

  it("volver a emitir después de revocar cuadra: cada emisión con su canje y cada revocación con la suya, por su transacción", async () => {
    const s = scene();
    const resident = freshAddr();
    // Cada credencial lleva la hora de su emisión, y su revocación, la de la credencial que revoca.
    redemption(s, resident, 1_100, TERRITORY, ISSUED_AT + 100);
    revocation(s, resident, 1_200, TERRITORY, ISSUED_AT + 100);
    redemption(s, resident, 1_300, TERRITORY, ISSUED_AT + 300);
    revocation(s, resident, 1_400, TERRITORY, ISSUED_AT + 300);
    redemption(s, resident, 1_500, TERRITORY, ISSUED_AT + 500);
    await s.index();

    const { code, report } = reconcile(s.env);
    expect(code).toBe(0);
    expect(report.counts).toMatchObject({ issued: { events: 3, redemptions: 3, matched: 3 }, revoked: { events: 2, revocations: 2, matched: 2 }, mismatches: 0 });
  });

  it("un hueco dentro del rango: lo que cae en él sale como sin cobertura, nunca como cuadra ni como descuadre, y la orden sale con 3", async () => {
    const s = scene({ latest: 2_000 });
    const [a, b, c] = [freshAddr(), freshAddr(), freshAddr()];
    redemption(s, a, 1_100);
    // Un evento con el tema de la fuente y otra forma: el índice no lo guarda y anota el ledger como hueco.
    s.rpc.chain.push(
      envelope({ ledger: 1_900, tx: 1 }, GOVERNANCE, credentialParts("credential_issued", { resident: b }).topic.slice(0, 2), credentialParts("credential_issued", { resident: b }).value),
    );
    redeemedInDb(s.state, { resident: b, txHash: txHashOf(1_900, 1), ledger: 1_900 });
    await s.index();
    // El relayer estuvo parado más que la retención del RPC: lo que pasó entretanto ya no se puede leer.
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 2_300 }, { resident: c }));
    redeemedInDb(s.state, { resident: c, txHash: txHashOf(2_300, 1), ledger: 2_300 });
    s.rpc.oldest = 2_500;
    s.rpc.latest = 5_000;
    await s.index();

    const { code, report } = reconcile(s.env);
    expect(code).toBe(3);
    expect(report.mismatches).toEqual([]);
    expect(report.uncovered).toEqual([
      { type: "redemption", territoryId: TERRITORY, resident: b, txHash: txHashOf(1_900, 1), ledger: 1_900 },
      { type: "redemption", territoryId: TERRITORY, resident: c, txHash: txHashOf(2_300, 1), ledger: 2_300 },
    ]);
    expect(report.coverage).toEqual({
      complete: false,
      issued: {
        startLedger: START,
        lastLedger: 5_000,
        gapCount: 2,
        uncovered: [
          { fromLedger: 1_900, toLedger: 1_900, reason: "undecodable" },
          { fromLedger: 2_001, toLedger: 2_619, reason: "retention" },
        ],
      },
      revoked: { startLedger: START, lastLedger: 5_000, gapCount: 1, uncovered: [{ fromLedger: 2_001, toLedger: 2_619, reason: "retention" }] },
    });
    expect(report.counts).toMatchObject({ issued: { events: 1, redemptions: 3, matched: 1 }, uncovered: 2 });
    const { code: textCode, text } = reconcileText(s.env);
    expect(textCode).toBe(3);
    expect(text).toContain("Sin cobertura");
    expect(text).toContain("2001 a 2619");

    // Fuera del hueco, lo mismo cuadra entero.
    expect(reconcile(s.env, "--to-ledger", "1899").code).toBe(0);
  });

  it("un índice que empieza después del rango pedido: ese tramo sale sin cobertura y la orden sale con 3; un canje de antes del índice, también", async () => {
    const s = scene();
    await s.index();
    const before = reconcile(s.env, "--from-ledger", "500", "--to-ledger", "900");
    expect(before.code).toBe(3);
    expect(before.report.range).toEqual({ fromLedger: 500, toLedger: 900 });
    expect(before.report.coverage).toEqual({
      complete: false,
      issued: { startLedger: START, lastLedger: 5_000, gapCount: 0, uncovered: [{ fromLedger: 500, toLedger: 900, reason: "before_start" }] },
      revoked: { startLedger: START, lastLedger: 5_000, gapCount: 0, uncovered: [{ fromLedger: 500, toLedger: 900, reason: "before_start" }] },
    });
    expect(before.report.mismatches).toEqual([]);

    // Un canje hecho antes de que el índice empezara: sin el rango, la orden lo mira, y no lo puede afirmar.
    const resident = freshAddr();
    redeemedInDb(s.state, { resident, txHash: "e0".repeat(32), ledger: 800 });
    const { code, report } = reconcile(s.env);
    expect(code).toBe(3);
    expect(report.range).toEqual({ fromLedger: 800, toLedger: 5_000 });
    expect(report.uncovered).toEqual([{ type: "redemption", territoryId: TERRITORY, resident, txHash: "e0".repeat(32), ledger: 800 }]);
    expect(report.coverage.issued.uncovered).toEqual([{ fromLedger: 800, toLedger: 999, reason: "before_start" }]);
    // Y más allá de lo que el índice ha leído, tampoco.
    const after = reconcile(s.env, "--from-ledger", "4000", "--to-ledger", "6000");
    expect(after.code).toBe(3);
    expect(after.report.coverage.revoked.uncovered).toEqual([{ fromLedger: 5_001, toLedger: 6_000, reason: "after_last" }]);
  });

  it("sin índice de este Governance no hay nada que afirmar: sale con 3, y los canjes de la base, sin cobertura", () => {
    const s = scene();
    const empty = reconcile(s.env);
    expect(empty.code).toBe(3);
    expect(empty.report).toMatchObject({ ok: false, range: null, coverage: { complete: false }, mismatches: [] });
    expect(reconcileText(s.env).text).toContain("No hay nada que conciliar");

    const resident = freshAddr();
    redeemedInDb(s.state, { resident, txHash: "e1".repeat(32), ledger: 1_200 });
    const { code, report } = reconcile(s.env);
    expect(code).toBe(3);
    expect(report.coverage.issued).toEqual({ startLedger: null, lastLedger: null, gapCount: 0, uncovered: [{ fromLedger: 1_200, toLedger: 1_200, reason: "no_source" }] });
    expect(report.uncovered).toEqual([{ type: "redemption", territoryId: TERRITORY, resident, txHash: "e1".repeat(32), ledger: 1_200 }]);
  });

  it("los canjes y las revocaciones de otro contrato (los de v1, por ejemplo) no cuentan, ni las credenciales que indexó otro Governance", async () => {
    const s = scene();
    redemption(s, freshAddr(), 1_100);
    // Canjes y revocaciones contra el Governance de v1, sin su evento en este índice.
    redeemedInDb(s.state, { resident: freshAddr(), txHash: "f0".repeat(32), ledger: 1_500, contract: V1_GOVERNANCE });
    revokedInDb(s.state, { resident: freshAddr(), txHash: "f1".repeat(32), ledger: 1_600, contract: newContract() });
    // Un Governance anterior, con sus credenciales en el mismo índice.
    const previous = newContract();
    const other = new EventIndexer({
      rpc: s.rpc,
      store: s.state.events,
      sources: eventSourcesV2For({ pool: addr("pool"), treasury: addr("treasury"), governance: previous }).filter((source) => source.contractId === previous),
      startLedger: START,
      logger: recordingLogger().logger,
    });
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 1_700 }, { resident: freshAddr() }, previous));
    await other.tick();
    await s.index();
    expect(s.state.events.sources().map((source) => source.contractId)).toContain(previous);

    const { code, report } = reconcile(s.env);
    expect(code).toBe(0);
    expect(report.counts).toMatchObject({ issued: { events: 1, redemptions: 1, matched: 1 }, revoked: { events: 0, revocations: 0 }, otherContract: 2, mismatches: 0 });
    expect(report.mismatches).toEqual([]);
    expect(reconcileText(s.env).text).toContain("De otro contrato (no cuentan): 2");
  });

  it("lo que la base no atribuye a ningún Governance (de antes de que lo guardara) sale aparte: ni cuadra ni descuadre, con su evento o sin él, y la orden sale con 3", async () => {
    const s = scene();
    const [a, b] = [freshAddr(), freshAddr()];
    // Un canje sin Governance en su tarea, con su evento en la cadena.
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 1_500 }, { resident: a }));
    redeemedInDb(s.state, { resident: a, txHash: txHashOf(1_500, 1), ledger: 1_500, contract: null });
    // Y una revocación sin Governance, sin evento.
    revokedInDb(s.state, { resident: b, txHash: "b0".repeat(32), ledger: 1_600, contract: null });
    await s.index();

    const { code, report } = reconcile(s.env);
    expect(code).toBe(3);
    expect(report.mismatches).toEqual([]);
    expect(report.unattributed).toEqual([
      { type: "redemption", territoryId: TERRITORY, resident: a, txHash: txHashOf(1_500, 1), ledger: 1_500, eventFound: true },
      { type: "revocation", territoryId: TERRITORY, resident: b, txHash: "b0".repeat(32), ledger: 1_600, eventFound: false },
    ]);
    expect(report.counts).toMatchObject({ issued: { events: 1, redemptions: 0, matched: 0 }, revoked: { revocations: 0, matched: 0 }, unattributed: 2 });
    expect(reconcileText(s.env).text).toContain("Sin atribuir");
    // Desde un ledger posterior ya no entran en el rango.
    expect(reconcile(s.env, "--from-ledger", "1700").code).toBe(0);
  });

  it("`--from-ledger` y `--to-ledger` acotan lo que se mira; el cruce por transacción no depende del rango", async () => {
    const s = scene();
    redemption(s, freshAddr(), 1_200);
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 1_500 }, { resident: freshAddr() }));
    redemption(s, freshAddr(), 1_800);
    // Un canje que quien opera cerró a mano con un ledger que no es el del evento (`jobs settle --ledger`).
    const settled = freshAddr();
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 1_401 }, { resident: settled }));
    redeemedInDb(s.state, { resident: settled, txHash: txHashOf(1_401, 1), ledger: 1_399 });
    await s.index();

    const upTo = reconcile(s.env, "--to-ledger", "1400");
    expect(upTo.code).toBe(0);
    expect(upTo.report.range).toEqual({ fromLedger: START, toLedger: 1_400 });
    expect(upTo.report.counts.issued).toEqual({ events: 1, redemptions: 2, matched: 1 });

    const around = reconcile(s.env, "--from-ledger", "1400", "--to-ledger", "1600");
    expect(around.code).toBe(1);
    expect(around.report.mismatches.map((item) => item.ledger)).toEqual([1_500]);
    // El evento de 1401 cuadra con su canje aunque la base diga 1399, fuera del rango.
    expect(around.report.counts.issued).toEqual({ events: 2, redemptions: 0, matched: 1 });

    const from = reconcile(s.env, "--from-ledger", "1600");
    expect(from.code).toBe(0);
    expect(from.report.range).toEqual({ fromLedger: 1_600, toLedger: 5_000 });
    expect(from.report.counts.issued).toEqual({ events: 1, redemptions: 1, matched: 1 });
  });

  it("con `--admin-territory`, lo que emite o revoca el admin propio de ese territorio sale aparte y no es un descuadre; sin la opción, sí lo es", async () => {
    const s = scene();
    const resident = freshAddr();
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 1_500 }, { resident, territory: OTHER_TERRITORY }));
    s.rpc.chain.push(credentialEvent("credential_revoked", { ledger: 1_600 }, { resident, territory: OTHER_TERRITORY }));
    await s.index();

    const without = reconcile(s.env);
    expect(without.code).toBe(1);
    expect(without.report.mismatches.map((item) => item.type)).toEqual(["issued_outside_redemption", "revoked_outside_relayer"]);

    const { code, report } = reconcile(s.env, "--admin-territory", OTHER_TERRITORY.toUpperCase(), "--admin-territory", "ab".repeat(32));
    expect(code).toBe(0);
    expect(report.mismatches).toEqual([]);
    expect(report.territoryAdmin).toEqual([
      { type: "issued", territoryId: OTHER_TERRITORY, resident, txHash: txHashOf(1_500, 1), ledger: 1_500 },
      { type: "revoked", territoryId: OTHER_TERRITORY, resident, txHash: txHashOf(1_600, 1), ledger: 1_600 },
    ]);
    expect(reconcileText(s.env, "--admin-territory", OTHER_TERRITORY).text).toContain("De territorios con admin propio: 2");
    // La opción no tapa lo que sí es del relayer: un canje sin evento en ese territorio sigue siendo un descuadre.
    redeemedInDb(s.state, { resident: freshAddr(), territory: OTHER_TERRITORY, txHash: "a1".repeat(32), ledger: 1_700 });
    expect(reconcile(s.env, "--admin-territory", OTHER_TERRITORY).code).toBe(1);
  });

  it("un canje o una revocación con su tarea abierta salen como en curso: su evento no es un descuadre, y la orden sale con 3", async () => {
    const s = scene();
    const [a, b] = [freshAddr(), freshAddr()];
    // Una revocación en revisión: firmó un sobre y no se supo si se aplicó.
    const review = acceptRevocation(s.state, { resident: b });
    signed(s.state, review, "9b".repeat(32));
    s.state.journal.resolve("9b".repeat(32), { state: "unknown" });
    expect(s.state.journal.get(review)?.state).toBe("needs_review");
    // Un canje en vuelo cuyo sobre ya se aplicó en la cadena.
    const { jobId } = acceptRedemption(s.state, { resident: a });
    signed(s.state, jobId, txHashOf(1_500, 1));
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 1_500 }, { resident: a }));
    await s.index();

    const { code, report } = reconcile(s.env);
    expect(code).toBe(3);
    expect(report.mismatches).toEqual([]);
    expect(report.inFlight).toEqual([
      { type: "redemption", jobId, territoryId: TERRITORY, resident: a, txHash: txHashOf(1_500, 1), ledger: 1_500 },
      { type: "revocation", jobId: review, territoryId: TERRITORY, resident: b, txHash: "9b".repeat(32), ledger: null },
    ]);
    expect(reconcileText(s.env).text).toContain("En curso");
  });

  it("una tarea abierta de otra cosa, o de un canje o una revocación contra otro Governance, no está en curso", async () => {
    const s = scene();
    redemption(s, freshAddr(), 1_100);
    s.state.journal.accept({ kind: "faucet", scope: "faucet", requestHash: "h", payload: encodePayload({ address: freshAddr() }), ttlMs: HOUR });
    acceptRedemption(s.state, { resident: freshAddr(), contract: V1_GOVERNANCE });
    acceptRevocation(s.state, { resident: freshAddr(), contract: newContract() });
    await s.index();

    const { code, report } = reconcile(s.env);
    expect(code).toBe(0);
    expect(report.inFlight).toEqual([]);
  });

  it("lee la base por páginas: con páginas de una fila sale lo mismo que con las de siempre", async () => {
    const s = scene();
    const [a, b, c] = [freshAddr(), freshAddr(), freshAddr()];
    redemption(s, a, 1_100);
    redemption(s, b, 1_200);
    revocation(s, a, 1_300);
    revocation(s, b, 1_400);
    redemption(s, c, 1_500, OTHER_TERRITORY);
    redeemedInDb(s.state, { resident: freshAddr(), txHash: "d0".repeat(32), ledger: 1_600, contract: null });
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 1_700 }, { resident: freshAddr() }));
    await s.index();

    const db = closing(openDatabase(s.file, { readOnly: true }));
    const whole = readSnapshot(db, GOVERNANCE);
    expect(whole.events).toHaveLength(6);
    expect(whole.rows).toHaveLength(6);
    expect(readSnapshot(db, GOVERNANCE, 1)).toEqual(whole);
    expect(readSnapshot(db, GOVERNANCE, 2)).toEqual(whole);
    expect(reconcileSnapshot(whole)).toEqual(reconcile(s.env).report);
  });

  it("la segunda pasada, por territorio y residente: casa una fila cuya transacción no es la del evento si es del mismo ledger", async () => {
    const s = scene();
    const resident = freshAddr();
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 1_500 }, { resident }));
    redeemedInDb(s.state, { resident, txHash: "ff".repeat(32), ledger: 1_500 });
    s.rpc.chain.push(credentialEvent("credential_revoked", { ledger: 1_600 }, { resident }));
    revokedInDb(s.state, { resident, txHash: null, ledger: null });
    await s.index();

    const { code, report } = reconcile(s.env);
    expect(code).toBe(0);
    expect(report.counts).toMatchObject({ issued: { matched: 1 }, revoked: { matched: 1 }, mismatches: 0, uncovered: 0 });
  });

  it("la segunda pasada no deja que un canje cuyo evento cayó en un hueco tape una emisión posterior por fuera a la misma dirección", async () => {
    const s = scene({ latest: 2_000 });
    const resident = freshAddr();
    await s.index();
    // Canjeada mientras el índice no podía leer (queda en el hueco de retención)…
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 2_300 }, { resident }));
    redeemedInDb(s.state, { resident, txHash: txHashOf(2_300, 1), ledger: 2_300 });
    s.rpc.oldest = 2_500;
    s.rpc.latest = 5_000;
    // …revocada por el relayer, y emitida otra vez por fuera del canje.
    revocation(s, resident, 2_800);
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 3_000, tx: 4 }, { resident }));
    await s.index();

    const { code, report } = reconcile(s.env);
    expect(code).toBe(1);
    expect(report.mismatches).toEqual([
      { type: "issued_outside_redemption", territoryId: TERRITORY, resident, txHash: txHashOf(3_000, 4), ledger: 3_000 },
    ]);
    expect(report.uncovered).toEqual([{ type: "redemption", territoryId: TERRITORY, resident, txHash: txHashOf(2_300, 1), ledger: 2_300 }]);
  });

  it("la forma exacta del `--json`", async () => {
    const s = scene();
    const [a, b, c, d, e, f, g] = [freshAddr(), freshAddr(), freshAddr(), freshAddr(), freshAddr(), freshAddr(), freshAddr()];
    redemption(s, a, 1_100);
    revocation(s, a, 1_200);
    // Emitida por fuera del canje.
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 1_300 }, { resident: b }));
    // Un canje en vuelo, ya aplicado en la cadena.
    const { jobId } = acceptRedemption(s.state, { resident: c });
    signed(s.state, jobId, txHashOf(1_400, 1));
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 1_400 }, { resident: c }));
    // Un canje sin Governance en su tarea, con su evento.
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 1_500 }, { resident: d }));
    redeemedInDb(s.state, { resident: d, txHash: txHashOf(1_500, 1), ledger: 1_500, contract: null });
    // Emitida por el admin propio de otro territorio.
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 1_600 }, { resident: e, territory: OTHER_TERRITORY }));
    // Un canje contra otro contrato.
    redeemedInDb(s.state, { resident: f, txHash: "f0".repeat(32), ledger: 1_700, contract: newContract() });
    // Un canje de antes de que empezara el índice.
    redeemedInDb(s.state, { resident: g, txHash: "c0".repeat(32), ledger: 800 });
    await s.index();

    const { code, report } = reconcile(s.env, "--admin-territory", OTHER_TERRITORY);
    expect(code).toBe(1);
    const before = { fromLedger: 800, toLedger: 999, reason: "before_start" };
    expect(report).toEqual({
      ok: false,
      exitCode: 1,
      governance: GOVERNANCE,
      range: { fromLedger: 800, toLedger: 5_000 },
      coverage: {
        complete: false,
        issued: { startLedger: START, lastLedger: 5_000, gapCount: 0, uncovered: [before] },
        revoked: { startLedger: START, lastLedger: 5_000, gapCount: 0, uncovered: [before] },
      },
      counts: {
        issued: { events: 5, redemptions: 2, matched: 1 },
        revoked: { events: 1, revocations: 1, matched: 1 },
        mismatches: 1,
        uncovered: 1,
        unattributed: 1,
        inFlight: 1,
        territoryAdmin: 1,
        otherContract: 1,
      },
      mismatches: [{ type: "issued_outside_redemption", territoryId: TERRITORY, resident: b, txHash: txHashOf(1_300, 1), ledger: 1_300 }],
      uncovered: [{ type: "redemption", territoryId: TERRITORY, resident: g, txHash: "c0".repeat(32), ledger: 800 }],
      unattributed: [{ type: "redemption", territoryId: TERRITORY, resident: d, txHash: txHashOf(1_500, 1), ledger: 1_500, eventFound: true }],
      inFlight: [{ type: "redemption", jobId, territoryId: TERRITORY, resident: c, txHash: txHashOf(1_400, 1), ledger: 1_400 }],
      territoryAdmin: [{ type: "issued", territoryId: OTHER_TERRITORY, resident: e, txHash: txHashOf(1_600, 1), ledger: 1_600 }],
    });
  });

  it("ninguna salida lleva un código de invitación ni su hash, en texto ni en `--json`", async () => {
    const s = scene();
    const codes: string[] = [];
    const [a, b] = [freshAddr(), freshAddr()];
    codes.push(redemption(s, a, 1_100).code);
    codes.push(redeemedInDb(s.state, { resident: b, txHash: "ab".repeat(32), ledger: 1_200 }).code);
    codes.push(redeemedInDb(s.state, { resident: freshAddr(), txHash: "ac".repeat(32), ledger: 1_300, contract: null }).code);
    codes.push(acceptRedemption(s.state, { resident: freshAddr() }).code);
    s.rpc.chain.push(credentialEvent("credential_issued", { ledger: 1_400 }, { resident: freshAddr() }));
    await s.index();

    const outputs = [
      cli(["audit", "reconcile"], s.env),
      cli(["audit", "reconcile", "--json"], s.env),
      cli(["audit", "reconcile", "--from-ledger", "1150"], s.env),
      cli(["audit", "reconcile", "--json", "--to-ledger", "1250"], s.env),
    ];
    expect(outputs.map((r) => r.code)).toEqual([1, 1, 1, 1]);
    const everything = outputs.flatMap((r) => [...r.out, ...r.err]).join("\n");
    // Los descuadres sí salen, con su residente.
    expect(everything).toContain(b);
    for (const code of codes) {
      const hash = hashInviteCode(code);
      for (const forbidden of [code, formatInviteCode(code), hash.toString("hex"), hash.toString("hex").toUpperCase(), hash.toString("base64")]) {
        expect(everything).not.toContain(forbidden);
      }
    }
  });

  it("uso incorrecto: sale con 2 y lo explica", () => {
    const s = scene();
    const cases: Array<[string[], string]> = [
      [["--from-ledger", "0"], "--from-ledger debe ser un número de ledger"],
      [["--from-ledger", "abc"], "--from-ledger debe ser un número de ledger"],
      [["--to-ledger", "2147483648"], "--to-ledger debe ser un número de ledger"],
      [["--from-ledger", "20", "--to-ledger", "10"], "--from-ledger no puede ser mayor que --to-ledger"],
      [["--admin-territory", "barrio"], "--admin-territory es el id de un territorio"],
      [["sobra"], "audit reconcile no recibe argumentos."],
      [["--limit", "5"], "la opción --limit no va con audit reconcile."],
      [["--checkpoint", `3:${"0".repeat(64)}`], "la opción --checkpoint no va con audit reconcile."],
    ];
    for (const [args, message] of cases) {
      const r = cli(["audit", "reconcile", ...args], s.env);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.out).toEqual([]);
      expect(r.err[0], args.join(" ")).toContain(message);
    }
    // Las órdenes que ya existían no aceptan las opciones nuevas.
    for (const option of ["--from-ledger", "--to-ledger", "--admin-territory"]) {
      expect(cli(["audit", "tail", option, "1"], s.env).code).toBe(2);
    }
  });

  it("si no puede conciliar, sale con 4 y dice por qué: un despliegue de v1, un archivo de despliegue que no se lee, una base que no existe o que no está al día", () => {
    const s = scene();
    const v1 = cli(["audit", "reconcile"], { ...s.env, DEPLOYMENTS_FILE: "config/deployments.testnet.json" });
    expect(v1.code).toBe(4);
    expect(v1.out).toEqual([]);
    expect(v1.err.join("\n")).toContain("esquema 1");

    const dir = tmpDir();
    const broken = join(dir, "roto.json");
    writeFileSync(broken, "{ no es json");
    for (const file of [broken, join(dir, "no-existe.json")]) {
      const r = cli(["audit", "reconcile", "--json"], { ...s.env, DEPLOYMENTS_FILE: file });
      expect(r.code, file).toBe(4);
      expect(r.out).toEqual([]);
      expect(r.err.join("\n")).toContain("DEPLOYMENTS_FILE");
    }

    const missing = cli(["audit", "reconcile"], { ...s.env, DATABASE_PATH: join(dir, "no-existe.db") });
    expect(missing.code).toBe(4);
    expect(missing.err.join("\n")).toMatch(/Error \[[A-Z_]+\]/);

    // Una base con una migración menos que este código: no la migra, y no concilia.
    const old = join(dir, "vieja.db");
    const db = openDatabase(old);
    migrate(db, { migrations: MIGRATIONS.slice(0, -1) });
    db.close();
    const behind = cli(["audit", "reconcile"], { ...s.env, DATABASE_PATH: old });
    expect(behind.code).toBe(4);
    expect(behind.err.join("\n")).toMatch(/Error \[[A-Z_]+\]/);
  });

  it("la ayuda incluye la orden y sus opciones", () => {
    expect(USAGE).toContain("raiz-relayer audit reconcile");
    for (const option of ["--from-ledger <n>", "--to-ledger <n>", "--admin-territory <hex64>", "--json"]) expect(USAGE).toContain(option);
  });
});
