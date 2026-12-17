/**
 * La conciliación de las credenciales de v2 (`raiz-relayer audit reconcile`,
 * R7 del plan del SOW 2; TM-V2-04): cruza lo que el contrato Governance del
 * despliegue emitió y revocó en la cadena, tal como lo indexó el relayer
 * (src/events/), con los canjes y las revocaciones que constan en la base.
 *
 * Solo lee la base, en una transacción de lectura: todo lo que mira es del
 * mismo momento aunque el relayer siga escribiendo. No usa la red.
 *
 * Qué cuenta:
 *  - De la cadena, los eventos `credential_issued` y `credential_revoked` del
 *    Governance configurado. Los de otro contrato que tenga el índice, no.
 *  - De la base, los canjes aplicados (la tabla `invites` y su evento
 *    `invite.redeemed`) y las revocaciones aplicadas (`credential.revoked`),
 *    cada uno con el Governance que la ruta guardó en su tarea (`contract`).
 *    Los de ese Governance cuentan. Los de otro (los de v1, por ejemplo) no
 *    cuentan: solo se dice cuántos hay. Los que no lo guardan, anteriores a
 *    que la ruta lo hiciera, van aparte como "sin atribuir": ni cuadran ni
 *    descuadran.
 *
 * Cómo se cruzan, en este orden:
 *  1. Por la transacción: un evento y una fila con el mismo hash, el mismo
 *     territorio y el mismo residente son la misma emisión o la misma
 *     revocación. Una fila sin atribuir también se lleva su evento: ninguno de
 *     los dos cuenta.
 *  2. Lo que siga suelto y lleve el hash de un sobre de una tarea abierta (sin
 *     firmar, en vuelo o en revisión) está "en curso".
 *  3. Por territorio y residente, uno a uno en orden de ledger, solo con filas
 *     atribuidas y solo si la fila no dice ledger o dice el del evento. Sin esa
 *     condición, un canje cuyo evento cayó en un hueco taparía una emisión
 *     posterior por fuera a la misma dirección.
 * El cruce mira la cadena y la base enteras. El rango solo decide qué se cuenta
 * y qué se lista: un evento del rango cuadra con su fila aunque la fila diga un
 * ledger de fuera (un `jobs settle --ledger` equivocado, por ejemplo).
 *
 * Lo que queda suelto:
 *  - un evento es un descuadre (una credencial emitida por fuera del canje, o
 *    una revocación hecha por fuera del relayer), salvo que su territorio tenga
 *    admin propio (`adminTerritories`): eso no pasa por el relayer y va aparte;
 *  - una fila atribuida es un descuadre (un canje o una revocación sin su
 *    evento) si el índice cubre su ledger; si no, está "sin cobertura": el
 *    índice no puede decir si el evento existe.
 *
 * La cobertura de cada fuente va de su `start_ledger` a su `last_ledger`, menos
 * sus huecos (`event_gaps`). Lo que cae fuera no se puede afirmar: se lista como
 * "sin cobertura", nunca como "cuadra".
 *
 * Nada de esto lee ni muestra un código de invitación ni su hash: de la tabla
 * de invitaciones solo salen la dirección, el territorio, la transacción y el
 * ledger.
 */
import { MAX_LEDGER } from "../config.js";
import { CredentialRevocations, REVOCATION_LIST_MAX, REVOKE_CREDENTIAL_JOB_KIND } from "../credentials/revocations.js";
import type { Db } from "../db/open.js";
import { CREDENTIAL_EVENT_KINDS } from "../events/sources.js";
import { type EventGapReason, EventStore, type StoredEvent } from "../events/store.js";
import { INVITE_LIST_MAX, InviteStore, REDEEM_JOB_KIND } from "../invites/store.js";
import { type Job, type JobState, Journal } from "../journal/store.js";
import { AuditLog } from "./log.js";

/** Códigos de salida de `audit reconcile`. */
export const RECONCILE_EXIT = {
  /** Todo cuadra y el rango está cubierto entero. */
  ok: 0,
  /** Hay descuadres: se listan. */
  mismatches: 1,
  /** Uso incorrecto (lo decide la CLI, antes de leer nada). */
  usage: 2,
  /**
   * Sin descuadres, pero no todo se puede afirmar: el índice no cubre el rango
   * entero, hay filas sin cobertura o sin atribuir, o tareas en curso.
   */
  incomplete: 3,
  /** No se pudo conciliar: el despliegue no es de v2 o no se lee, o la base no existe o no está al día. */
  failed: 4,
} as const;

/** La emisión (`credential_issued` y los canjes) o la revocación (`credential_revoked` y las revocaciones). */
export type CredentialSide = "issued" | "revoked";

export type MismatchType =
  /** Un `credential_issued` sin canje en la base (TM-V2-04). */
  | "issued_outside_redemption"
  /** Un canje aplicado sin su `credential_issued`, en un tramo cubierto. */
  | "redemption_without_event"
  /** Un `credential_revoked` sin revocación en la base. */
  | "revoked_outside_relayer"
  /** Una revocación aplicada sin su `credential_revoked`, en un tramo cubierto. */
  | "revocation_without_event";

/** Una fila de la base: un canje o una revocación. */
export type RowType = "redemption" | "revocation";

export interface ReconcileItem<T extends string = string> {
  type: T;
  /** 64 caracteres hex, en minúsculas. */
  territoryId: string | null;
  resident: string | null;
  /** En minúsculas. */
  txHash: string | null;
  ledger: number | null;
}

export interface UnattributedItem extends ReconcileItem<RowType> {
  /** ¿Está en el índice el evento de su transacción? Aun así no cuenta. */
  eventFound: boolean;
}

export interface InFlightItem extends ReconcileItem<RowType> {
  /** La tarea abierta, para `jobs list` y `jobs settle`. */
  jobId: number;
}

export type UncoveredReason =
  /** El índice no tiene esa fuente de este Governance. */
  | "no_source"
  /** La fuente existe y todavía no ha leído ningún ledger. */
  | "not_read"
  /** Antes del `start_ledger` de la fuente. */
  | "before_start"
  /** Después del último ledger que leyó la fuente. */
  | "after_last"
  | EventGapReason;

export interface UncoveredRange {
  fromLedger: number;
  toLedger: number;
  reason: UncoveredReason;
}

export interface SourceCoverage {
  startLedger: number | null;
  lastLedger: number | null;
  /** Huecos de la fuente que tocan el rango. */
  gapCount: number;
  /** Los tramos del rango que la fuente no cubre, en orden. */
  uncovered: UncoveredRange[];
}

export interface ReconcileReport {
  /** `true` solo si sale con 0. */
  ok: boolean;
  exitCode: 0 | 1 | 3;
  governance: string;
  /** El rango mirado, con los dos extremos incluidos; `null` si no había nada que mirar. */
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
  mismatches: Array<ReconcileItem<MismatchType>>;
  uncovered: Array<ReconcileItem<RowType>>;
  unattributed: UnattributedItem[];
  inFlight: InFlightItem[];
  territoryAdmin: Array<ReconcileItem<CredentialSide>>;
}

// ─── Lo que se lee de la base ─────────────────────────────────────────────────

export interface ChainCredential {
  side: CredentialSide;
  ledger: number;
  txHash: string;
  territoryId: string | null;
  resident: string | null;
}

export interface CredentialRow {
  side: CredentialSide;
  ledger: number | null;
  txHash: string | null;
  territoryId: string | null;
  resident: string | null;
  /** El Governance que guardó la ruta en la tarea; `null` si no lo guardó. */
  contract: string | null;
}

export interface OpenCredentialJob {
  side: CredentialSide;
  jobId: number;
  /** Los hashes de sus sobres, del primero al último. */
  txHashes: string[];
  territoryId: string | null;
  resident: string | null;
}

export interface IndexedSource {
  startLedger: number;
  lastLedger: number | null;
  gaps: Array<{ fromLedger: number; toLedger: number; reason: EventGapReason }>;
}

export interface ReconcileSnapshot {
  governance: string;
  sources: Record<CredentialSide, IndexedSource | undefined>;
  /** Los eventos de credenciales de ese Governance, en el orden de la cadena. */
  events: ChainCredential[];
  rows: CredentialRow[];
  openJobs: OpenCredentialJob[];
}

/** Filas por página al recorrer la base. */
const PAGE = 500;

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const lower = (value: string | null): string | null => (value === null ? null : value.toLowerCase());
const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});
const inputOf = (job: Job): Record<string, unknown> => record(record(JSON.parse(job.payload) as unknown)["input"]);

/** El id de la invitación de un evento `invite.redeemed` (`invite:<id>`). */
function inviteIdOf(subject: string | null): number | undefined {
  const match = /^invite:(\d+)$/.exec(subject ?? "");
  return match === null ? undefined : Number(match[1]);
}

/** Todo lo que devuelve `page` desde el principio, página a página, hasta una página corta. */
function everything<T, C>(first: C, size: number, page: (after: C, limit: number) => T[], cursorOf: (item: T) => C): T[] {
  const all: T[] = [];
  let after = first;
  for (;;) {
    const items = page(after, size);
    all.push(...items);
    const last = items[items.length - 1];
    if (last === undefined || items.length < size) return all;
    after = cursorOf(last);
  }
}

/**
 * Lee de la base lo que hace falta para conciliar las credenciales de ese
 * Governance: sus dos fuentes del índice con sus huecos, sus eventos, los
 * canjes y las revocaciones aplicados (de cualquier contrato: `reconcile`
 * decide cuáles cuentan) y las tareas abiertas de canje y de revocación. Todo
 * en una transacción de lectura. No escribe nada.
 *
 * `pageSize` es para los tests: con páginas pequeñas se prueba el recorrido.
 */
export function readSnapshot(db: Db, governance: string, pageSize: number = PAGE): ReconcileSnapshot {
  const events = new EventStore(db);
  const audit = new AuditLog(db);
  const invites = new InviteStore(db, { audit });
  const revocations = new CredentialRevocations({ audit });
  const journal = new Journal(db);
  const size = Math.min(pageSize, INVITE_LIST_MAX, REVOCATION_LIST_MAX);

  db.exec("BEGIN");
  try {
    const sourceOf = (kind: (typeof CREDENTIAL_EVENT_KINDS)[number]): IndexedSource | undefined => {
      const source = events.source(governance, kind);
      if (source === undefined) return undefined;
      const count = events.gapCountTouching(source.id, 1, MAX_LEDGER);
      const gaps = events.gapsTouching(source.id, 1, MAX_LEDGER, count).map(({ fromLedger, toLedger, reason }) => ({ fromLedger, toLedger, reason }));
      return { startLedger: source.startLedger, lastLedger: source.lastLedger, gaps };
    };

    const chain = everything<StoredEvent, string | undefined>(
      undefined,
      size,
      (after, limit) => events.list({ kind: CREDENTIAL_EVENT_KINDS, after, throughLedger: MAX_LEDGER, limit }),
      (event) => event.id,
    )
      .filter((event) => event.contractId === governance)
      .map(
        (event): ChainCredential => ({
          side: event.kind === "credential_issued" ? "issued" : "revoked",
          ledger: event.ledger,
          txHash: event.txHash.toLowerCase(),
          territoryId: lower(event.territoryId),
          resident: text(record(event.payload)["resident"]),
        }),
      );

    // El Governance de cada canje está en su `invite.redeemed`; lo demás, en la invitación.
    const contractOf = new Map<number, string | null>();
    for (const event of everything(0, size, (after, limit) => audit.ofKind("invite.redeemed", { after, limit }), (e) => e.id)) {
      const id = inviteIdOf(event.subject);
      if (id !== undefined) contractOf.set(id, text(event.detail["contract"]));
    }
    const redemptions = everything(0, size, (after, limit) => invites.list({ status: "redeemed", after, limit }), (invite) => invite.id).map(
      (invite): CredentialRow => ({
        side: "issued",
        ledger: invite.ledger,
        txHash: lower(invite.txHash),
        territoryId: lower(invite.territoryId),
        resident: invite.residentAddress,
        contract: contractOf.get(invite.id) ?? null,
      }),
    );
    const revoked = everything(0, size, (after, limit) => revocations.listApplied({ after, limit }), (revocation) => revocation.auditId).map(
      (revocation): CredentialRow => ({
        side: "revoked",
        ledger: revocation.ledger,
        txHash: lower(revocation.txHash),
        territoryId: lower(revocation.territoryId),
        resident: revocation.resident,
        contract: revocation.contract,
      }),
    );

    // Las tareas abiertas de canje y de revocación de este Governance (o de antes de que la
    // tarea lo guardara), con los hashes de sus sobres.
    const counts = journal.counts();
    const open: Array<[JobState, number]> = [
      ["accepted", counts.accepted],
      ["in_flight", counts.inFlight],
      ["needs_review", counts.needsReview],
    ];
    const openJobs: OpenCredentialJob[] = [];
    for (const [state, limit] of open) {
      for (const job of journal.list({ state, limit })) {
        const redeem = job.kind === REDEEM_JOB_KIND;
        if (!redeem && job.kind !== REVOKE_CREDENTIAL_JOB_KIND) continue;
        const input = inputOf(job);
        const contract = text(input["contract"]);
        if (contract !== null && contract !== governance) continue;
        const inviteId = input["inviteId"];
        const territoryId = redeem ? (typeof inviteId === "number" ? (invites.get(inviteId)?.territoryId ?? null) : null) : text(input["territoryId"]);
        openJobs.push({
          side: redeem ? "issued" : "revoked",
          jobId: job.id,
          txHashes: journal.attempts(job.id).map((attempt) => attempt.txHash.toLowerCase()),
          territoryId: lower(territoryId),
          resident: text(redeem ? input["address"] : input["resident"]),
        });
      }
    }

    return {
      governance,
      sources: { issued: sourceOf("credential_issued"), revoked: sourceOf("credential_revoked") },
      events: chain,
      rows: [...redemptions, ...revoked],
      openJobs,
    };
  } finally {
    db.exec("ROLLBACK");
  }
}

// ─── El cruce ─────────────────────────────────────────────────────────────────

export interface ReconcileOptions {
  fromLedger?: number | undefined;
  toLedger?: number | undefined;
  /** Territorios con admin propio (64 caracteres hex): lo que sus eventos tengan suelto va aparte. */
  adminTerritories?: Iterable<string> | undefined;
}

export type Range = { fromLedger: number; toLedger: number };

const ROW_TYPE: Record<CredentialSide, RowType> = { issued: "redemption", revoked: "revocation" };
const EVENT_MISMATCH: Record<CredentialSide, MismatchType> = { issued: "issued_outside_redemption", revoked: "revoked_outside_relayer" };
const ROW_MISMATCH: Record<CredentialSide, MismatchType> = { issued: "redemption_without_event", revoked: "revocation_without_event" };

/**
 * El rango por defecto va de lo más antiguo que se conoce (el `start_ledger`
 * de las fuentes, el primer evento, la primera fila que cuenta) a lo más
 * reciente (lo último que leyó cualquiera de las dos fuentes, el último evento,
 * la última fila que cuenta): lo que la base sabe y el índice no cubre sale como
 * "sin cobertura", no se queda fuera sin decirlo. Si se da un extremo y el otro,
 * el de por defecto, quedara antes, se ajusta al dado.
 */
function rangeOf(snapshot: ReconcileSnapshot, counted: readonly CredentialRow[], options: ReconcileOptions): Range | null {
  const lows: number[] = [];
  const highs: number[] = [];
  for (const source of [snapshot.sources.issued, snapshot.sources.revoked]) {
    if (source === undefined) continue;
    lows.push(source.startLedger);
    if (source.lastLedger !== null) highs.push(source.lastLedger);
  }
  for (const item of [...snapshot.events, ...counted]) {
    if (item.ledger === null) continue;
    lows.push(item.ledger);
    highs.push(item.ledger);
  }
  const from = options.fromLedger ?? lows.reduce<number | undefined>((min, n) => (min === undefined || n < min ? n : min), undefined);
  const to = options.toLedger ?? highs.reduce<number | undefined>((max, n) => (max === undefined || n > max ? n : max), undefined);
  if (from === undefined && to === undefined) return null;
  if (options.fromLedger !== undefined && options.toLedger !== undefined && options.fromLedger > options.toLedger) {
    throw new RangeError(`El rango pedido está al revés: del ledger ${options.fromLedger} al ${options.toLedger}.`);
  }
  // Un extremo que falta, o el de por defecto que quedaría al otro lado del dado, se ajusta al otro.
  const fromLedger = from === undefined || (options.fromLedger === undefined && to !== undefined && from > to) ? (to as number) : from;
  const toLedger = to === undefined || to < fromLedger ? fromLedger : to;
  return { fromLedger, toLedger };
}

/**
 * Qué tramos de `range` no cubre la fuente: lo que cae antes de su
 * `start_ledger` o después de su `last_ledger`, y sus huecos. La usa también
 * `audit ttl-list` (src/audit/ttlList.ts).
 */
export function coverageOf(source: IndexedSource | undefined, range: Range | null): SourceCoverage {
  const startLedger = source?.startLedger ?? null;
  const lastLedger = source?.lastLedger ?? null;
  if (range === null) return { startLedger, lastLedger, gapCount: 0, uncovered: [] };
  const { fromLedger: from, toLedger: to } = range;
  if (source === undefined || source.lastLedger === null) {
    return { startLedger, lastLedger, gapCount: 0, uncovered: [{ fromLedger: from, toLedger: to, reason: source === undefined ? "no_source" : "not_read" }] };
  }
  const uncovered: UncoveredRange[] = [];
  if (from < source.startLedger) uncovered.push({ fromLedger: from, toLedger: Math.min(to, source.startLedger - 1), reason: "before_start" });
  const gaps = source.gaps.filter((gap) => gap.fromLedger <= to && gap.toLedger >= from);
  for (const gap of gaps) uncovered.push({ fromLedger: Math.max(gap.fromLedger, from), toLedger: Math.min(gap.toLedger, to), reason: gap.reason });
  if (to > source.lastLedger) uncovered.push({ fromLedger: Math.max(from, source.lastLedger + 1), toLedger: to, reason: "after_last" });
  uncovered.sort((a, b) => a.fromLedger - b.fromLedger || a.toLedger - b.toLedger);
  return { startLedger, lastLedger, gapCount: gaps.length, uncovered };
}

/** ¿Tiene la fuente ese ledger leído entero? */
function covers(source: IndexedSource | undefined, ledger: number): boolean {
  if (source === undefined || source.lastLedger === null) return false;
  if (ledger < source.startLedger || ledger > source.lastLedger) return false;
  return !source.gaps.some((gap) => gap.fromLedger <= ledger && ledger <= gap.toLedger);
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Por ledger (los que no lo tienen, al final), por tipo y por transacción: el mismo orden siempre. */
function byLedger(a: ReconcileItem, b: ReconcileItem): number {
  const ledger = (item: ReconcileItem): number => item.ledger ?? Number.MAX_SAFE_INTEGER;
  return ledger(a) - ledger(b) || compareText(a.type, b.type) || compareText(a.txHash ?? "", b.txHash ?? "");
}

const fieldsOf = (item: ChainCredential | CredentialRow): Omit<ReconcileItem, "type"> => ({
  territoryId: item.territoryId,
  resident: item.resident,
  txHash: item.txHash,
  ledger: item.ledger,
});

/** Cruza lo leído (`readSnapshot`) en el rango pedido y dice qué cuadra, qué no y qué no se puede afirmar. */
export function reconcile(snapshot: ReconcileSnapshot, options: ReconcileOptions = {}): ReconcileReport {
  const { governance } = snapshot;
  const admin = new Set([...(options.adminTerritories ?? [])].map((territory) => territory.toLowerCase()));
  // Las filas que cuentan: las de este Governance y las que no dicen ninguno (que van a "sin atribuir").
  const counted = snapshot.rows.filter((row) => row.contract === governance || row.contract === null);
  const range = rangeOf(snapshot, counted, options);
  const inRange = (ledger: number | null): boolean =>
    ledger === null || (range !== null && range.fromLedger <= ledger && ledger <= range.toLedger);

  const mismatches: Array<ReconcileItem<MismatchType>> = [];
  const uncovered: Array<ReconcileItem<RowType>> = [];
  const unattributed: UnattributedItem[] = [];
  const inFlight: InFlightItem[] = [];
  const territoryAdmin: Array<ReconcileItem<CredentialSide>> = [];
  const tally: Record<CredentialSide, { events: number; rows: number; matched: number }> = {
    issued: { events: 0, rows: 0, matched: 0 },
    revoked: { events: 0, rows: 0, matched: 0 },
  };

  for (const side of ["issued", "revoked"] as const) {
    const source = snapshot.sources[side];
    const events = snapshot.events.filter((event) => event.side === side);
    const rows = counted.filter((row) => row.side === side);
    const jobs = snapshot.openJobs.filter((job) => job.side === side);
    const sameCredential = (event: ChainCredential, row: CredentialRow): boolean =>
      row.territoryId === event.territoryId && row.resident === event.resident;

    const rowOf = new Map<ChainCredential, CredentialRow>();
    const used = new Set<CredentialRow>();
    const pair = (event: ChainCredential, row: CredentialRow | undefined): void => {
      if (row === undefined) return;
      used.add(row);
      rowOf.set(event, row);
    };

    // 1. Por la transacción, con las filas atribuidas y con las que no dicen Governance.
    const byHash = new Map<string, CredentialRow[]>();
    for (const row of rows) if (row.txHash !== null) byHash.set(row.txHash, [...(byHash.get(row.txHash) ?? []), row]);
    for (const event of events) pair(event, byHash.get(event.txHash)?.find((row) => !used.has(row) && sameCredential(event, row)));

    // 2. Lo que lleva el hash de un sobre de una tarea abierta: en curso.
    const jobOfHash = new Map<string, OpenCredentialJob>();
    for (const job of jobs) for (const hash of job.txHashes) jobOfHash.set(hash, job);
    const eventOfJob = new Map<OpenCredentialJob, ChainCredential>();
    for (const event of events) {
      const job = jobOfHash.get(event.txHash);
      if (!rowOf.has(event) && job !== undefined && !eventOfJob.has(job)) eventOfJob.set(job, event);
    }
    const running = new Set(eventOfJob.values());

    // 3. Por territorio y residente, uno a uno en orden de ledger: solo filas atribuidas, del mismo ledger o sin él.
    const free = rows
      .filter((row) => row.contract === governance && !used.has(row))
      .sort((a, b) => (a.ledger ?? Number.MAX_SAFE_INTEGER) - (b.ledger ?? Number.MAX_SAFE_INTEGER));
    for (const event of events) {
      if (rowOf.has(event) || running.has(event)) continue;
      pair(event, free.find((row) => !used.has(row) && sameCredential(event, row) && (row.ledger === null || row.ledger === event.ledger)));
    }

    for (const event of events.filter((e) => inRange(e.ledger))) {
      tally[side].events += 1;
      const row = rowOf.get(event);
      if (row !== undefined) {
        // Un evento que se llevó una fila sin atribuir no cuadra: la fila sale aparte.
        if (row.contract === governance) tally[side].matched += 1;
      } else if (!running.has(event)) {
        if (event.territoryId !== null && admin.has(event.territoryId)) territoryAdmin.push({ type: side, ...fieldsOf(event) });
        else mismatches.push({ type: EVENT_MISMATCH[side], ...fieldsOf(event) });
      }
    }

    for (const row of rows.filter((r) => inRange(r.ledger))) {
      if (row.contract === null) unattributed.push({ type: ROW_TYPE[side], ...fieldsOf(row), eventFound: used.has(row) });
      else {
        tally[side].rows += 1;
        if (used.has(row)) continue;
        if (row.ledger !== null && covers(source, row.ledger)) mismatches.push({ type: ROW_MISMATCH[side], ...fieldsOf(row) });
        else uncovered.push({ type: ROW_TYPE[side], ...fieldsOf(row) });
      }
    }

    for (const job of jobs) {
      const event = eventOfJob.get(job);
      if (event !== undefined && !inRange(event.ledger)) continue;
      inFlight.push({
        type: ROW_TYPE[side],
        jobId: job.jobId,
        territoryId: event?.territoryId ?? job.territoryId,
        resident: event?.resident ?? job.resident,
        txHash: event?.txHash ?? job.txHashes.at(-1) ?? null,
        ledger: event?.ledger ?? null,
      });
    }
  }

  for (const list of [mismatches, uncovered, unattributed, inFlight, territoryAdmin]) list.sort(byLedger);
  const coverage = {
    complete: false,
    issued: coverageOf(snapshot.sources.issued, range),
    revoked: coverageOf(snapshot.sources.revoked, range),
  };
  coverage.complete = range !== null && coverage.issued.uncovered.length === 0 && coverage.revoked.uncovered.length === 0;
  const unsure = !coverage.complete || uncovered.length > 0 || unattributed.length > 0 || inFlight.length > 0;
  const exitCode = mismatches.length > 0 ? RECONCILE_EXIT.mismatches : unsure ? RECONCILE_EXIT.incomplete : RECONCILE_EXIT.ok;

  return {
    ok: exitCode === RECONCILE_EXIT.ok,
    exitCode,
    governance,
    range,
    coverage,
    counts: {
      issued: { events: tally.issued.events, redemptions: tally.issued.rows, matched: tally.issued.matched },
      revoked: { events: tally.revoked.events, revocations: tally.revoked.rows, matched: tally.revoked.matched },
      mismatches: mismatches.length,
      uncovered: uncovered.length,
      unattributed: unattributed.length,
      inFlight: inFlight.length,
      territoryAdmin: territoryAdmin.length,
      otherContract: snapshot.rows.filter((row) => row.contract !== null && row.contract !== governance && inRange(row.ledger)).length,
    },
    mismatches,
    uncovered,
    unattributed,
    inFlight,
    territoryAdmin,
  };
}
