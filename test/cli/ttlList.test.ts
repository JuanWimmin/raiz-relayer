/**
 * `raiz-relayer audit ttl-list`: la lista de las credenciales vivas del
 * Governance del despliegue, según el índice de eventos, en el formato que lee
 * la CLI de TTL del monorepo (`raiz-ttl-list/1`, tools/ttl/src/lists.ts).
 *
 * Todo sobre un archivo de base de datos creado por las migraciones, sin red,
 * como test/cli/reconcile.test.ts: los eventos entran por el indexador de
 * verdad y sus decodificadores, leyendo de un RPC de mentira que los entrega
 * con la forma exacta de los vectores de los contratos.
 *
 * Una credencial está viva si el último evento de su residente en ese
 * Governance es `credential_issued`. Quién la emitió no importa: el evento no
 * lo dice, y las del admin de un territorio también viven en la cadena.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { credentialList } from "../../src/audit/ttlList.js";
import { type CliIo, USAGE, runCli } from "../../src/cli/run.js";
import { renderTtlListNotes } from "../../src/cli/ttlList.js";
import { migrate } from "../../src/db/migrate.js";
import { MIGRATIONS } from "../../src/db/migrations/index.js";
import { openDatabase } from "../../src/db/open.js";
import { EventIndexer } from "../../src/events/indexer.js";
import { type EventSourceSpec, eventSourcesV2For } from "../../src/events/sources.js";
import { REDEEM_JOB_KIND } from "../../src/invites/store.js";
import { encodePayload } from "../../src/journal/store.js";
import { type RelayerState, sqliteState } from "../../src/state.js";
import { freshAddr } from "../helpers/app.js";
import { newContract, writeDeployments } from "../helpers/deployments.js";
import { FakeEventsRpc, envelope, recordingLogger, txHashOf } from "../helpers/events.js";
import { issueCodes, operatorKey } from "../helpers/operator.js";
import { closing, tmpDir } from "../helpers/tmp.js";
import { EVENTS, addr, deploymentWithVectorContracts } from "../helpers/vectors.js";

type CredentialKind = "credential_issued" | "credential_revoked";

/** El Governance de los vectores: el del despliegue de estos tests. */
const GOVERNANCE = addr("governance");
const TERRITORY = EVENTS.territory.id;
const OTHER_TERRITORY = "7e".repeat(32);
const START = 1_000;
const HOUR = 3_600_000;

const b64 = (value: xdr.ScVal): string => value.toXDR("base64");

/** Los temas y los datos de un evento de credencial, con la forma de los vectores (la comprueba test/cli/reconcile.test.ts). */
function credentialParts(kind: CredentialKind, resident: string, territory = TERRITORY): { topic: string[]; value: string } {
  const topic = [xdr.ScVal.scvSymbol(kind), xdr.ScVal.scvBytes(Buffer.from(territory, "hex")), new Address(resident).toScVal()].map(b64);
  const issuedAt = xdr.ScVal.scvU64(xdr.Uint64.fromString("1800000000"));
  return { topic, value: b64(xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("issued_at"), val: issuedAt })])) };
}

interface Scene {
  file: string;
  env: NodeJS.ProcessEnv;
  state: RelayerState;
  rpc: FakeEventsRpc;
  /** Un evento de credencial de ese Governance (por defecto, el del despliegue) en ese ledger. */
  push(kind: CredentialKind, resident: string, ledger: number, opts?: { tx?: number; territory?: string; contract?: string }): void;
  /** Una pasada del indexador por las fuentes de credenciales del Governance. */
  index(): Promise<void>;
}

/** Una base migrada, el despliegue de los vectores y un indexador de las credenciales de su Governance, desde el ledger START. */
function scene(opts: { latest?: number; kinds?: readonly CredentialKind[] } = {}): Scene {
  const file = join(tmpDir(), "relayer.db");
  const db = closing(openDatabase(file));
  migrate(db);
  const state = sqliteState(db);
  state.operatorKeys.sync([operatorKey()]);
  const env = { DATABASE_PATH: file, DEPLOYMENTS_FILE: writeDeployments(deploymentWithVectorContracts().json) };
  const rpc = new FakeEventsRpc({ oldest: START, latest: opts.latest ?? 5_000 });
  const kinds = opts.kinds ?? ["credential_issued", "credential_revoked"];
  const indexer = new EventIndexer({ rpc, store: state.events, sources: credentialSources(GOVERNANCE, kinds), startLedger: START, logger: recordingLogger().logger });
  return {
    file,
    env,
    state,
    rpc,
    push(kind, resident, ledger, o = {}) {
      const { topic, value } = credentialParts(kind, resident, o.territory);
      rpc.chain.push(envelope({ ledger, tx: o.tx ?? 1 }, o.contract ?? GOVERNANCE, topic, value));
    },
    async index() {
      const reports = await indexer.tick();
      expect(reports.map((report) => report.outcome)).toEqual(kinds.map(() => "caught-up"));
    },
  };
}

/** Las fuentes de credenciales de ese Governance. */
function credentialSources(governance: string, kinds: readonly CredentialKind[] = ["credential_issued", "credential_revoked"]): EventSourceSpec[] {
  return eventSourcesV2For({ pool: addr("pool"), treasury: addr("treasury"), governance }).filter(
    (source) => source.contractId === governance && (kinds as readonly string[]).includes(source.kind),
  );
}

/** Un canje aplicado en la base, contra el Governance del despliegue, como lo deja la ruta. */
function redeemedInDb(state: RelayerState, resident: string, ledger: number): void {
  const {
    ids: [inviteId],
  } = issueCodes(state, 1, { territoryId: TERRITORY });
  const jobId = state.atomic(() => {
    const id = state.journal.accept({
      kind: REDEEM_JOB_KIND,
      scope: REDEEM_JOB_KIND,
      idempotencyKey: `${inviteId}:${resident}`,
      requestHash: "h",
      payload: encodePayload({ inviteId, address: resident, contract: GOVERNANCE }),
      ttlMs: HOUR,
    });
    state.invites.reserve(inviteId as number, id, resident);
    return id;
  });
  state.journal.succeed(jobId, { txHash: txHashOf(ledger, 9), ledger });
}

function cli(args: string[], env: NodeJS.ProcessEnv): { code: number; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { env, out: (line) => out.push(line), err: (line) => err.push(line) };
  return { code: runCli(args, io), out, err };
}

interface TtlList {
  schema: string;
  list: string;
  contract: string;
  variant: string;
  ledger: number;
  items: string[][];
}

/** La orden: su código de salida, la lista que sacó por la salida estándar y lo que dijo por la de errores. */
function ttlList(env: NodeJS.ProcessEnv, ...args: string[]): { code: number; list: TtlList; err: string } {
  const r = cli(["audit", "ttl-list", ...args], env);
  return { code: r.code, list: JSON.parse(r.out.join("\n")) as TtlList, err: r.err.join("\n") };
}

const sorted = (...addresses: string[]): string[][] => [...addresses].sort().map((a) => [a]);

/**
 * Las comprobaciones de forma de `readList` (tools/ttl/src/lists.ts) y las que
 * hace al enumerar la clase (tools/ttl/src/survey.ts): contrato y variante de
 * la clase, un valor por argumento, cada uno una dirección `G…` o `C…`, y sin
 * repetidos. Devuelve los problemas, en el orden en que esa CLI los vería.
 */
function ttlListProblems(raw: unknown, expected: { list: string; contract: string; variant: string }): string[] {
  const problems: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return ["no es un objeto JSON"];
  const o = raw as Record<string, unknown>;
  for (const key of Object.keys(o)) if (!["schema", "list", "contract", "variant", "ledger", "items"].includes(key)) problems.push(`${key}: campo desconocido`);
  if (o["schema"] !== "raiz-ttl-list/1") problems.push("no es del esquema raiz-ttl-list/1");
  if (o["list"] !== expected.list) problems.push(`dice ser la lista ${JSON.stringify(o["list"])}`);
  const ledger = o["ledger"];
  if (ledger !== undefined && (typeof ledger !== "number" || !Number.isSafeInteger(ledger) || ledger < 1)) problems.push("ledger tiene que ser un número de ledger");
  if (!Array.isArray(o["items"])) return [...problems, "items falta o no es una lista"];
  const items = o["items"] as unknown[];
  items.forEach((item, i) => {
    if (!Array.isArray(item) || !item.every((v) => typeof v === "string")) problems.push(`items[${i}] tiene que ser una lista de textos, uno por argumento`);
  });
  for (const field of ["contract", "variant"]) if (typeof o[field] !== "string" || o[field] === "") problems.push(`${field} falta o no es un texto`);
  if (problems.length > 0) return problems;
  // Al enumerar, contra la clase del manifiesto (Governance.Credential, un argumento Address).
  if (o["contract"] !== expected.contract) problems.push(`es del contrato ${String(o["contract"])}`);
  if (o["variant"] !== expected.variant) problems.push(`es de la clase ${String(o["variant"])}`);
  const seen = new Set<string>();
  (items as string[][]).forEach((item, i) => {
    if (item.length !== 1) problems.push(`items[${i}]: lleva ${item.length} valores`);
    for (const value of item) if (!StrKey.isValidEd25519PublicKey(value) && !StrKey.isValidContract(value)) problems.push(`items[${i}]: "${value}" no es una dirección`);
    const text = item.join(", ");
    if (seen.has(text)) problems.push(`items[${i}]: repite ${text}`);
    seen.add(text);
  });
  return problems;
}

describe("raiz-relayer audit ttl-list", () => {
  it("emitidas: sale la lista de las credenciales vivas, ordenada, hasta lo que leyó el índice, y sale con 0; quién la emitió no importa", async () => {
    const s = scene();
    const [a, b, c] = [freshAddr(), freshAddr(), freshAddr()];
    s.push("credential_issued", a, 1_100);
    s.push("credential_issued", b, 1_200, { territory: OTHER_TERRITORY });
    // Una emitida por el relayer, con su canje en la base, y otra sin canje (la del admin de un territorio, por ejemplo).
    s.push("credential_issued", c, 1_300);
    redeemedInDb(s.state, c, 1_300);
    await s.index();
    const head = s.state.audit.head();

    const r = cli(["audit", "ttl-list"], s.env);
    expect(r.code).toBe(0);
    const list = JSON.parse(r.out.join("\n")) as TtlList;
    expect(list).toEqual({ schema: "raiz-ttl-list/1", list: "credentials", contract: GOVERNANCE, variant: "Credential", ledger: 5_000, items: sorted(a, b, c) });
    // Los campos, en el orden del formato.
    expect(Object.keys(list)).toEqual(["schema", "list", "contract", "variant", "ledger", "items"]);
    const err = r.err.join("\n");
    expect(err).toContain(`Credenciales vivas del Governance ${GOVERNANCE}: 3`);
    expect(err).toContain("del ledger 1000 al 5000");
    expect(err).toContain("--from-ledger");
    // Solo lectura: no escribió nada.
    expect(s.state.audit.head()).toEqual(head);
  });

  it("revocadas: una credencial cuyo último evento es `credential_revoked` no está en la lista", async () => {
    const s = scene();
    const [a, b] = [freshAddr(), freshAddr()];
    s.push("credential_issued", a, 1_100);
    s.push("credential_issued", b, 1_200);
    s.push("credential_revoked", a, 1_300);
    await s.index();
    const { code, list } = ttlList(s.env);
    expect(code).toBe(0);
    expect(list.items).toEqual([[b]]);
  });

  it("revocada y vuelta a emitir: cuenta el último evento del residente, también dentro del mismo ledger, en otro territorio o revocada otra vez", async () => {
    const s = scene();
    const [a, b, c] = [freshAddr(), freshAddr(), freshAddr()];
    s.push("credential_issued", a, 1_100);
    s.push("credential_revoked", a, 1_200);
    s.push("credential_issued", a, 1_300, { territory: OTHER_TERRITORY });
    // Revocada y vuelta a emitir en el mismo ledger, en dos transacciones.
    s.push("credential_issued", b, 1_400, { tx: 1 });
    s.push("credential_revoked", b, 1_500, { tx: 1 });
    s.push("credential_issued", b, 1_500, { tx: 2 });
    // Emitida, revocada, emitida y revocada otra vez.
    s.push("credential_issued", c, 1_600);
    s.push("credential_revoked", c, 1_700);
    s.push("credential_issued", c, 1_800);
    s.push("credential_revoked", c, 1_900);
    await s.index();
    const { code, list } = ttlList(s.env);
    expect(code).toBe(0);
    expect(list.items).toEqual(sorted(a, b));
  });

  it("de otro Governance: lo que indexó otro contrato no entra, ni sus revocaciones quitan una credencial de este", async () => {
    const s = scene();
    const [a, b] = [freshAddr(), freshAddr()];
    const previous = newContract();
    const other = new EventIndexer({ rpc: s.rpc, store: s.state.events, sources: credentialSources(previous), startLedger: START, logger: recordingLogger().logger });
    s.push("credential_issued", a, 1_100);
    s.push("credential_issued", b, 1_200, { contract: previous });
    s.push("credential_revoked", a, 1_300, { contract: previous });
    await other.tick();
    await s.index();
    expect(s.state.events.sources().map((source) => source.contractId)).toContain(previous);

    const { code, list } = ttlList(s.env);
    expect(code).toBe(0);
    expect(list.contract).toBe(GOVERNANCE);
    expect(list.items).toEqual([[a]]);
  });

  it("con hueco: la lista sale igual, el aviso dice qué tramo no cubre el índice y por qué, y sale con 3", async () => {
    const s = scene({ latest: 2_000 });
    const [a, b, c] = [freshAddr(), freshAddr(), freshAddr()];
    s.push("credential_issued", a, 1_100);
    // Un evento con el tema de la fuente y otra forma: el índice no lo guarda y anota el ledger como hueco.
    const broken = credentialParts("credential_issued", b);
    s.rpc.chain.push(envelope({ ledger: 1_900, tx: 1 }, GOVERNANCE, broken.topic.slice(0, 2), broken.value));
    await s.index();
    // El relayer estuvo parado más que la retención del RPC: lo que pasó entretanto ya no se puede leer.
    s.push("credential_issued", c, 2_300);
    s.rpc.oldest = 2_500;
    s.rpc.latest = 5_000;
    await s.index();

    const r = cli(["audit", "ttl-list"], s.env);
    expect(r.code).toBe(3);
    const list = JSON.parse(r.out.join("\n")) as TtlList;
    expect(list).toMatchObject({ ledger: 5_000, items: [[a]] });
    const err = r.err.join("\n");
    expect(err).toContain("puede estar incompleta");
    expect(err).toContain("credential_issued sin cobertura: 1900 a 1900 (un evento que no se pudo decodificar)");
    expect(err).toContain("credential_issued sin cobertura: 2001 a 2619 (retención del RPC)");
    expect(err).toContain("credential_revoked sin cobertura: 2001 a 2619 (retención del RPC)");
  });

  it("vacía: con el índice al día y sin ninguna credencial, la lista sale sin elementos y sale con 0", async () => {
    const s = scene();
    await s.index();
    const r = cli(["audit", "ttl-list"], s.env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out.join("\n"))).toEqual({ schema: "raiz-ttl-list/1", list: "credentials", contract: GOVERNANCE, variant: "Credential", ledger: 5_000, items: [] });
    expect(r.err.join("\n")).toContain(`Credenciales vivas del Governance ${GOVERNANCE}: 0`);
  });

  it("la salida pasa las comprobaciones de forma que hace la CLI de TTL al leer la lista y al enumerar la clase", async () => {
    const s = scene();
    const residents = [freshAddr(), freshAddr(), freshAddr(), freshAddr()];
    residents.forEach((resident, i) => s.push("credential_issued", resident, 1_100 + i));
    s.push("credential_revoked", residents[1] as string, 1_200);
    s.push("credential_issued", residents[1] as string, 1_300);
    await s.index();
    const r = cli(["audit", "ttl-list"], s.env);
    expect(r.code).toBe(0);
    const raw = JSON.parse(r.out.join("\n")) as unknown;
    expect(ttlListProblems(raw, { list: "credentials", contract: GOVERNANCE, variant: "Credential" })).toEqual([]);
    expect((raw as TtlList).items).toHaveLength(4);
    // Y esas comprobaciones sí ven una lista mal formada.
    const bad = { ...(raw as TtlList), extra: 1, ledger: 0, items: [["no-es-una-direccion"], (raw as TtlList).items[0], (raw as TtlList).items[0]] };
    expect(ttlListProblems(bad, { list: "credentials", contract: GOVERNANCE, variant: "Credential" })).toEqual([
      "extra: campo desconocido",
      "ledger tiene que ser un número de ledger",
    ]);
    const repeated = { ...(raw as TtlList), items: [["no-es-una-direccion"], (raw as TtlList).items[0], (raw as TtlList).items[0]] };
    expect(ttlListProblems(repeated, { list: "credentials", contract: newContract(), variant: "Credential" })).toEqual([
      expect.stringContaining("es del contrato"),
      'items[0]: "no-es-una-direccion" no es una dirección',
      expect.stringContaining("items[2]: repite"),
    ]);
  });

  it("si el índice empezó tarde, la lista puede estar incompleta: lo dice un canje de la base anterior al índice, o `--from-ledger` con el ledger del despliegue", async () => {
    const s = scene();
    const a = freshAddr();
    s.push("credential_issued", a, 1_100);
    await s.index();
    expect(ttlList(s.env, "--from-ledger", String(START)).code).toBe(0);

    const early = ttlList(s.env, "--from-ledger", "500");
    expect(early.code).toBe(3);
    expect(early.list.items).toEqual([[a]]);
    expect(early.err).toContain("credential_issued sin cobertura: 500 a 999 (antes de que empezara el índice)");
    expect(early.err).toContain("credential_revoked sin cobertura: 500 a 999 (antes de que empezara el índice)");
    expect(early.err).not.toContain("Sin --from-ledger");

    // Un canje de este Governance hecho antes de que el índice empezara: sin --from-ledger, la orden lo ve.
    redeemedInDb(s.state, freshAddr(), 800);
    const late = ttlList(s.env);
    expect(late.code).toBe(3);
    expect(late.err).toContain("credential_issued sin cobertura: 800 a 999 (antes de que empezara el índice)");
  });

  it("sin la fuente de las revocaciones, o sin nada leído en ella, la lista sale con lo emitido y sale con 3", async () => {
    const s = scene({ kinds: ["credential_issued"] });
    const a = freshAddr();
    s.push("credential_issued", a, 1_100);
    await s.index();
    const missing = ttlList(s.env);
    expect(missing.code).toBe(3);
    expect(missing.list).toMatchObject({ ledger: 5_000, items: [[a]] });
    expect(missing.err).toContain("credential_revoked sin cobertura: 1000 a 5000 (el índice no tiene esta fuente de este Governance)");

    const [revoked] = credentialSources(GOVERNANCE, ["credential_revoked"]);
    s.state.events.createSource(revoked as EventSourceSpec, START);
    const unread = ttlList(s.env);
    expect(unread.code).toBe(3);
    expect(unread.err).toContain("credential_revoked sin cobertura: 1000 a 5000 (la fuente todavía no ha leído ningún ledger)");
  });

  it("la lista llega hasta donde leyeron las dos fuentes: lo que una leyó más allá queda para la próxima", async () => {
    const s = scene();
    const [a, b] = [freshAddr(), freshAddr()];
    s.push("credential_issued", a, 1_100);
    await s.index();
    // Solo las emisiones avanzan, hasta el ledger 6000.
    s.push("credential_issued", b, 5_500);
    s.rpc.latest = 6_000;
    const issuedOnly = new EventIndexer({
      rpc: s.rpc,
      store: s.state.events,
      sources: credentialSources(GOVERNANCE, ["credential_issued"]),
      startLedger: START,
      logger: recordingLogger().logger,
    });
    await issuedOnly.tick();
    const { code, list } = ttlList(s.env);
    expect(code).toBe(0);
    expect(list).toMatchObject({ ledger: 5_000, items: [[a]] });
  });

  it("si no puede dar ninguna lista, no saca nada por la salida estándar y sale con 4: sin índice, sin nada leído, o con --from-ledger después de lo leído", async () => {
    const none = scene();
    const r = cli(["audit", "ttl-list"], none.env);
    expect(r.code).toBe(4);
    expect(r.out).toEqual([]);
    expect(r.err.join("\n")).toContain("el índice no tiene las credenciales emitidas del Governance");

    const [issued] = credentialSources(GOVERNANCE, ["credential_issued"]);
    none.state.events.createSource(issued as EventSourceSpec, START);
    const unread = cli(["audit", "ttl-list"], none.env);
    expect(unread.code).toBe(4);
    expect(unread.out).toEqual([]);
    expect(unread.err.join("\n")).toContain("todavía no ha leído ningún ledger");

    const s = scene();
    await s.index();
    const ahead = cli(["audit", "ttl-list", "--from-ledger", "5001"], s.env);
    expect(ahead.code).toBe(4);
    expect(ahead.out).toEqual([]);
    expect(ahead.err.join("\n")).toContain("solo ha leído hasta el ledger 5000");
  });

  it("si no puede leer, sale con 4 y dice por qué: un despliegue de v1, un archivo de despliegue que no se lee, una base que no existe o que no está al día", () => {
    const s = scene();
    const v1 = cli(["audit", "ttl-list"], { ...s.env, DEPLOYMENTS_FILE: "config/deployments.testnet.json" });
    expect(v1.code).toBe(4);
    expect(v1.out).toEqual([]);
    expect(v1.err.join("\n")).toContain("esquema 1");

    const dir = tmpDir();
    const broken = join(dir, "roto.json");
    writeFileSync(broken, "{ no es json");
    for (const file of [broken, join(dir, "no-existe.json")]) {
      const r = cli(["audit", "ttl-list"], { ...s.env, DEPLOYMENTS_FILE: file });
      expect(r.code, file).toBe(4);
      expect(r.out).toEqual([]);
      expect(r.err.join("\n")).toContain("DEPLOYMENTS_FILE");
    }

    const missing = cli(["audit", "ttl-list"], { ...s.env, DATABASE_PATH: join(dir, "no-existe.db") });
    expect(missing.code).toBe(4);
    expect(missing.out).toEqual([]);
    expect(missing.err.join("\n")).toMatch(/Error \[[A-Z_]+\]/);

    const old = join(dir, "vieja.db");
    const db = openDatabase(old);
    migrate(db, { migrations: MIGRATIONS.slice(0, -1) });
    db.close();
    const behind = cli(["audit", "ttl-list"], { ...s.env, DATABASE_PATH: old });
    expect(behind.code).toBe(4);
    expect(behind.out).toEqual([]);
    expect(behind.err.join("\n")).toMatch(/Error \[[A-Z_]+\]/);
  });

  it("uso incorrecto: sale con 2 y lo explica", () => {
    const s = scene();
    const cases: Array<[string[], string]> = [
      [["--from-ledger", "0"], "--from-ledger debe ser un número de ledger"],
      [["--from-ledger", "abc"], "--from-ledger debe ser un número de ledger"],
      [["sobra"], "audit ttl-list no recibe argumentos."],
      [["--to-ledger", "5"], "la opción --to-ledger no va con audit ttl-list."],
      [["--json"], "la opción --json no va con audit ttl-list."],
    ];
    for (const [args, message] of cases) {
      const r = cli(["audit", "ttl-list", ...args], s.env);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.out).toEqual([]);
      expect(r.err[0], args.join(" ")).toContain(message);
    }
  });

  it("un evento sin un residente que sea una dirección no entra, y la lista sale como incompleta", () => {
    const a = freshAddr();
    const source = { startLedger: START, lastLedger: 5_000, gaps: [] };
    const event = (resident: string | null, ledger: number) => ({ side: "issued" as const, ledger, txHash: txHashOf(ledger, 1), territoryId: TERRITORY, resident });
    const result = credentialList({
      governance: GOVERNANCE,
      sources: { issued: source, revoked: source },
      events: [event(a, 1_100), event(null, 1_200), event("no-es-una-direccion", 1_300)],
      rows: [],
      openJobs: [],
    });
    expect(result).toMatchObject({ exitCode: 3, unreadable: 2, list: { items: [[a]] } });
    expect(renderTtlListNotes(result)).toContain("  2 eventos sin un residente que sea una dirección: no entran en la lista.");
  });

  it("la ayuda incluye la orden y su opción", () => {
    expect(USAGE).toContain("raiz-relayer audit ttl-list");
    expect(USAGE).toContain("raiz-ttl-list/1");
  });
});
