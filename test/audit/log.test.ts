/**
 * Registro de auditoría (src/audit/log.ts): solo inserción y cadena de hashes.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AUDIT_GENESIS, AuditLog, auditRowHash } from "../../src/audit/log.js";
import { transaction } from "../../src/db/tx.js";
import { fakeClock, freshDatabase } from "../helpers/db.js";

const T0 = Date.UTC(2026, 11, 9, 15, 0, 0);

function setup() {
  const db = freshDatabase();
  const clock = fakeClock(T0);
  const audit = new AuditLog(db, { now: clock.now });
  return { db, clock, audit };
}

/** Lo que haría alguien con acceso al archivo: quitar los triggers y tocar las filas. */
function dropTriggers(db: ReturnType<typeof freshDatabase>): void {
  db.exec("DROP TRIGGER audit_events_no_update");
  db.exec("DROP TRIGGER audit_events_no_delete");
}

describe("cadena de eventos", () => {
  it("[TM-INV-08] cada evento guarda el hash del anterior; el primero parte de 32 bytes a cero", () => {
    const { audit, clock } = setup();
    expect(audit.head()).toEqual({ count: 0, head: null });
    expect(audit.verify()).toEqual({ ok: true, count: 0, head: null });

    const first = audit.append({ kind: "invites.issued", actor: "operator:op-1", subject: "batch:b1", requestId: "req-1", detail: { count: 3 } });
    clock.advance(1_000);
    const second = audit.append({ kind: "invite.reserved", actor: "client", subject: "invite:1", detail: { jobId: 7 } });
    clock.advance(1_000);
    const third = audit.append({ kind: "invite.redeemed", actor: "relayer", subject: "invite:1" });

    expect(first).toMatchObject({ id: 1, at: T0, kind: "invites.issued", actor: "operator:op-1", subject: "batch:b1", requestId: "req-1", detail: { count: 3 } });
    expect(first.prevHash).toBe(AUDIT_GENESIS.toString("hex"));
    expect(second).toMatchObject({ id: 2, at: T0 + 1_000, requestId: null, prevHash: first.hash });
    expect(third).toMatchObject({ id: 3, subject: "invite:1", detail: {}, prevHash: second.hash });
    expect(new Set([first.hash, second.hash, third.hash]).size).toBe(3);

    expect(audit.head()).toEqual({ count: 3, head: third.hash });
    expect(audit.verify()).toEqual({ ok: true, count: 3, head: third.hash });
    expect(audit.tail(2).map((e) => e.id)).toEqual([2, 3]);
    expect(audit.tail(10)).toEqual([first, second, third]);
  });

  it("el hash de una fila es SHA-256(prev_hash || JSON canónico de la fila), y se puede recalcular fuera", () => {
    const { audit } = setup();
    const e = audit.append({ kind: "invites.revoked", actor: "operator:op-1", detail: { z: 1, a: [2, 1], revoked: [4, 5] } });
    // Claves ordenadas en todos los niveles; `detail` va como el texto guardado.
    const detail = '{"a":[2,1],"revoked":[4,5],"z":1}';
    const canonical = JSON.stringify({ actor: "operator:op-1", at: T0, detail, id: 1, kind: "invites.revoked", requestId: null, subject: null });
    const expected = createHash("sha256").update(AUDIT_GENESIS).update(canonical, "utf8").digest("hex");
    expect(e.hash).toBe(expected);
    expect(auditRowHash(AUDIT_GENESIS, { id: 1, at: T0, kind: "invites.revoked", actor: "operator:op-1", subject: null, requestId: null, detail }).toString("hex")).toBe(expected);
  });

  it("[TM-INV-08] la tabla no admite UPDATE ni DELETE", () => {
    const { db, audit } = setup();
    audit.append({ kind: "invites.issued", actor: "operator:op-1", subject: "batch:b1" });
    expect(() => db.prepare("UPDATE audit_events SET actor = 'otro' WHERE id = 1").run()).toThrow(/solo insercion: no admite UPDATE/);
    expect(() => db.prepare("DELETE FROM audit_events WHERE id = 1").run()).toThrow(/solo insercion: no admite DELETE/);
    expect(() => db.exec("DELETE FROM audit_events")).toThrow(/solo insercion/);
    expect(() => db.prepare("UPDATE OR REPLACE audit_events SET id = 1 WHERE id = 1").run()).toThrow(/solo insercion/);
    // Tampoco reemplazando la fila: REPLACE la borraría sin pasar por el trigger de DELETE.
    const replace = "INSERT OR REPLACE INTO audit_events (id, at, kind, actor, detail, prev_hash, hash) VALUES (1, 1, 'x', 'y', '{}', ?, ?)";
    expect(() => db.prepare(replace).run([AUDIT_GENESIS, AUDIT_GENESIS])).toThrow(/no admite reemplazar una fila/);
    expect(() => db.prepare(replace.replace("INSERT OR REPLACE", "REPLACE")).run([AUDIT_GENESIS, AUDIT_GENESIS])).toThrow(
      /no admite reemplazar una fila/,
    );
    expect(audit.tail(5)).toMatchObject([{ id: 1, actor: "operator:op-1", subject: "batch:b1" }]);
    expect(audit.verify()).toMatchObject({ ok: true, count: 1 });
  });

  it("un evento se deshace con la transacción en la que se escribió", () => {
    const { db, audit } = setup();
    audit.append({ kind: "invites.issued", actor: "operator:op-1" });
    expect(() =>
      transaction(db, () => {
        audit.append({ kind: "invite.reserved", actor: "client", subject: "invite:1" });
        expect(audit.head().count).toBe(2);
        throw new Error("algo falló después");
      }),
    ).toThrow("algo falló después");
    expect(audit.head().count).toBe(1);
    // El siguiente reutiliza el número: la cadena no tiene huecos.
    expect(audit.append({ kind: "invite.rejected", actor: "client", subject: "invite:1" }).id).toBe(2);
    expect(audit.verify()).toMatchObject({ ok: true, count: 2 });
  });
});

describe("[TM-INV-08] alterar una fila rompe la verificación", () => {
  function chain(n = 5) {
    const ctx = setup();
    for (let i = 1; i <= n; i += 1) {
      ctx.audit.append({ kind: "invite.reserved", actor: "client", subject: `invite:${i}`, detail: { jobId: i } });
      ctx.clock.advance(1_000);
    }
    return ctx;
  }

  it.each([
    ["el actor", "UPDATE audit_events SET actor = 'operator:otro' WHERE id = 3"],
    ["el sujeto", "UPDATE audit_events SET subject = 'invite:99' WHERE id = 3"],
    ["el detalle", "UPDATE audit_events SET detail = '{\"jobId\":99}' WHERE id = 3"],
    ["la fecha", "UPDATE audit_events SET at = at + 1 WHERE id = 3"],
    ["el tipo", "UPDATE audit_events SET kind = 'invite.redeemed' WHERE id = 3"],
    ["el id de la petición", "UPDATE audit_events SET request_id = 'otra' WHERE id = 3"],
  ])("cambiar %s de una fila", (_name, sql) => {
    const { db, audit } = chain();
    dropTriggers(db);
    db.exec(sql);
    expect(audit.verify()).toEqual({ ok: false, verified: 2, brokenAt: 3, reason: "su contenido no corresponde a su hash" });
  });

  it("recalcular el hash de la fila alterada no basta: la siguiente ya no encadena", () => {
    const { db, audit } = chain();
    dropTriggers(db);
    const before = audit.tail(5);
    const row = before[2]!;
    const forged = auditRowHash(Buffer.from(row.prevHash, "hex"), {
      id: 3,
      at: row.at,
      kind: row.kind,
      actor: "operator:otro",
      subject: row.subject,
      requestId: row.requestId,
      detail: JSON.stringify(row.detail),
    });
    db.prepare("UPDATE audit_events SET actor = 'operator:otro', hash = ? WHERE id = 3").run([forged]);
    expect(audit.verify()).toEqual({ ok: false, verified: 3, brokenAt: 4, reason: "su prev_hash no es el hash de la fila anterior" });
  });

  it("quitar una fila de en medio", () => {
    const { db, audit } = chain();
    dropTriggers(db);
    db.exec("DELETE FROM audit_events WHERE id = 2");
    expect(audit.verify()).toEqual({
      ok: false,
      verified: 1,
      brokenAt: 3,
      reason: "después del evento 1 viene el 3: falta al menos una fila",
    });
  });

  it("recortar el final no se ve desde dentro; con un punto de control guardado fuera, sí", () => {
    const { db, audit } = chain();
    const checkpoint = audit.head();
    expect(audit.verify(checkpoint)).toMatchObject({ ok: true, count: 5 });

    dropTriggers(db);
    db.exec("DELETE FROM audit_events WHERE id > 3");
    // La cadena que queda es coherente…
    expect(audit.verify()).toMatchObject({ ok: true, count: 3 });
    // …pero ya no llega hasta el punto de control.
    expect(audit.verify(checkpoint)).toEqual({
      ok: false,
      verified: 3,
      brokenAt: null,
      reason: "el punto de control dice que había 5 eventos y ahora hay 3: la cadena fue recortada",
    });
  });

  it("reescribir la cadena entera tampoco pasa un punto de control anterior", () => {
    const { db, audit, clock } = chain(3);
    const checkpoint = audit.head();
    dropTriggers(db);
    db.exec("DELETE FROM audit_events");
    for (let i = 1; i <= 4; i += 1) {
      audit.append({ kind: "invite.reserved", actor: "client", subject: `invite:${i}`, detail: { jobId: i + 100 } });
      clock.advance(1_000);
    }
    expect(audit.verify()).toMatchObject({ ok: true, count: 4 });
    expect(audit.verify(checkpoint)).toEqual({
      ok: false,
      verified: 4,
      brokenAt: null,
      reason: "el evento 3 no tiene el hash del punto de control: la cadena fue reescrita",
    });
    // Un punto de control de cuando no había eventos no dice nada; uno en mayúsculas vale igual.
    expect(audit.verify({ count: 0, head: null })).toMatchObject({ ok: true });
    const now = audit.head();
    expect(audit.verify({ count: now.count, head: now.head!.toUpperCase() })).toMatchObject({ ok: true });
  });

  it("verifica cadenas más largas que una página de lectura", () => {
    const { audit } = chain(1_203);
    expect(audit.verify()).toMatchObject({ ok: true, count: 1_203 });
    expect(audit.head().count).toBe(1_203);
  });
});

describe("[TM-INV-08] una fila que no está en la cadena rompe la verificación", () => {
  const OUTSIDE = "está fuera de la cadena, que empieza en el evento 1";
  /** 2^60: un entero que SQLite guarda y que no cabe en un número de JavaScript. */
  const HUGE = "1152921504606846976";

  function chain(n: number) {
    const ctx = setup();
    for (let i = 1; i <= n; i += 1) {
      ctx.audit.append({ kind: "invite.reserved", actor: "client", subject: `invite:${i}`, detail: { jobId: i } });
      ctx.clock.advance(1_000);
    }
    return ctx;
  }

  /**
   * Un INSERT corriente, de los que la tabla admite sin quitar ningún trigger,
   * con el id que se quiera. `prevHash` es SQL: por defecto, 32 bytes a cero.
   */
  function plant(db: ReturnType<typeof freshDatabase>, id: string, at = "1", prevHash = "zeroblob(32)"): void {
    db.exec(
      `INSERT INTO audit_events (id, at, kind, actor, detail, prev_hash, hash) VALUES (${id}, ${at}, 'invites.revoked', 'operator:op-1', '{}', ${prevHash}, zeroblob(32))`,
    );
  }

  it("un id 0 o negativo: la cadena cuadra entera y aun así la tabla no está íntegra, con punto de control o sin él", () => {
    const { db, audit } = chain(5);
    const checkpoint = audit.head();
    expect(audit.verify(checkpoint)).toMatchObject({ ok: true, count: 5 });

    plant(db, "0");
    // Ni la cuenta ni la cabeza cambian: el punto de control que se publica no lo delata.
    expect(audit.head()).toEqual(checkpoint);
    const one = { ok: false, verified: 5, brokenAt: 0, reason: `${OUTSIDE} (1 fila con id menor que 1)` };
    expect(audit.verify()).toEqual(one);
    expect(audit.verify(checkpoint)).toEqual(one);

    // Con varias dice cuántas son y nombra la primera.
    plant(db, "-7");
    expect(audit.verify()).toEqual({ ok: false, verified: 5, brokenAt: -7, reason: `${OUTSIDE} (2 filas con id menor que 1)` });
    // También el id más bajo que SQLite guarda, que no cabe en un número: se nombra exacto, como `bigint`.
    plant(db, "-9223372036854775808");
    expect(audit.verify()).toEqual({ ok: false, verified: 5, brokenAt: -(2n ** 63n), reason: `${OUTSIDE} (3 filas con id menor que 1)` });
    // El evento siguiente se encadena como siempre, y la tabla sigue sin estar íntegra.
    expect(audit.append({ kind: "invite.rejected", actor: "client", subject: "invite:1" }).id).toBe(6);
    expect(audit.verify()).toMatchObject({ ok: false, verified: 6, brokenAt: -(2n ** 63n) });
  });

  it("una tabla que solo tiene filas fuera de la cadena no es una auditoría sin eventos", () => {
    const { db, audit } = setup();
    expect(audit.verify()).toEqual({ ok: true, count: 0, head: null });
    plant(db, "-4");
    expect(audit.verify()).toEqual({ ok: false, verified: 0, brokenAt: -4, reason: `${OUTSIDE} (1 fila con id menor que 1)` });
  });

  it("una cadena rota se dice antes que una fila fuera de ella", () => {
    const { db, audit } = chain(5);
    plant(db, "0");
    dropTriggers(db);
    db.exec("DELETE FROM audit_events WHERE id = 2");
    expect(audit.verify()).toEqual({ ok: false, verified: 1, brokenAt: 3, reason: "después del evento 1 viene el 3: falta al menos una fila" });
  });

  it("un salto al final, también a un id que no cabe en un número", () => {
    const jump = chain(5);
    plant(jump.db, "7");
    expect(jump.audit.verify()).toEqual({ ok: false, verified: 5, brokenAt: 7, reason: "después del evento 5 viene el 7: falta al menos una fila" });

    // Leerlo como número haría lanzar a `node:sqlite`; aquí se nombra, exacto.
    const far = chain(5);
    plant(far.db, HUGE);
    expect(far.audit.verify()).toEqual({
      ok: false,
      verified: 5,
      brokenAt: 2n ** 60n,
      reason: `después del evento 5 viene el ${HUGE}: falta al menos una fila`,
    });
  });

  it("una fila encadenada con una fecha que no cabe en un número no se da por buena ni corta la verificación", () => {
    const { db, audit } = chain(5);
    plant(db, "6", HUGE, "(SELECT hash FROM audit_events WHERE id = 5)");
    expect(audit.verify()).toEqual({
      ok: false,
      verified: 5,
      brokenAt: 6,
      reason: `su fecha (${HUGE}) no es una que el relayer pueda haber escrito`,
    });
  });
});
