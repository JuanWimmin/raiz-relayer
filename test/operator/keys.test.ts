/**
 * Llaves del operador (src/operator/keys.ts): la configuración `OPERATOR_KEYS`
 * y su reflejo en la base al arrancar.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { OPERATOR_KEYS_MAX, OperatorKeysError, parseOperatorKeys } from "../../src/operator/keys.js";
import { KEY_ID, VECTOR, operatorFixture, operatorKey } from "../helpers/operator.js";

const pub = (): string => Keypair.random().publicKey();

function expectKeysError(fn: () => unknown): OperatorKeysError {
  let thrown: unknown;
  try {
    fn();
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBeInstanceOf(OperatorKeysError);
  return thrown as OperatorKeysError;
}

describe("OPERATOR_KEYS", () => {
  it("sin valor, vacío o con un arreglo vacío no hay llaves", () => {
    expect(parseOperatorKeys(undefined)).toEqual([]);
    expect(parseOperatorKeys("")).toEqual([]);
    expect(parseOperatorKeys("  \n")).toEqual([]);
    expect(parseOperatorKeys("[]")).toEqual([]);
  });

  it("un arreglo de { id, publicKey, purpose, status }", () => {
    const second = pub();
    const raw = JSON.stringify([operatorKey(), { id: "op.b_2", publicKey: second, purpose: "invites", status: "retired" }]);
    expect(parseOperatorKeys(raw)).toEqual([
      { id: KEY_ID, publicKey: VECTOR.publicKey, purpose: "invites", status: "active" },
      { id: "op.b_2", publicKey: second, purpose: "invites", status: "retired" },
    ]);
  });

  it.each([
    ["no es JSON", "{", "no es JSON válido"],
    ["no es un arreglo", JSON.stringify(operatorKey()), "OPERATOR_KEYS inválido"],
    ["falta un campo", JSON.stringify([{ id: "a", publicKey: VECTOR.publicKey, purpose: "invites" }]), "status"],
    ["un campo de más", JSON.stringify([{ ...operatorKey(), secret: "x" }]), "OPERATOR_KEYS inválido"],
    ["id vacío", JSON.stringify([operatorKey({ id: "" })]), "id inválido"],
    ["id con espacios", JSON.stringify([operatorKey({ id: "op 1" })]), "id inválido"],
    ["id demasiado largo", JSON.stringify([operatorKey({ id: "x".repeat(65) })]), "id inválido"],
    ["la clave pública no es una G…", JSON.stringify([operatorKey({ publicKey: "GAAAA" })]), "clave pública de Stellar"],
    ["la clave es un contrato", JSON.stringify([operatorKey({ publicKey: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM" })]), "clave pública de Stellar"],
    ["status desconocido", JSON.stringify([{ ...operatorKey(), status: "revoked" }]), "status debe ser"],
    ["propósito con mayúsculas", JSON.stringify([operatorKey({ purpose: "Invites" })]), "purpose inválido"],
  ])("rechaza: %s", (_name, raw, fragment) => {
    expect(expectKeysError(() => parseOperatorKeys(raw)).message).toContain(fragment);
  });

  it("rechaza ids repetidos, claves repetidas y más llaves que el tope", () => {
    expect(expectKeysError(() => parseOperatorKeys(JSON.stringify([operatorKey(), operatorKey({ publicKey: pub() })]))).message).toContain(
      `repite el id "${KEY_ID}"`,
    );
    expect(expectKeysError(() => parseOperatorKeys(JSON.stringify([operatorKey(), operatorKey({ id: "otra" })]))).message).toContain(
      "repite una clave pública",
    );
    const many = Array.from({ length: OPERATOR_KEYS_MAX + 1 }, (_, i) => operatorKey({ id: `op-${i}`, publicKey: pub() }));
    expect(expectKeysError(() => parseOperatorKeys(JSON.stringify(many))).message).toContain(`como máximo ${OPERATOR_KEYS_MAX} llaves`);
    expect(parseOperatorKeys(JSON.stringify(many.slice(1)))).toHaveLength(OPERATOR_KEYS_MAX);
  });

  it("el mensaje de error no repite lo que había en la variable", () => {
    const secretLooking = Keypair.random().secret();
    const e = expectKeysError(() => parseOperatorKeys(JSON.stringify([operatorKey({ publicKey: secretLooking })])));
    expect(e.message).not.toContain(secretLooking);
    expect(expectKeysError(() => parseOperatorKeys(`[{"id": ${secretLooking}`)).message).not.toContain(secretLooking);
  });

  it("una clave secreta puesta como id no se acepta: el id sale en logs, en la auditoría y en las respuestas", () => {
    const secretLooking = Keypair.random().secret();
    // Con la suma de control rota sigue teniendo la forma de una clave secreta: tampoco.
    const mistyped = `${secretLooking.slice(0, -1)}Z`;
    for (const id of [secretLooking, mistyped]) {
      const e = expectKeysError(() => parseOperatorKeys(JSON.stringify([operatorKey({ id })])));
      expect(e.message).toContain("id no puede tener la forma de una clave secreta");
      expect(e.message).not.toContain(id);
      // Repetida, el error de "repite el id" no llega a nombrarla.
      const twice = expectKeysError(() => parseOperatorKeys(JSON.stringify([operatorKey({ id }), operatorKey({ id, publicKey: pub() })])));
      expect(twice.message).not.toContain(id);
    }
    // Un id corriente que empieza por S sigue valiendo.
    expect(parseOperatorKeys(JSON.stringify([operatorKey({ id: "SUR-2026" })]))).toHaveLength(1);
  });
});

describe("reflejo en la base al arrancar", () => {
  it("una llave nueva se añade y queda dicho en la auditoría", () => {
    const { keys, audit, clock } = operatorFixture();
    expect(keys.list()).toEqual([
      { id: KEY_ID, publicKey: VECTOR.publicKey, purpose: "invites", status: "active", firstSeenAt: clock.now(), retiredAt: null },
    ]);
    expect(keys.get(KEY_ID)?.status).toBe("active");
    expect(keys.get("otra")).toBeUndefined();
    expect(keys.hasActive("invites")).toBe(true);
    expect(keys.hasActive("otra-cosa")).toBe(false);
    expect(audit.tail(5)).toMatchObject([
      { kind: "operator_key.added", actor: "relayer", subject: `key:${KEY_ID}`, detail: { publicKey: VECTOR.publicKey, purpose: "invites", status: "active" } },
    ]);
  });

  it("repetir la misma configuración no cambia nada ni escribe eventos", () => {
    const { keys, audit } = operatorFixture();
    expect(keys.sync([operatorKey()])).toEqual({ added: [], retired: [] });
    expect(audit.head().count).toBe(1);
  });

  it("sin llaves configuradas no hay ninguna activa", () => {
    const { keys, audit } = operatorFixture([]);
    expect(keys.list()).toEqual([]);
    expect(keys.hasActive("invites")).toBe(false);
    expect(audit.head().count).toBe(0);
  });

  it("[TM-OP-04] una llave que pasa a `retired` queda retirada, con su fecha", () => {
    const { keys, audit, clock } = operatorFixture();
    const t0 = clock.now();
    clock.advance(60_000);
    expect(keys.sync([operatorKey({ status: "retired" })])).toEqual({ added: [], retired: [KEY_ID] });
    expect(keys.get(KEY_ID)).toMatchObject({ status: "retired", firstSeenAt: t0, retiredAt: t0 + 60_000 });
    expect(keys.hasActive("invites")).toBe(false);
    expect(audit.tail(1)).toMatchObject([{ kind: "operator_key.retired", actor: "relayer", subject: `key:${KEY_ID}`, detail: { reason: "config" } }]);
    // Seguir declarándola retirada no vuelve a escribir nada.
    expect(keys.sync([operatorKey({ status: "retired" })])).toEqual({ added: [], retired: [] });
    expect(keys.get(KEY_ID)?.retiredAt).toBe(t0 + 60_000);
  });

  it("[TM-OP-04] una llave activa que desaparece de la configuración queda retirada", () => {
    const { keys, audit } = operatorFixture();
    const replacement = operatorKey({ id: "op-2027-01", publicKey: pub() });
    expect(keys.sync([replacement])).toEqual({ added: ["op-2027-01"], retired: [KEY_ID] });
    expect(keys.get(KEY_ID)?.status).toBe("retired");
    expect(keys.get("op-2027-01")?.status).toBe("active");
    expect(audit.tail(2).map((e) => [e.kind, e.subject, e.detail["reason"] ?? null])).toEqual([
      ["operator_key.added", "key:op-2027-01", null],
      ["operator_key.retired", `key:${KEY_ID}`, "absent"],
    ]);
    // La fila de la retirada no se borra: sus invitaciones siguen apuntando a ella.
    expect(keys.list().map((k) => k.id)).toEqual([KEY_ID, "op-2027-01"].sort());
  });

  it("[TM-OP-04] una llave retirada no puede reactivarse por configuración: el arranque falla y no cambia nada", () => {
    const { keys, audit } = operatorFixture();
    keys.sync([operatorKey({ status: "retired" })]);
    const events = audit.head().count;
    const other = operatorKey({ id: "op-nueva", publicKey: pub() });

    const e = expectKeysError(() => keys.sync([other, operatorKey({ status: "active" })]));
    expect(e.message).toContain(`La llave "${KEY_ID}" está retirada y no puede volver a activarse`);
    // Todo o nada: la llave nueva que venía en la misma configuración tampoco entró.
    expect(keys.get(KEY_ID)?.status).toBe("retired");
    expect(keys.get("op-nueva")).toBeUndefined();
    expect(audit.head().count).toBe(events);

    // Retirada por ausencia: tampoco vuelve.
    const fresh = operatorFixture();
    fresh.keys.sync([]);
    expectKeysError(() => fresh.keys.sync([operatorKey()]));
    expect(fresh.keys.get(KEY_ID)?.status).toBe("retired");
  });

  it("una llave puede llegar ya retirada: consta, y nunca estuvo activa", () => {
    const { keys, clock } = operatorFixture([operatorKey({ status: "retired" })]);
    expect(keys.get(KEY_ID)).toMatchObject({ status: "retired", retiredAt: clock.now() });
    expect(keys.hasActive("invites")).toBe(false);
  });

  it("un id no cambia de clave pública ni de propósito, y una clave pública no cambia de id", () => {
    const { keys, audit } = operatorFixture();
    const events = audit.head().count;
    expect(expectKeysError(() => keys.sync([operatorKey({ publicKey: pub() })])).message).toContain("ya consta con otra clave pública");
    expect(expectKeysError(() => keys.sync([operatorKey({ purpose: "otra-cosa" })])).message).toContain('ya consta con el propósito "invites"');
    expect(expectKeysError(() => keys.sync([operatorKey({ id: "otro-id" })])).message).toContain(`ya consta con el id "${KEY_ID}"`);
    expect(keys.list()).toHaveLength(1);
    expect(keys.get(KEY_ID)?.status).toBe("active");
    expect(audit.head().count).toBe(events);
  });

  it("dentro de una transacción ajena, el reflejo se une a ella", () => {
    const { keys, db } = operatorFixture();
    db.exec("BEGIN IMMEDIATE");
    keys.sync([operatorKey({ status: "retired" })]);
    db.exec("ROLLBACK");
    expect(keys.get(KEY_ID)?.status).toBe("active");
  });
});
