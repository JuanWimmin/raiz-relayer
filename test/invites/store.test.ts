/**
 * El almacén de invitaciones (src/invites/store.ts), sin HTTP: emisión,
 * lecturas, reserva, lo que pasa cuando la tarea de un canje termina y
 * revocación. El diario es el de verdad: una invitación reservada cambia de
 * estado porque su tarea cambia, en la misma transacción.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { RelayerError } from "../../src/errors.js";
import { generateInviteCode, hashInviteCode } from "../../src/invites/code.js";
import {
  INVITE_BATCH_MAX,
  INVITE_CLOCK_TOLERANCE_MS,
  INVITE_MAX_LIFETIME_MS,
  INVITE_MIN_LIFETIME_MS,
  InviteRejected,
  type IssueInput,
  REDEEM_JOB_KIND,
  compactIds,
} from "../../src/invites/store.js";
import { encodePayload } from "../../src/journal/store.js";
import { sqliteState } from "../../src/state.js";
import { BARRIO, TX, freshAddr } from "../helpers/app.js";
import { fakeClock, freshDatabase } from "../helpers/db.js";
import { newContract } from "../helpers/deployments.js";
import { KEY_ID, operatorKey } from "../helpers/operator.js";

const T0 = Date.UTC(2026, 11, 9, 15, 0, 0);
const HOUR = 3_600_000;
const DAY = 86_400_000;
const OTHER_BARRIO = "22".repeat(32);
const OTHER_KEY = operatorKey({ id: "op-otra", publicKey: Keypair.random().publicKey() });
const GOVERNANCE = newContract();

const hashes = (n: number): Buffer[] => Array.from({ length: n }, () => hashInviteCode(generateInviteCode()));

function thrown(fn: () => unknown): RelayerError {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught, "se esperaba un RelayerError").toBeInstanceOf(RelayerError);
  return caught as RelayerError;
}

function fixture(keys = [operatorKey(), OTHER_KEY]) {
  const db = freshDatabase();
  const clock = fakeClock(T0);
  const state = sqliteState(db, { now: clock.now });
  state.operatorKeys.sync(keys);
  const { invites, journal, audit } = state;
  const keyEvents = audit.head().count;

  const issue = (n = 1, over: Partial<IssueInput> = {}) =>
    invites.issue({ issuerKeyId: KEY_ID, territoryId: BARRIO, expiresAt: clock.now() + DAY, codeHashes: hashes(n), ...over });
  /** Los ids de un lote, en orden. */
  const idsOf = (batchId: string): number[] => invites.list({ batchId, limit: 500 }).map((invite) => invite.id);
  /** Emite `n` y devuelve sus ids. */
  const issued = (n = 1, over: Partial<IssueInput> = {}): number[] => idsOf(issue(n, over).batchId);
  /**
   * Registra la tarea de un canje y reserva la invitación para ella, en una sola unidad: lo que hace
   * la ruta. La carga lleva el Governance, como la de la ruta; sin él (`null`), es la de una tarea
   * aceptada antes de que la ruta lo guardara.
   */
  const reserve = (inviteId: number, address: string, contract: string | null = GOVERNANCE): number =>
    state.atomic(() => {
      const jobId = journal.accept({
        kind: REDEEM_JOB_KIND,
        scope: REDEEM_JOB_KIND,
        idempotencyKey: `${inviteId}:${address}`,
        requestHash: "h",
        payload: encodePayload(contract === null ? { inviteId, address } : { inviteId, address, contract }),
        ttlMs: HOUR,
      });
      invites.reserve(inviteId, jobId, address, "req-1");
      return jobId;
    });
  /** Deja la tarea con un sobre firmado y sin resultado. */
  const sign = (jobId: number, hash: string): void =>
    journal.forJob(jobId).signed({ hash, envelopeXdr: "AAAA", sequence: "1001", maxTime: Math.floor(clock.now() / 1000) + 60 });
  /** Los eventos de auditoría posteriores al alta de las llaves, sin los hashes de la cadena. */
  const events = () =>
    audit
      .tail(1_000)
      .slice(keyEvents)
      .map(({ kind, actor, subject, requestId, detail }) => ({ kind, actor, subject, requestId, detail }));

  return { db, clock, state, invites, journal, audit, issue, idsOf, issued, reserve, sign, events };
}

describe("emisión", () => {
  it("emite un lote: devuelve su id y cuántos, y las invitaciones quedan libres con su territorio, su llave y su vencimiento", () => {
    const { invites, issue, clock } = fixture();
    const result = issue(3);
    expect(result).toEqual({ batchId: expect.stringMatching(/^[0-9a-f]{16}$/) as string, count: 3, replayed: false });

    const listed = invites.list();
    expect(listed).toHaveLength(3);
    expect(listed.map((invite) => invite.id)).toEqual([1, 2, 3]);
    for (const invite of listed) {
      expect(invite).toEqual({
        id: invite.id,
        batchId: result.batchId,
        territoryId: BARRIO,
        issuerKeyId: KEY_ID,
        issuerActive: true,
        status: "issued",
        issuedAt: T0,
        expiresAt: clock.now() + DAY,
        jobId: null,
        residentAddress: null,
        redeemedAt: null,
        txHash: null,
        ledger: null,
        revokedAt: null,
        revokedBy: null,
      });
    }
    expect(invites.get(2)).toEqual(listed[1]);
    expect(invites.get(99)).toBeUndefined();
    expect(invites.counts()).toEqual({ issued: 3, reserved: 0, redeemed: 0, revoked: 0, expired: 0 });
  });

  it("[TM-INV-08] la emisión deja un evento con el lote, cuántos códigos, el territorio y el rango de ids", () => {
    const { issue, events, clock } = fixture();
    const { batchId } = issue(4, { requestId: "req-emision" });
    expect(events()).toEqual([
      {
        kind: "invites.issued",
        actor: `operator:${KEY_ID}`,
        subject: `batch:${batchId}`,
        requestId: "req-emision",
        detail: { count: 4, territoryId: BARRIO, expiresAt: clock.now() + DAY, firstId: 1, lastId: 4 },
      },
    ]);
  });

  it("[TM-INV-09] de un código solo se guarda su hash, y ni el hash sale del almacén ni llega a la auditoría", () => {
    const { db, invites, issue, events } = fixture();
    const code = generateInviteCode();
    const hash = hashInviteCode(code);
    issue(1, { codeHashes: [hash] });

    const stored = db.prepare<{ code_hash: Uint8Array }>("SELECT code_hash FROM invites").all();
    expect(stored.map((row) => Buffer.from(row.code_hash).toString("hex"))).toEqual([hash.toString("hex")]);

    const found = invites.findByHash(hash);
    expect(found?.id).toBe(1);
    expect(invites.findByHash(hashInviteCode(generateInviteCode()))).toBeUndefined();
    // Lo que se lee de una invitación son metadatos.
    const visible = JSON.stringify([found, invites.list(), events()]);
    for (const secret of [code, hash.toString("hex"), hash.toString("base64"), hash.toString("base64url")]) {
      expect(visible).not.toContain(secret);
    }
    expect(Object.keys(found ?? {})).not.toContain("codeHash");
  });

  it("repetir exactamente el mismo lote no escribe nada y responde lo mismo: el CLI puede reintentar una respuesta perdida", () => {
    const { invites, issue, events, clock } = fixture();
    const codeHashes = hashes(5);
    const expiresAt = clock.now() + INVITE_MIN_LIFETIME_MS;
    const first = issue(0, { codeHashes, expiresAt });
    expect(first.replayed).toBe(false);

    // El reintento llega más tarde, cuando ese vencimiento ya no cabría en la ventana, y con los hashes en otro orden.
    clock.advance(4 * 60_000);
    const again = issue(0, { codeHashes: [...codeHashes].reverse(), expiresAt });
    expect(again).toEqual({ ...first, replayed: true });
    expect(invites.counts().issued).toBe(5);
    expect(events().map((event) => event.kind)).toEqual(["invites.issued"]);
  });

  it("cualquier otro solape con códigos ya emitidos → 409 INVITE_ALREADY_ISSUED, y no se emite ninguno", () => {
    const { invites, issue, events, clock } = fixture();
    const codeHashes = hashes(3);
    const expiresAt = clock.now() + DAY;
    issue(0, { codeHashes, expiresAt });

    const overlaps: Array<[string, Partial<IssueInput>, number]> = [
      ["uno repetido entre nuevos", { codeHashes: [...hashes(2), codeHashes[0] as Buffer], expiresAt }, 1],
      ["el mismo lote y uno más", { codeHashes: [...codeHashes, ...hashes(1)], expiresAt }, 3],
      ["solo una parte del lote", { codeHashes: codeHashes.slice(0, 2), expiresAt }, 2],
      ["el mismo lote para otro territorio", { codeHashes, expiresAt, territoryId: OTHER_BARRIO }, 3],
      ["el mismo lote con otro vencimiento", { codeHashes, expiresAt: expiresAt + 1 }, 3],
      ["el mismo lote firmado por otra llave", { codeHashes, expiresAt, issuerKeyId: OTHER_KEY.id }, 3],
    ];
    for (const [what, input, alreadyIssued] of overlaps) {
      const e = thrown(() => issue(0, input));
      expect(e.code, what).toBe("INVITE_ALREADY_ISSUED");
      expect(e.http, what).toBe(409);
      expect(e.details, what).toEqual({ alreadyIssued });
    }
    expect(invites.counts().issued).toBe(3);
    expect(events()).toHaveLength(1);
  });

  it("el vencimiento debe quedar entre 5 minutos y 90 días desde ahora, con dos minutos de margen de reloj", () => {
    const { issue, invites, clock } = fixture();
    const earliest = clock.now() + INVITE_MIN_LIFETIME_MS - INVITE_CLOCK_TOLERANCE_MS;
    const latest = clock.now() + INVITE_MAX_LIFETIME_MS + INVITE_CLOCK_TOLERANCE_MS;
    expect(INVITE_MIN_LIFETIME_MS).toBe(5 * 60_000);
    expect(INVITE_MAX_LIFETIME_MS).toBe(90 * DAY);

    for (const expiresAt of [earliest - 1, latest + 1, clock.now(), 0, -1, earliest + 0.5, Number.NaN]) {
      const e = thrown(() => issue(1, { expiresAt }));
      expect(e.code, String(expiresAt)).toBe("VALIDATION_ERROR");
      expect(e.message).toBe("expiresAt: el vencimiento debe quedar entre 5 minutos y 90 días a partir de ahora");
      expect(e.details).toEqual({ field: "expiresAt" });
    }
    expect(invites.counts().issued).toBe(0);
    expect(issue(1, { expiresAt: earliest }).count).toBe(1);
    expect(issue(1, { expiresAt: latest }).count).toBe(1);
  });

  it("un lote trae entre 1 y 500 hashes distintos, de 32 bytes cada uno", () => {
    const { issue, invites } = fixture();
    expect(INVITE_BATCH_MAX).toBe(500);
    const [one] = hashes(1);
    const bad: Array<[Buffer[], string]> = [
      [[], "codeHashes: debe traer entre 1 y 500 hashes"],
      [hashes(501), "codeHashes: debe traer entre 1 y 500 hashes"],
      [[one as Buffer, Buffer.from(one as Buffer)], "codeHashes: trae un hash repetido"],
      [[Buffer.alloc(31)], "codeHashes: cada hash debe medir 32 bytes"],
      [[Buffer.alloc(33)], "codeHashes: cada hash debe medir 32 bytes"],
    ];
    for (const [codeHashes, message] of bad) {
      const e = thrown(() => issue(0, { codeHashes }));
      expect(e.code).toBe("VALIDATION_ERROR");
      expect(e.message).toBe(message);
    }
    expect(invites.counts().issued).toBe(0);
    expect(issue(500).count).toBe(500);
    expect(invites.counts().issued).toBe(500);
  });

  it("una llave que no consta no emite nada: lo impide la propia base", () => {
    const { issue, invites, events } = fixture();
    expect(() => issue(2, { issuerKeyId: "nadie" })).toThrow(/FOREIGN KEY/i);
    expect(invites.counts().issued).toBe(0);
    expect(events()).toEqual([]);
  });
});

describe("lecturas", () => {
  it("list: por id ascendente, con filtros de lote, llave y estado, y paginación con `after` y `limit`", () => {
    const { invites, issue, issued } = fixture();
    const a = issue(3);
    const b = issue(2, { issuerKeyId: OTHER_KEY.id, territoryId: OTHER_BARRIO });
    invites.revoke({ ids: [2] }, { keyId: KEY_ID });

    expect(invites.list().map((i) => i.id)).toEqual([1, 2, 3, 4, 5]);
    expect(invites.list({ batchId: a.batchId }).map((i) => i.id)).toEqual([1, 2, 3]);
    expect(invites.list({ batchId: b.batchId }).map((i) => i.territoryId)).toEqual([OTHER_BARRIO, OTHER_BARRIO]);
    expect(invites.list({ issuerKeyId: OTHER_KEY.id }).map((i) => i.id)).toEqual([4, 5]);
    expect(invites.list({ status: "revoked" }).map((i) => i.id)).toEqual([2]);
    expect(invites.list({ status: "issued", batchId: a.batchId }).map((i) => i.id)).toEqual([1, 3]);
    expect(invites.list({ batchId: "0".repeat(16) })).toEqual([]);

    expect(invites.list({ limit: 2 }).map((i) => i.id)).toEqual([1, 2]);
    expect(invites.list({ limit: 2, after: 2 }).map((i) => i.id)).toEqual([3, 4]);
    expect(invites.list({ after: 5 })).toEqual([]);
    // El tope por página se respeta aunque se pida más, y un límite absurdo no devuelve cero filas.
    issued(500);
    expect(invites.list({ limit: 10_000 })).toHaveLength(500);
    expect(invites.list({ limit: 0 })).toHaveLength(1);
  });

  it("counts: cuántas hay en cada estado, de todas, de un lote o de una llave; `expired` son las libres ya vencidas", () => {
    const { invites, issue, reserve, journal, clock } = fixture();
    const a = issue(4, { expiresAt: clock.now() + HOUR });
    const b = issue(2, { issuerKeyId: OTHER_KEY.id });
    invites.revoke({ ids: [1] }, { keyId: KEY_ID });
    journal.succeed(reserve(2, freshAddr()), TX);
    reserve(3, freshAddr());

    expect(invites.counts()).toEqual({ issued: 3, reserved: 1, redeemed: 1, revoked: 1, expired: 0 });
    expect(invites.counts({ batchId: a.batchId })).toEqual({ issued: 1, reserved: 1, redeemed: 1, revoked: 1, expired: 0 });
    expect(invites.counts({ issuerKeyId: OTHER_KEY.id })).toEqual({ issued: 2, reserved: 0, redeemed: 0, revoked: 0, expired: 0 });
    expect(invites.counts({ batchId: b.batchId, issuerKeyId: KEY_ID })).toEqual({ issued: 0, reserved: 0, redeemed: 0, revoked: 0, expired: 0 });

    // Pasada la hora, la única libre del primer lote está vencida. Las canjeadas, reservadas y revocadas no cuentan como vencidas.
    clock.advance(HOUR);
    expect(invites.counts()).toEqual({ issued: 3, reserved: 1, redeemed: 1, revoked: 1, expired: 1 });
    expect(invites.counts({ batchId: a.batchId }).expired).toBe(1);
    expect(invites.counts({ batchId: b.batchId }).expired).toBe(0);
  });
});

describe("por qué una dirección no puede canjear una invitación", () => {
  it("libre y vigente: puede. Vencida, de una llave retirada o revocada: no, y cada caso dice lo suyo", () => {
    const { state, invites, issued, clock } = fixture();
    const [vigente, vencida, deOtraLlave, revocada] = [
      ...issued(1),
      ...issued(1, { expiresAt: clock.now() + HOUR }),
      ...issued(1, { issuerKeyId: OTHER_KEY.id }),
      ...issued(1),
    ] as [number, number, number, number];
    const me = freshAddr();
    const why = (id: number): InviteRejected | undefined => {
      const invite = invites.get(id);
      if (invite === undefined) throw new Error(`no existe la invitación ${id}`);
      return invites.rejection(invite, me);
    };

    for (const id of [vigente, vencida, deOtraLlave, revocada]) expect(why(id)).toBeUndefined();

    // Vence en el instante exacto de su vencimiento, no un milisegundo después.
    clock.advance(HOUR - 1);
    expect(why(vencida)).toBeUndefined();
    clock.advance(1);
    expect(why(vencida)).toMatchObject({
      code: "INVITE_EXPIRED",
      http: 410,
      inviteId: vencida,
      message: "Este código de invitación venció. Pide uno nuevo a quien te lo dio.",
    });

    state.operatorKeys.sync([operatorKey(), { ...OTHER_KEY, status: "retired" }]);
    expect(invites.get(deOtraLlave)?.issuerActive).toBe(false);
    expect(why(deOtraLlave)).toMatchObject({
      code: "INVITE_ISSUER_RETIRED",
      http: 410,
      inviteId: deOtraLlave,
      message: "Este código de invitación ya no es válido: se retiró la llave con la que se emitió. Pide uno nuevo a quien te lo dio.",
    });

    invites.revoke({ ids: [revocada, vencida] }, { keyId: KEY_ID });
    expect(why(revocada)).toMatchObject({
      code: "INVITE_REVOKED",
      http: 410,
      inviteId: revocada,
      message: "Este código de invitación fue revocado. Pide uno nuevo a quien te lo dio.",
    });
    // Revocada y además vencida: manda la revocación, que es lo que hizo una persona.
    expect(why(vencida)?.code).toBe("INVITE_REVOKED");
    expect(why(vigente)).toBeUndefined();
    for (const id of [vencida, deOtraLlave, revocada]) expect(why(id)).toBeInstanceOf(InviteRejected);
  });

  it("reservada o canjeada: para la dirección que la tiene no hay rechazo (le toca su resultado); para cualquier otra, sí", () => {
    const { invites, issued, reserve, journal } = fixture();
    const [enCurso, canjeada, enCursoRevocada] = issued(3) as [number, number, number];
    const me = freshAddr();
    const other = freshAddr();
    const why = (id: number, address: string): InviteRejected | undefined => {
      const invite = invites.get(id);
      if (invite === undefined) throw new Error(`no existe la invitación ${id}`);
      return invites.rejection(invite, address);
    };

    reserve(enCurso, me);
    expect(why(enCurso, me)).toBeUndefined();
    expect(why(enCurso, other)).toMatchObject({ code: "INVITE_IN_USE", http: 409, retryable: true, inviteId: enCurso });

    journal.succeed(reserve(canjeada, me), TX);
    expect(why(canjeada, me)).toBeUndefined();
    expect(why(canjeada, other)).toMatchObject({
      code: "INVITE_ALREADY_REDEEMED",
      http: 409,
      retryable: false,
      inviteId: canjeada,
      message: "Este código de invitación ya fue canjeado por otra dirección.",
    });

    // Revocada con su canje en curso: quien la tiene sigue esperando su resultado; para los demás ya no existe.
    reserve(enCursoRevocada, me);
    invites.revoke({ ids: [enCursoRevocada] }, { keyId: KEY_ID });
    expect(why(enCursoRevocada, me)).toBeUndefined();
    expect(why(enCursoRevocada, other)?.code).toBe("INVITE_REVOKED");
  });

  it("una invitación canjeada sigue canjeada aunque después venza o se retire su llave", () => {
    const { state, invites, issued, reserve, journal, clock } = fixture();
    const [id] = issued(1, { expiresAt: clock.now() + HOUR }) as [number];
    const me = freshAddr();
    journal.succeed(reserve(id, me), TX);
    clock.advance(2 * HOUR);
    state.operatorKeys.sync([{ ...operatorKey(), status: "retired" }, OTHER_KEY]);

    const invite = invites.get(id);
    expect(invite).toMatchObject({ status: "redeemed", issuerActive: false, residentAddress: me });
    expect(invite && invites.rejection(invite, me)).toBeUndefined();
    expect(invite && invites.rejection(invite, freshAddr())?.code).toBe("INVITE_ALREADY_REDEEMED");
  });
});

describe("reserva", () => {
  it("va dentro de la transacción que registra la tarea: fuera de una, no reserva", () => {
    const { invites, issued } = fixture();
    const [id] = issued(1) as [number];
    expect(() => invites.reserve(id, 1, freshAddr())).toThrow(/dentro de la transacción que registra su tarea/);
    expect(invites.get(id)?.status).toBe("issued");
  });

  it("[TM-INV-06] es una sola sentencia condicional: de dos direcciones que la intentan, la segunda no cambia nada y no deja tarea", () => {
    const { invites, journal, issued, reserve, events } = fixture();
    const [id] = issued(1) as [number];
    const first = freshAddr();
    const second = freshAddr();

    const jobId = reserve(id, first);
    expect(invites.get(id)).toMatchObject({ status: "reserved", jobId, residentAddress: first });

    const e = thrown(() => reserve(id, second));
    expect(e).toBeInstanceOf(InviteRejected);
    expect(e).toMatchObject({ code: "INVITE_IN_USE", inviteId: id });
    // La unidad de la segunda se deshizo entera: ni su tarea ni su evento.
    expect(journal.list().map((job) => job.id)).toEqual([jobId]);
    expect(invites.get(id)).toMatchObject({ status: "reserved", jobId, residentAddress: first });
    // La reserva queda en la auditoría con la tarea, sin la dirección.
    expect(events().slice(1)).toEqual([
      { kind: "invite.reserved", actor: "client", subject: `invite:${id}`, requestId: "req-1", detail: { jobId } },
    ]);
  });

  it("lo que dejó de estar libre entre que se miró y se reservó no se reserva: vencida, revocada, llave retirada o ya canjeada", () => {
    const { state, invites, journal, issued, reserve, clock } = fixture();
    const [vencida, revocada, deOtraLlave, canjeada] = [
      ...issued(1, { expiresAt: clock.now() + HOUR }),
      ...issued(1),
      ...issued(1, { issuerKeyId: OTHER_KEY.id }),
      ...issued(1),
    ] as [number, number, number, number];
    journal.succeed(reserve(canjeada, freshAddr()), TX);
    clock.advance(HOUR);
    invites.revoke({ ids: [revocada] }, { keyId: KEY_ID });
    state.operatorKeys.sync([operatorKey(), { ...OTHER_KEY, status: "retired" }]);
    const jobsBefore = journal.list().length;

    const expected: Array<[number, string]> = [
      [vencida, "INVITE_EXPIRED"],
      [revocada, "INVITE_REVOKED"],
      [deOtraLlave, "INVITE_ISSUER_RETIRED"],
      [canjeada, "INVITE_ALREADY_REDEEMED"],
    ];
    for (const [id, code] of expected) {
      const e = thrown(() => reserve(id, freshAddr()));
      expect(e).toBeInstanceOf(InviteRejected);
      expect(e).toMatchObject({ code, inviteId: id });
    }
    expect(journal.list()).toHaveLength(jobsBefore);
    expect(invites.counts()).toEqual({ issued: 2, reserved: 0, redeemed: 1, revoked: 1, expired: 1 });
    // Una que no existe tampoco: nunca pasa, porque la ruta acaba de encontrarla y una invitación no se borra.
    expect(thrown(() => reserve(999, freshAddr()))).toBeInstanceOf(InviteRejected);
  });
});

describe("lo que pasa con una invitación reservada lo decide su tarea", () => {
  it("[TM-INV-01][TM-INV-08] la tarea termina bien: la invitación queda canjeada con su transacción, y queda el evento", () => {
    const { invites, journal, issued, reserve, events, clock } = fixture();
    const [id] = issued(1) as [number];
    const address = freshAddr();
    const jobId = reserve(id, address);

    clock.advance(7_000);
    journal.succeed(jobId, TX);
    expect(invites.get(id)).toMatchObject({
      status: "redeemed",
      jobId,
      residentAddress: address,
      redeemedAt: T0 + 7_000,
      txHash: TX.txHash,
      ledger: TX.ledger,
    });
    expect(events().at(-1)).toEqual({
      kind: "invite.redeemed",
      actor: "relayer",
      subject: `invite:${id}`,
      requestId: null,
      detail: { jobId, address, txHash: TX.txHash, ledger: TX.ledger, contract: GOVERNANCE },
    });
    // Ya no hay nada que otra dirección pueda tomar.
    expect(thrown(() => reserve(id, freshAddr())).code).toBe("INVITE_ALREADY_REDEEMED");
    expect(invites.counts()).toMatchObject({ redeemed: 1, reserved: 0, issued: 0 });
  });

  it("una tarea aceptada antes de que la carga llevara el Governance se cierra igual, con `contract: null` en el evento: no se le inventa uno", () => {
    const { invites, journal, issued, reserve, events } = fixture();
    const [id] = issued(1) as [number];
    const address = freshAddr();
    const jobId = reserve(id, address, null);

    journal.succeed(jobId, TX);
    expect(invites.get(id)).toMatchObject({ status: "redeemed", residentAddress: address, txHash: TX.txHash });
    expect(events().at(-1)).toMatchObject({
      kind: "invite.redeemed",
      detail: { jobId, address, txHash: TX.txHash, ledger: TX.ledger, contract: null },
    });
  });

  it("[TM-INV-08] la tarea falla de forma definitiva: la invitación vuelve a quedar libre, sin dirección ni tarea, y otra dirección puede canjearla", () => {
    const { invites, journal, issued, reserve, events } = fixture();
    const [id] = issued(1) as [number];
    const jobId = reserve(id, freshAddr());

    expect(journal.fail(jobId, new RelayerError("ALREADY_RESIDENT", "Ya es residente."))).toBe(true);
    expect(invites.get(id)).toMatchObject({ status: "issued", jobId: null, residentAddress: null, redeemedAt: null, txHash: null });
    expect(events().at(-1)).toEqual({
      kind: "invite.released",
      actor: "relayer",
      subject: `invite:${id}`,
      requestId: null,
      detail: { jobId, reason: "ALREADY_RESIDENT", to: "issued" },
    });

    const other = freshAddr();
    const next = reserve(id, other);
    journal.succeed(next, TX);
    expect(invites.get(id)).toMatchObject({ status: "redeemed", jobId: next, residentAddress: other });
  });

  it("el relayer murió con el canje aceptado y nada firmado: al arrancar la tarea se aborta y la invitación queda libre", () => {
    const { invites, journal, issued, reserve, events } = fixture();
    const [id] = issued(1) as [number];
    const jobId = reserve(id, freshAddr());

    expect(journal.recover()).toMatchObject({ aborted: 1, completed: 0 });
    expect(journal.get(jobId)?.state).toBe("aborted");
    expect(invites.get(id)).toMatchObject({ status: "issued", jobId: null, residentAddress: null });
    expect(events().at(-1)).toMatchObject({ kind: "invite.released", detail: { jobId, reason: "RELAYER_RESTARTED", to: "issued" } });
  });

  it("el relayer murió con el sobre en la red: mientras no se sabe sigue reservada; cuando la red dice que se aplicó, queda canjeada con ese hash", () => {
    const { invites, journal, issued, reserve, sign, events } = fixture();
    const [id] = issued(1) as [number];
    const address = freshAddr();
    const jobId = reserve(id, address);
    const hash = "cd".repeat(32);
    sign(jobId, hash);

    // Con un sobre sin resultado la tarea no se puede dar por fallida, y el arranque tampoco la toca.
    expect(journal.fail(jobId, new RelayerError("TX_TIMEOUT", "sin respuesta"))).toBe(false);
    expect(journal.recover()).toMatchObject({ aborted: 0, completed: 0, pending: { txHash: hash } });
    expect(invites.get(id)).toMatchObject({ status: "reserved", jobId, residentAddress: address });
    expect(events().map((event) => event.kind)).toEqual(["invites.issued", "invite.reserved"]);

    journal.resolve(hash, { state: "success", ledger: 777 });
    expect(invites.get(id)).toMatchObject({ status: "redeemed", residentAddress: address, txHash: hash, ledger: 777 });
    expect(events().at(-1)).toMatchObject({ kind: "invite.redeemed", detail: { jobId, address, txHash: hash, ledger: 777 } });
  });

  it("la red dice que el sobre falló o caducó: la invitación queda libre", () => {
    for (const resolution of [{ state: "failed", ledger: 778, txResult: "txFailed" }, { state: "expired" }] as const) {
      const { invites, journal, issued, reserve, sign, events } = fixture();
      const [id] = issued(1) as [number];
      const jobId = reserve(id, freshAddr());
      const hash = "ce".repeat(32);
      sign(jobId, hash);

      journal.resolve(hash, resolution);
      expect(journal.get(jobId)?.state).toBe("failed");
      expect(invites.get(id)).toMatchObject({ status: "issued", jobId: null, residentAddress: null });
      expect(events().at(-1)).toMatchObject({ kind: "invite.released", detail: { jobId, to: "issued" } });
    }
  });

  it("no se pudo saber (`needs_review`): sigue reservada, y queda canjeada o libre cuando quien opera cierra la tarea", () => {
    for (const applied of [true, false]) {
      const { invites, journal, issued, reserve, sign, events } = fixture();
      const [id] = issued(1) as [number];
      const address = freshAddr();
      const jobId = reserve(id, address);
      const hash = "cf".repeat(32);
      sign(jobId, hash);

      journal.resolve(hash, { state: "unknown" });
      expect(journal.get(jobId)?.state).toBe("needs_review");
      expect(invites.get(id)).toMatchObject({ status: "reserved", jobId, residentAddress: address });
      expect(events().map((event) => event.kind)).toEqual(["invites.issued", "invite.reserved"]);
      // Mientras tanto nadie más puede tomarla.
      expect(thrown(() => reserve(id, freshAddr())).code).toBe("INVITE_IN_USE");

      expect(journal.settleByOperator(jobId, applied ? { applied: true, ledger: 900 } : { applied: false })).toBe(true);
      if (applied) {
        expect(invites.get(id)).toMatchObject({ status: "redeemed", residentAddress: address, txHash: hash, ledger: 900 });
        expect(events().at(-1)).toMatchObject({ kind: "invite.redeemed", detail: { jobId, txHash: hash, ledger: 900 } });
      } else {
        expect(invites.get(id)).toMatchObject({ status: "issued", jobId: null, residentAddress: null });
        expect(events().at(-1)).toMatchObject({ kind: "invite.released", detail: { jobId, reason: "TX_EXPIRED", to: "issued" } });
      }
    }
  });

  it("anotar el canje y cerrar la tarea es una sola transacción: si lo primero falla, la tarea sigue abierta", () => {
    const { state, invites, journal, issued, reserve } = fixture();
    const [id] = issued(1) as [number];
    const jobId = reserve(id, freshAddr());

    const broken = vi.spyOn(state.audit, "append").mockImplementation(() => {
      throw new Error("no se pudo escribir la auditoría");
    });
    expect(() => journal.succeed(jobId, TX)).toThrow("no se pudo escribir la auditoría");
    expect(journal.get(jobId)?.state).toBe("accepted");
    expect(invites.get(id)?.status).toBe("reserved");

    broken.mockRestore();
    journal.succeed(jobId, TX);
    expect(journal.get(jobId)?.state).toBe("succeeded");
    expect(invites.get(id)?.status).toBe("redeemed");
  });

  it("las tareas que no son canjes no tocan ninguna invitación", () => {
    const { invites, journal, issued, events } = fixture();
    issued(2);
    const before = events().length;
    const deposit = journal.accept({ kind: "vault-deposit", scope: "vault-deposit", requestHash: "h", payload: encodePayload({}), ttlMs: HOUR });
    journal.succeed(deposit, TX);
    const failed = journal.accept({ kind: "faucet", scope: "faucet", requestHash: "h", payload: encodePayload({}), ttlMs: HOUR });
    journal.fail(failed, new RelayerError("RPC_UNREACHABLE", "x"));
    // Un canje cuya invitación ya no está reservada por él (no debería pasar) tampoco cambia nada.
    const orphan = journal.accept({ kind: REDEEM_JOB_KIND, scope: REDEEM_JOB_KIND, requestHash: "h", payload: encodePayload({}), ttlMs: HOUR });
    journal.succeed(orphan, TX);

    expect(events()).toHaveLength(before);
    expect(invites.counts()).toEqual({ issued: 2, reserved: 0, redeemed: 0, revoked: 0, expired: 0 });
  });

  it("cuando el diario borra la tarea de un canje terminado, la invitación conserva su resultado", () => {
    const { invites, journal, issued, reserve, clock } = fixture();
    const [id] = issued(1) as [number];
    const address = freshAddr();
    const jobId = reserve(id, address);
    journal.succeed(jobId, TX);

    clock.advance(HOUR + 1);
    expect(journal.purgeExpired(clock.now())).toBe(1);
    expect(journal.get(jobId)).toBeUndefined();
    expect(invites.get(id)).toMatchObject({
      status: "redeemed",
      jobId: null,
      residentAddress: address,
      txHash: TX.txHash,
      ledger: TX.ledger,
    });
  });

  it("un resultado sin hash o sin ledger no rompe nada: se anota lo que haya", () => {
    const { invites, journal, issued, reserve } = fixture();
    const [id] = issued(1) as [number];
    journal.succeed(reserve(id, freshAddr()), { txHash: 7, ledger: "x" });
    expect(invites.get(id)).toMatchObject({ status: "redeemed", txHash: null, ledger: null });
  });
});

describe("canjes rechazados", () => {
  it("[TM-INV-08] el rechazo de un código que existe deja un evento con el motivo, sin la dirección que lo intentó; uno que nadie emitió solo se cuenta", () => {
    const { invites, issued, events } = fixture();
    const [id] = issued(1) as [number];
    const before = events().length;

    invites.noteRejection(new InviteRejected("INVITE_EXPIRED", id), "req-7");
    expect(events().slice(before)).toEqual([
      { kind: "invite.rejected", actor: "client", subject: `invite:${id}`, requestId: "req-7", detail: { reason: "INVITE_EXPIRED" } },
    ]);
    expect(invites.unaudited).toEqual({ malformed: 0, unknown: 0 });

    invites.noteRejection(new InviteRejected("INVITE_NOT_FOUND", null), "req-8");
    invites.noteRejection(new InviteRejected("INVITE_NOT_FOUND", null));
    expect(invites.unaudited).toEqual({ malformed: 0, unknown: 2 });
    expect(events()).toHaveLength(before + 1);
  });
});

describe("revocación", () => {
  it("[TM-INV-02][TM-INV-08] por ids: las libres quedan revocadas; las que no existen, ya canjeadas o ya revocadas no cambian. Queda un evento por llamada", () => {
    const { invites, journal, issued, reserve, events, clock } = fixture();
    const [a, b, canjeada, d] = issued(4) as [number, number, number, number];
    journal.succeed(reserve(canjeada, freshAddr()), TX);
    const before = events().length;

    clock.advance(1_000);
    const result = invites.revoke({ ids: [b, a, b, canjeada, 404] }, { keyId: KEY_ID, requestId: "req-rev" });
    expect(result).toEqual({ revoked: [a, b], inFlight: [], unchanged: [canjeada, 404] });
    for (const id of [a, b]) {
      expect(invites.get(id)).toMatchObject({ status: "revoked", revokedAt: T0 + 1_000, revokedBy: KEY_ID });
    }
    expect(invites.get(canjeada)).toMatchObject({ status: "redeemed", revokedAt: null, revokedBy: null });
    expect(invites.get(d)?.status).toBe("issued");
    expect(events().slice(before)).toEqual([
      {
        kind: "invites.revoked",
        actor: `operator:${KEY_ID}`,
        subject: null,
        requestId: "req-rev",
        detail: { by: "ids", revoked: 2, inFlight: 0, ids: `${a}-${b}` },
      },
    ]);

    // Revocar otra vez no cambia nada: ni la fecha ni quién lo hizo.
    clock.advance(1_000);
    expect(invites.revoke({ ids: [a] }, { keyId: OTHER_KEY.id })).toEqual({ revoked: [], inFlight: [], unchanged: [a] });
    expect(invites.get(a)).toMatchObject({ revokedAt: T0 + 1_000, revokedBy: KEY_ID });
    expect(events().at(-1)).toMatchObject({ actor: `operator:${OTHER_KEY.id}`, detail: { by: "ids", revoked: 0, inFlight: 0, ids: "" } });
  });

  it("por lote, por llave emisora o todo lo pendiente: solo toca lo que todavía no está canjeado ni revocado", () => {
    const { invites, journal, issue, idsOf, reserve, events } = fixture();
    const first = issue(3);
    const second = issue(2);
    const others = issue(2, { issuerKeyId: OTHER_KEY.id });
    const [f1, f2, f3] = idsOf(first.batchId) as [number, number, number];
    journal.succeed(reserve(f1, freshAddr()), TX);

    // Un lote.
    expect(invites.revoke({ batchId: first.batchId }, { keyId: KEY_ID })).toEqual({ revoked: [f2, f3], inFlight: [], unchanged: [] });
    expect(events().at(-1)).toEqual({
      kind: "invites.revoked",
      actor: `operator:${KEY_ID}`,
      subject: `batch:${first.batchId}`,
      requestId: null,
      detail: { by: "batch", revoked: 2, inFlight: 0, ids: `${f2}-${f3}` },
    });
    expect(invites.counts({ batchId: first.batchId })).toEqual({ issued: 0, reserved: 0, redeemed: 1, revoked: 2, expired: 0 });
    // Un lote que no existe: no revoca nada, y aun así queda constancia de que se pidió.
    expect(invites.revoke({ batchId: "f".repeat(16) }, { keyId: KEY_ID })).toEqual({ revoked: [], inFlight: [], unchanged: [] });
    expect(events().at(-1)).toMatchObject({ subject: `batch:${"f".repeat(16)}`, detail: { revoked: 0, inFlight: 0, ids: "" } });

    // Todo lo que emitió una llave.
    expect(invites.revoke({ issuerKeyId: OTHER_KEY.id }, { keyId: KEY_ID }).revoked).toEqual(idsOf(others.batchId));
    expect(events().at(-1)).toMatchObject({ subject: null, detail: { by: "issuer", issuerKeyId: OTHER_KEY.id, revoked: 2 } });
    expect(invites.counts({ batchId: second.batchId }).issued).toBe(2);

    // Todo lo pendiente.
    expect(invites.revoke({ all: true }, { keyId: KEY_ID }).revoked).toEqual(idsOf(second.batchId));
    expect(events().at(-1)).toMatchObject({ subject: null, detail: { by: "all", revoked: 2 } });
    expect(invites.counts()).toEqual({ issued: 0, reserved: 0, redeemed: 1, revoked: 6, expired: 0 });
    expect(invites.revoke({ all: true }, { keyId: KEY_ID })).toEqual({ revoked: [], inFlight: [], unchanged: [] });
  });

  it("revocar una invitación con su canje en curso la deja marcada: termina canjeada si el canje se aplica, y revocada si no", () => {
    for (const applies of [true, false]) {
      const { invites, journal, issued, reserve, events, clock } = fixture();
      const [id, libre] = issued(2) as [number, number];
      const address = freshAddr();
      const jobId = reserve(id, address);

      clock.advance(500);
      expect(invites.revoke({ all: true }, { keyId: KEY_ID })).toEqual({ revoked: [libre], inFlight: [id], unchanged: [] });
      expect(invites.get(id)).toMatchObject({ status: "reserved", jobId, residentAddress: address, revokedAt: T0 + 500, revokedBy: KEY_ID });
      expect(events().at(-1)).toMatchObject({ detail: { by: "all", revoked: 1, inFlight: 1, ids: `${id}-${libre}` } });
      // Ya marcada, otra revocación no la cuenta otra vez.
      expect(invites.revoke({ ids: [id] }, { keyId: KEY_ID })).toEqual({ revoked: [], inFlight: [], unchanged: [id] });

      if (applies) {
        journal.succeed(jobId, TX);
        expect(invites.get(id)).toMatchObject({ status: "redeemed", residentAddress: address, txHash: TX.txHash });
      } else {
        journal.fail(jobId, new RelayerError("TX_FAILED", "falló"));
        expect(invites.get(id)).toMatchObject({ status: "revoked", jobId: null, residentAddress: null, revokedAt: T0 + 500, revokedBy: KEY_ID });
        expect(events().at(-1)).toMatchObject({ kind: "invite.released", detail: { jobId, reason: "TX_FAILED", to: "revoked" } });
        expect(thrown(() => reserve(id, freshAddr())).code).toBe("INVITE_REVOKED");
      }
    }
  });

  it("[TM-INV-02] `haltReason`: el canje de una tarea ya no debe seguir si revocaron su invitación o se retiró la llave que la emitió", () => {
    const { state, invites, journal, issued, reserve, sign } = fixture();
    const [revoked, both, fine] = issued(3) as [number, number, number];
    const [retired] = issued(1, { issuerKeyId: OTHER_KEY.id }) as [number];
    const jobs = {
      revoked: reserve(revoked, freshAddr()),
      retired: reserve(retired, freshAddr()),
      both: reserve(both, freshAddr()),
      fine: reserve(fine, freshAddr()),
    };
    // Recién reservadas, los cuatro canjes pueden seguir.
    for (const jobId of Object.values(jobs)) expect(invites.haltReason(jobId)).toBeUndefined();

    expect(invites.revoke({ ids: [revoked] }, { keyId: KEY_ID })).toEqual({ revoked: [], inFlight: [revoked], unchanged: [] });
    state.operatorKeys.sync([operatorKey(), { ...OTHER_KEY, status: "retired" }]);
    expect(invites.haltReason(jobs.revoked)).toBeInstanceOf(InviteRejected);
    expect(invites.haltReason(jobs.revoked)).toMatchObject({ code: "INVITE_REVOKED", inviteId: revoked });
    expect(invites.haltReason(jobs.retired)).toMatchObject({ code: "INVITE_ISSUER_RETIRED", inviteId: retired });
    expect(invites.haltReason(jobs.fine)).toBeUndefined();
    // Revocada y, además, de una llave que se retira después: manda la revocación.
    invites.revoke({ ids: [both] }, { keyId: KEY_ID });
    state.operatorKeys.sync([{ ...operatorKey(), status: "retired" }, { ...OTHER_KEY, status: "retired" }]);
    expect(invites.haltReason(jobs.both)).toMatchObject({ code: "INVITE_REVOKED", inviteId: both });
    expect(invites.haltReason(jobs.fine)).toMatchObject({ code: "INVITE_ISSUER_RETIRED", inviteId: fine });

    // Es lo mismo que veta el reenvío de su sobre en la recuperación.
    sign(jobs.revoked, "a1".repeat(32));
    const [attempt] = journal.attempts(jobs.revoked);
    if (attempt === undefined) throw new Error("la tarea debería tener su sobre");
    expect(journal.mayResend(attempt)).toBe(false);
    expect(journal.mayResend({ ...attempt, jobId: 9_999 })).toBe(true);

    // Cerrada la tarea, de ella ya no depende ninguna invitación.
    journal.resolve(attempt.txHash, { state: "expired" });
    expect(invites.get(revoked)).toMatchObject({ status: "revoked", jobId: null });
    expect(invites.haltReason(jobs.revoked)).toBeUndefined();
    expect(invites.haltReason(9_999)).toBeUndefined();
  });

  it("`haltReason`: una invitación que vence con su canje en curso no lo detiene, y el sobre de ese canje se sigue reenviando", () => {
    const { invites, journal, issued, reserve, sign, clock } = fixture();
    const [id] = issued(1, { expiresAt: T0 + HOUR }) as [number];
    const jobId = reserve(id, freshAddr());
    sign(jobId, "b2".repeat(32));
    clock.advance(2 * HOUR);

    expect(invites.haltReason(jobId)).toBeUndefined();
    const [attempt] = journal.attempts(jobId);
    if (attempt === undefined) throw new Error("la tarea debería tener su sobre");
    expect(journal.mayResend(attempt)).toBe(true);
    // Una tarea que no es un canje tampoco tiene quien la vete.
    journal.resolve(attempt.txHash, { state: "expired" });
    const other = journal.accept({ kind: "faucet", scope: "faucet", requestHash: "h", payload: encodePayload({}), ttlMs: HOUR });
    sign(other, "c3".repeat(32));
    expect(journal.mayResend(journal.attempts(other)[0] ?? attempt)).toBe(true);
  });

  it("si la lista de ids no cabe en el evento, no se copia: queda en cada invitación quién la revocó y cuándo", () => {
    const { invites, issued, events } = fixture();
    const ids = [...issued(500), ...issued(500), ...issued(500)];
    const odd = ids.filter((id) => id % 2 === 1);
    expect(compactIds(odd).length).toBeGreaterThan(2_000);

    expect(invites.revoke({ ids: odd }, { keyId: KEY_ID }).revoked).toHaveLength(750);
    expect(events().at(-1)).toMatchObject({ kind: "invites.revoked", detail: { by: "ids", revoked: 750, inFlight: 0, ids: null } });
    expect(invites.counts()).toMatchObject({ issued: 750, revoked: 750 });
    expect(invites.list({ status: "revoked", limit: 1 })[0]).toMatchObject({ revokedBy: KEY_ID });
  });
});

describe("compactIds", () => {
  it("resume una lista de ids en rangos, ordenada y sin repetidos", () => {
    expect(compactIds([3, 4, 5, 9])).toBe("3-5,9");
    expect(compactIds([])).toBe("");
    expect(compactIds([7])).toBe("7");
    expect(compactIds([5, 3, 4, 4, 9, 1, 1])).toBe("1,3-5,9");
    expect(compactIds([1, 2])).toBe("1-2");
    expect(compactIds([10, 12, 14])).toBe("10,12,14");
    expect(compactIds(Array.from({ length: 500 }, (_, i) => i + 1))).toBe("1-500");
  });
});
