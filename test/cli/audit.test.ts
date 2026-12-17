/**
 * `raiz-relayer audit verify|tail`, y lo que `jobs settle` deja en la
 * auditoría y en las invitaciones. Todo sobre un archivo de base de datos, sin
 * red: son las órdenes que corre quien tiene acceso a la máquina del relayer.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AuditEvent } from "../../src/audit/log.js";
import { type CliIo, runCli } from "../../src/cli/run.js";
import { type Migration, inspectSchema, migrate } from "../../src/db/migrate.js";
import { MIGRATIONS } from "../../src/db/migrations/index.js";
import { openDatabase } from "../../src/db/open.js";
import { generateInviteCode, hashInviteCode } from "../../src/invites/code.js";
import { REDEEM_JOB_KIND } from "../../src/invites/store.js";
import { encodePayload } from "../../src/journal/store.js";
import { type RelayerState, sqliteState } from "../../src/state.js";
import { BARRIO, freshAddr } from "../helpers/app.js";
import { KEY_ID, operatorKey } from "../helpers/operator.js";
import { closing, tmpDir } from "../helpers/tmp.js";

const T0 = Date.UTC(2026, 11, 9, 15, 0, 0);
const ISO_T0 = new Date(T0).toISOString();
const DAY = 86_400_000;
const HASH = "cf".repeat(32);

const next: Migration = { version: MIGRATIONS.length + 1, name: "de_prueba", sql: "CREATE TABLE notas (id INTEGER PRIMARY KEY) STRICT;" };

function cli(args: string[], env: NodeJS.ProcessEnv = {}, migrations?: readonly Migration[]): { code: number; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { env, out: (line) => out.push(line), err: (line) => err.push(line), now: () => T0 + 60_000, migrations };
  return { code: runCli(args, io), out, err };
}

/** Una base en un archivo, con lo que `prepare` escriba en ella. Queda cerrada: el CLI la abre por su cuenta. */
function database<T>(prepare: (state: RelayerState) => T): { file: string; env: NodeJS.ProcessEnv; made: T } {
  const file = join(tmpDir(), "relayer.db");
  const db = openDatabase(file);
  try {
    migrate(db, { now: () => T0 });
    return { file, env: { DATABASE_PATH: file }, made: prepare(sqliteState(db, { now: () => T0 })) };
  } finally {
    db.close();
  }
}

/** Lo que hay en el archivo ahora. */
function onDisk<T>(file: string, read: (state: RelayerState) => T): T {
  const db = openDatabase(file, { readOnly: true });
  try {
    return read(sqliteState(db));
  } finally {
    db.close();
  }
}

/** Alta de una llave, un lote de dos códigos y una revocación: tres eventos. */
const threeEvents = (state: RelayerState): { batchId: string } => {
  state.operatorKeys.sync([operatorKey()]);
  const issued = state.invites.issue({
    issuerKeyId: KEY_ID,
    territoryId: BARRIO,
    expiresAt: T0 + DAY,
    codeHashes: [hashInviteCode(generateInviteCode()), hashInviteCode(generateInviteCode())],
    requestId: "req-7",
  });
  state.invites.revoke({ ids: [2] }, { keyId: KEY_ID });
  return issued;
};

/** Escribe en la tabla de auditoría como lo haría quien tiene el archivo: quitando antes el trigger que lo impide. */
function tamper(file: string, trigger: string, sql: string): void {
  const db = openDatabase(file);
  try {
    db.exec(`DROP TRIGGER ${trigger}`);
    db.exec(sql);
  } finally {
    db.close();
  }
}

/** Planta una fila con ese id: un INSERT corriente, de los que la tabla admite sin quitar ningún trigger. */
function plant(file: string, id: number | bigint): void {
  const db = openDatabase(file);
  try {
    db.prepare(
      "INSERT INTO audit_events (id, at, kind, actor, detail, prev_hash, hash) VALUES (?, ?, 'invites.revoked', ?, '{}', zeroblob(32), zeroblob(32))",
    ).run([id, T0 - 30 * DAY, `operator:${KEY_ID}`]);
  } finally {
    db.close();
  }
}

describe("raiz-relayer audit verify", () => {
  it("[TM-INV-08] con la cadena íntegra sale con 0 y da el punto de control para guardar fuera", () => {
    const { file, env } = database(threeEvents);
    const head = onDisk(file, (state) => state.audit.head());
    expect(head.count).toBe(3);

    expect(cli(["audit", "verify"], env)).toEqual({
      code: 0,
      out: [
        "Auditoría íntegra: 3 eventos, cada uno encadenado con el anterior.",
        `  Punto de control de ahora: 3:${head.head}`,
        "  Sin --checkpoint esto no detecta una cadena recortada o reescrita entera: para eso hace falta un punto de control guardado fuera.",
      ],
      err: [],
    });

    // Con un punto de control anterior (lo que publicó /v1/health cuando había dos eventos).
    const second = onDisk(file, (state) => state.audit.tail(3)[1]);
    const checkpoint = `2:${second?.hash.toUpperCase()}`;
    expect(cli(["audit", "verify", "--checkpoint", checkpoint, "--db", file])).toEqual({
      code: 0,
      out: [
        "Auditoría íntegra: 3 eventos, cada uno encadenado con el anterior.",
        `  El punto de control 2:${second?.hash} sigue en la cadena.`,
        `  Punto de control de ahora: 3:${head.head}`,
      ],
      err: [],
    });

    // Una base sin eventos.
    const empty = database(() => undefined);
    expect(cli(["audit", "verify"], empty.env)).toEqual({ code: 0, out: ["La auditoría no tiene eventos."], err: [] });
    const one = database((state) => state.operatorKeys.sync([operatorKey()]));
    expect(cli(["audit", "verify"], one.env).out[0]).toBe("Auditoría íntegra: 1 evento, cada uno encadenado con el anterior.");
  });

  it("[TM-INV-08] una fila alterada o quitada de en medio rompe la verificación: sale con 1 y dice en qué evento", () => {
    const altered = database(threeEvents);
    tamper(altered.file, "audit_events_no_update", "UPDATE audit_events SET actor = 'operator:otra' WHERE id = 2");
    expect(cli(["audit", "verify"], altered.env)).toEqual({
      code: 1,
      out: [],
      err: ["Error: la auditoría NO cuadra. Evento #2: su contenido no corresponde a su hash.", "  Eventos que sí cuadran, desde el primero: 1."],
    });

    const detail = database(threeEvents);
    tamper(detail.file, "audit_events_no_update", `UPDATE audit_events SET detail = replace(detail, '"count":2', '"count":9') WHERE id = 2`);
    expect(cli(["audit", "verify"], detail.env).err[0]).toBe("Error: la auditoría NO cuadra. Evento #2: su contenido no corresponde a su hash.");

    const removed = database(threeEvents);
    tamper(removed.file, "audit_events_no_delete", "DELETE FROM audit_events WHERE id = 2");
    expect(cli(["audit", "verify"], removed.env)).toEqual({
      code: 1,
      out: [],
      err: [
        "Error: la auditoría NO cuadra. Evento #3: después del evento 1 viene el 3: falta al menos una fila.",
        "  Eventos que sí cuadran, desde el primero: 1.",
      ],
    });
  });

  it("[TM-INV-08] una cadena recortada por el final o reescrita entera solo se nota contra un punto de control guardado fuera", () => {
    const { file, env } = database(threeEvents);
    const saved = onDisk(file, (state) => state.audit.head());
    const checkpoint = `${saved.count}:${saved.head}`;

    // Recortada: se quita el último evento. La cadena que queda es coherente consigo misma.
    tamper(file, "audit_events_no_delete", "DELETE FROM audit_events WHERE id = 3");
    expect(cli(["audit", "verify"], env).code).toBe(0);
    expect(cli(["audit", "verify", "--checkpoint", checkpoint], env)).toEqual({
      code: 1,
      out: [],
      err: [
        "Error: la auditoría NO cuadra con el punto de control: el punto de control dice que había 3 eventos y ahora hay 2: la cadena fue recortada.",
        "  Eventos que sí cuadran, desde el primero: 2.",
      ],
    });

    // Reescrita: otra historia entera, con sus hashes bien calculados.
    const rewritten = database(threeEvents);
    expect(cli(["audit", "verify"], rewritten.env).code).toBe(0);
    expect(cli(["audit", "verify", "--checkpoint", checkpoint], rewritten.env)).toEqual({
      code: 1,
      out: [],
      err: [
        "Error: la auditoría NO cuadra con el punto de control: el evento 3 no tiene el hash del punto de control: la cadena fue reescrita.",
        "  Eventos que sí cuadran, desde el primero: 3.",
      ],
    });
  });

  it("[TM-INV-08] una fila plantada fuera de la cadena rompe la verificación: sale con 1 y dice cuál, con punto de control o sin él", () => {
    const { file, env } = database(threeEvents);
    const saved = onDisk(file, (state) => state.audit.head());
    plant(file, 0);
    // Lo que publica /v1/health no cambia: la fila está antes del primer evento.
    expect(onDisk(file, (state) => state.audit.head())).toEqual(saved);

    const outside = {
      code: 1,
      out: [],
      err: [
        "Error: la auditoría NO cuadra. Evento #0: está fuera de la cadena, que empieza en el evento 1 (1 fila con id menor que 1).",
        "  Eventos que sí cuadran, desde el primero: 3.",
      ],
    };
    expect(cli(["audit", "verify"], env)).toEqual(outside);
    expect(cli(["audit", "verify", "--checkpoint", `${saved.count}:${saved.head}`], env)).toEqual(outside);
    // `audit tail` la muestra como una fila más: quien dice si la tabla está íntegra es `audit verify`.
    expect(cli(["audit", "tail"], env).out.map((line) => line.slice(0, 2))).toEqual(["#0", "#1", "#2", "#3"]);

    // Una tabla que solo tiene filas así no es «una auditoría sin eventos».
    const only = database(() => undefined);
    plant(only.file, -4);
    plant(only.file, -9);
    expect(cli(["audit", "verify"], only.env)).toEqual({
      code: 1,
      out: [],
      err: [
        "Error: la auditoría NO cuadra. Evento #-9: está fuera de la cadena, que empieza en el evento 1 (2 filas con id menor que 1).",
        "  Eventos que sí cuadran, desde el primero: 0.",
      ],
    });
  });

  it("[TM-INV-08] una fila plantada después de la cadena, con un salto, rompe la verificación: dice su id exacto aunque no quepa en un número", () => {
    const jump = database(threeEvents);
    plant(jump.file, 5);
    expect(cli(["audit", "verify"], jump.env)).toEqual({
      code: 1,
      out: [],
      err: [
        "Error: la auditoría NO cuadra. Evento #5: después del evento 3 viene el 5: falta al menos una fila.",
        "  Eventos que sí cuadran, desde el primero: 3.",
      ],
    });

    // 2^60: SQLite lo guarda y un número de JavaScript no lo representa exacto.
    const far = database(threeEvents);
    plant(far.file, 2n ** 60n);
    expect(cli(["audit", "verify"], far.env)).toEqual({
      code: 1,
      out: [],
      err: [
        "Error: la auditoría NO cuadra. Evento #1152921504606846976: después del evento 3 viene el 1152921504606846976: falta al menos una fila.",
        "  Eventos que sí cuadran, desde el primero: 3.",
      ],
    });
  });
});

describe("raiz-relayer audit tail", () => {
  it("muestra los últimos eventos, del más antiguo al más reciente, con quién, sobre qué y el id de la petición", () => {
    const { env, made } = database(threeEvents);
    const r = cli(["audit", "tail"], env);
    expect(r).toMatchObject({ code: 0, err: [] });
    expect(r.out).toEqual([
      `#1  ${ISO_T0}  operator_key.added  relayer  key:${KEY_ID}  ${JSON.stringify({ publicKey: operatorKey().publicKey, purpose: "invites", status: "active" })}`,
      `#2  ${ISO_T0}  invites.issued  operator:${KEY_ID}  batch:${made.batchId}  ${JSON.stringify({ count: 2, expiresAt: T0 + DAY, firstId: 1, lastId: 2, territoryId: BARRIO })}  petición req-7`,
      `#3  ${ISO_T0}  invites.revoked  operator:${KEY_ID}  -  ${JSON.stringify({ by: "ids", ids: "2", inFlight: 0, revoked: 1 })}`,
    ]);
    expect(cli(["audit", "tail", "--limit", "2"], env).out.map((line) => line.slice(0, 2))).toEqual(["#2", "#3"]);

    // --json: los eventos enteros, con los dos hashes de la cadena.
    const json = cli(["audit", "tail", "--limit", "1", "--json"], env);
    const [event] = JSON.parse(json.out.join("\n")) as AuditEvent[];
    expect(event).toMatchObject({ id: 3, at: T0, kind: "invites.revoked", actor: `operator:${KEY_ID}`, subject: null, requestId: null });
    expect(event?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(event?.prevHash).toMatch(/^[0-9a-f]{64}$/);

    const empty = database(() => undefined);
    expect(cli(["audit", "tail"], empty.env)).toEqual({ code: 0, out: ["La auditoría no tiene eventos."], err: [] });
  });
});

describe("raiz-relayer audit: uso y bases que no están listas", () => {
  it("uso incorrecto: sale con 2 y lo explica", () => {
    const { env } = database(threeEvents);
    const cases: Array<[string[], string]> = [
      [["audit"], "audit recibe una acción: verify, tail, reconcile o ttl-list."],
      [["audit", "borrar"], "audit recibe una acción: verify, tail, reconcile o ttl-list."],
      [["audit", "verify", "sobra"], "audit verify no recibe argumentos."],
      [["audit", "tail", "5"], "audit tail no recibe argumentos."],
      [["audit", "verify", "--checkpoint", "3"], "--checkpoint tiene la forma"],
      [["audit", "verify", "--checkpoint", "3:abc"], "--checkpoint tiene la forma"],
      [["audit", "verify", "--checkpoint", `0:${"0".repeat(64)}`], "--checkpoint tiene la forma"],
      [["audit", "verify", "--json"], "la opción --json no va con audit verify."],
      [["audit", "tail", "--limit", "0"], "--limit debe ser un entero mayor que cero."],
      [["audit", "tail", "--checkpoint", `3:${"0".repeat(64)}`], "la opción --checkpoint no va con audit tail."],
      // Las órdenes que ya existían tampoco aceptan en silencio opciones ajenas.
      [["jobs", "list", "--applied"], "la opción --applied no va con jobs list."],
      [["migrate", "--json"], "la opción --json no va con migrate."],
    ];
    for (const [args, message] of cases) {
      const r = cli(args, env);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.out).toEqual([]);
      expect(r.err[0], args.join(" ")).toContain(message);
    }
  });

  it("no crea una base que no existe ni migra una que está atrás: sale con 1 y dice por qué", () => {
    const missing = join(tmpDir(), "no-existe.db");
    for (const args of [["audit", "verify"], ["audit", "tail"]]) {
      const r = cli(args, { DATABASE_PATH: missing });
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.out).toEqual([]);
      expect(r.err[0]).toMatch(/^Error \[DB_OPEN_FAILED\]: /);
    }
    expect(existsSync(missing)).toBe(false);

    const { file, env } = database(threeEvents);
    for (const args of [["audit", "verify"], ["audit", "tail"]]) {
      const r = cli(args, env, [...MIGRATIONS, next]);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.err[0]).toMatch(/^Error \[SCHEMA_NOT_READY\]: /);
    }
    expect(inspectSchema(closing(openDatabase(file, { readOnly: true }))).current).toBe(MIGRATIONS.length);
  });
});

describe("raiz-relayer jobs settle y la auditoría", () => {
  /** Un canje que quedó en revisión: la invitación reservada, un sobre firmado y nadie sabe si se aplicó. */
  const redeemInReview = (state: RelayerState): { jobId: number; address: string } => {
    state.operatorKeys.sync([operatorKey()]);
    state.invites.issue({ issuerKeyId: KEY_ID, territoryId: BARRIO, expiresAt: T0 + DAY, codeHashes: [hashInviteCode(generateInviteCode())] });
    const address = freshAddr();
    const jobId = state.atomic(() => {
      const id = state.journal.accept({
        kind: REDEEM_JOB_KIND,
        scope: REDEEM_JOB_KIND,
        idempotencyKey: `1:${address}`,
        requestHash: "h",
        payload: encodePayload({ inviteId: 1, address }),
        ttlMs: DAY,
      });
      state.invites.reserve(1, id, address);
      return id;
    });
    state.journal.forJob(jobId).signed({ hash: HASH, envelopeXdr: "AAAA", sequence: "1001", maxTime: Math.floor(T0 / 1000) + 60 });
    state.journal.resolve(HASH, { state: "unknown" });
    expect(state.journal.get(jobId)?.state).toBe("needs_review");
    expect(state.invites.get(1)?.status).toBe("reserved");
    return { jobId, address };
  };
  const kinds = (file: string): string[] => onDisk(file, (state) => state.audit.tail(100).map((event) => event.kind));

  it("[TM-INV-08] cerrar como aplicada la tarea de un canje deja la invitación canjeada, y la decisión en la auditoría", () => {
    const { file, env, made } = database(redeemInReview);

    expect(cli(["jobs", "settle", String(made.jobId), "--applied", "--ledger", "900"], env)).toEqual({
      code: 0,
      out: [`Tarea #${made.jobId} cerrada como aplicada en el ledger 900. Quien reintente con su llave recibirá ese resultado.`],
      err: [],
    });

    const after = onDisk(file, (state) => ({ invite: state.invites.get(1), job: state.journal.get(made.jobId), events: state.audit.tail(2), ok: state.audit.verify() }));
    expect(after.job?.state).toBe("succeeded");
    expect(after.invite).toMatchObject({ status: "redeemed", residentAddress: made.address, txHash: HASH, ledger: 900, redeemedAt: T0 + 60_000 });
    expect(kinds(file)).toEqual(["operator_key.added", "invites.issued", "invite.reserved", "job.settled", "invite.redeemed"]);
    // Primero la decisión de quien opera; después, su efecto. Las dos en la misma transacción.
    expect(after.events[0]).toMatchObject({
      kind: "job.settled",
      actor: "operator:cli",
      subject: `job:${made.jobId}`,
      at: T0 + 60_000,
      detail: { jobKind: REDEEM_JOB_KIND, applied: true, ledger: 900, txHash: HASH },
    });
    expect(after.events[1]).toMatchObject({ kind: "invite.redeemed", actor: "relayer", subject: "invite:1", detail: { jobId: made.jobId, txHash: HASH, ledger: 900 } });
    expect(after.ok).toMatchObject({ ok: true, count: 5 });
    expect(cli(["audit", "verify"], env).code).toBe(0);
  });

  it("[TM-INV-08] cerrarla como no aplicada deja la invitación libre otra vez, y también queda en la auditoría", () => {
    const { file, env, made } = database(redeemInReview);

    expect(cli(["jobs", "settle", String(made.jobId), "--not-applied"], env).code).toBe(0);
    const after = onDisk(file, (state) => ({ invite: state.invites.get(1), job: state.journal.get(made.jobId), events: state.audit.tail(2) }));
    expect(after.job).toMatchObject({ state: "failed", idempotencyKey: null });
    expect(after.invite).toMatchObject({ status: "issued", jobId: null, residentAddress: null, txHash: null });
    expect(after.events.map((event) => [event.kind, event.actor, event.detail])).toEqual([
      ["job.settled", "operator:cli", { jobKind: REDEEM_JOB_KIND, applied: false, ledger: null, txHash: HASH }],
      ["invite.released", "relayer", { jobId: made.jobId, reason: "TX_EXPIRED", to: "issued" }],
    ]);
  });

  it("lo que no se cierra no deja evento: una tarea que no está en revisión, o que no existe", () => {
    const { file, env, made } = database((state) => {
      const review = redeemInReview(state);
      const other = state.journal.accept({ kind: "faucet", scope: "faucet", requestHash: "h", payload: encodePayload({}), ttlMs: DAY });
      return { ...review, other };
    });
    const before = kinds(file);

    expect(cli(["jobs", "settle", String(made.other), "--not-applied"], env).err).toEqual([
      `Error: la tarea #${made.other} está en estado accepted. Solo se cierran a mano las que están en revisión (needs_review).`,
    ]);
    expect(cli(["jobs", "settle", "99", "--applied", "--ledger", "9"], env).err).toEqual(["Error: no existe la tarea #99."]);
    expect(kinds(file)).toEqual(before);

    // Cerrada una vez, no se cierra otra: un solo evento.
    expect(cli(["jobs", "settle", String(made.jobId), "--applied", "--ledger", "900"], env).code).toBe(0);
    expect(cli(["jobs", "settle", String(made.jobId), "--not-applied"], env).code).toBe(1);
    expect(kinds(file).filter((kind) => kind === "job.settled")).toHaveLength(1);
    expect(onDisk(file, (state) => state.invites.get(1)?.status)).toBe("redeemed");
  });
});
