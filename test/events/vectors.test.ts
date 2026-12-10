/**
 * Los decodificadores de v2 (src/events/decode.ts) contra los vectores de los
 * contratos.
 *
 * De dónde salen los vectores. test/fixtures/vectors/events.json y
 * payment_v2.json son copias byte a byte de contracts/vectors/ del monorepo de
 * RAÍZ en el commit b828ee0 ("C6 — upgrade y version() en los cinco contratos,
 * con CT-UPG sobre el Wasm compilado", PR #16). Los escribe el test
 * `vectors` de contracts/vectors ejercitando los contratos de verdad; nadie los
 * edita a mano. El primer test de abajo falla si una copia deja de ser esa.
 *
 * Cómo se actualizan, cuando cambien los contratos:
 *  1. en el monorepo, desde contracts/: `UPDATE_VECTORS=1 cargo test -p raiz-vectors`;
 *  2. copiar contracts/vectors/events.json y payment_v2.json a test/fixtures/vectors/,
 *     tal cual (.gitattributes los fija en LF: un editor que les cambie los fines
 *     de línea cambia su SHA-256);
 *  3. poner aquí su SHA-256 nuevo (`sha256sum`) y el commit del monorepo;
 *  4. correr estos tests. Si un evento cambió de forma, su decodificador cambia
 *     con él, y con una versión nueva: un contrato desplegado sigue emitiendo la
 *     forma de antes.
 *
 * Lo que se espera de cada evento sale del mismo archivo (`expectedOf`): el
 * territorio y, por su nombre en camelCase, los demás temas y todos los datos.
 */
import { createHash } from "node:crypto";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { EventDecodeError, canDecode, decodeEvent } from "../../src/events/decode.js";
import { configuredEventSources } from "../../src/events/sources.js";
import { testConfig } from "../helpers/app.js";
import { writeDeployments } from "../helpers/deployments.js";
import { executionEvent, paymentEvent } from "../helpers/events.js";
import {
  EVENTS,
  PAYMENTS,
  VECTOR_FILES,
  type VectorEvent,
  addr,
  argOf,
  deploymentWithVectorContracts,
  expectedOf,
  rawParts,
  valueOf,
  vectorEvent,
  vectorFileBytes,
} from "../helpers/vectors.js";

/** SHA-256 de cada copia: el de contracts/vectors/ en el commit b828ee0 del monorepo. */
const SHA256: Record<(typeof VECTOR_FILES)[number], string> = {
  "events.json": "5083bcdd03265f7c5554fa3998f42475fdcddef6cdbdeb9dd2880d9c11492ab3",
  "payment_v2.json": "19cba4c3dfcbfbf45d4c0ab5b1820ff4606b12456fe366174c065fe58ef15a14",
};

/** Cada fuente de v2: su tipo en el índice, el evento que lee, el contrato que lo emite y las claves de su `payload` en la API. */
const V2 = [
  { kind: "payment", event: "payment_v2", contract: "pool", keys: ["asset", "contribute", "contribution", "merchant", "price"] },
  { kind: "execution", event: "execution_v2", contract: "treasury", keys: ["amount", "proposalId", "recipient"] },
  { kind: "credential_issued", event: "credential_issued", contract: "governance", keys: ["issuedAt", "resident"] },
  { kind: "credential_revoked", event: "credential_revoked", contract: "governance", keys: ["issuedAt", "resident"] },
] as const;
type V2Source = (typeof V2)[number];

const PAYMENT_V2 = { kind: "payment", schemaVersion: 2 } as const;
const EXECUTION_V2 = { kind: "execution", schemaVersion: 2 } as const;

const b64 = (value: xdr.ScVal): string => value.toXdr("base64");
const parse = (base64: string): xdr.ScVal => xdr.ScVal.fromXdr(base64, "base64");
const symbol = (name: string): string => b64(xdr.ScVal.scvSymbol(name));
const i128 = (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i128" });
const entry = (key: string, val: xdr.ScVal): xdr.ScMapEntry => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
const muxed = (): xdr.ScVal =>
  xdr.ScVal.scvAddress(xdr.ScAddress.scAddressTypeMuxedAccount(new xdr.MuxedEd25519Account({ id: 7n, ed25519: Keypair.random().rawPublicKey() })));

/** Las entradas del mapa de datos del vector, para estropearlas. */
function entriesOf(vector: VectorEvent): xdr.ScMapEntry[] {
  const data = parse(vector.data.xdr);
  if (data.type !== "scvMap" || data.map === null) throw new Error(`los datos de "${vector.name}" no son un mapa`);
  return [...data.map];
}

const withEntries = (entries: xdr.ScMapEntry[]): string => b64(xdr.ScVal.scvMap(entries));
const keyOf = (e: xdr.ScMapEntry): string => (e.key.type === "scvSymbol" ? e.key.sym.toString() : "");

/** Un valor de otro tipo para cada tipo de dato que usan los eventos de v2, y el tipo con el que llega. */
const OTHER_TYPE: Record<string, [xdr.ScVal, string]> = {
  Address: [xdr.ScVal.scvSymbol("alguien"), "scvSymbol"],
  bool: [xdr.ScVal.scvU32(1), "scvU32"],
  i128: [xdr.ScVal.scvU64(1n), "scvU64"],
  u64: [i128(1n), "scvI128"],
};

function rejects(source: { kind: V2Source["kind"] | "payment" | "execution"; schemaVersion: number }, raw: { topic?: string[]; value: string }, message: RegExp): void {
  let thrown: unknown;
  try {
    decodeEvent(source, raw);
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBeInstanceOf(EventDecodeError);
  expect((thrown as Error).message).toMatch(message);
}

describe("las copias de los vectores", () => {
  it.each(VECTOR_FILES.map((name) => [name] as const))("%s es la del monorepo, byte a byte", (name) => {
    expect(createHash("sha256").update(vectorFileBytes(name)).digest("hex")).toBe(SHA256[name]);
  });

  it("tienen el formato que este relayer sabe leer y hablan de los mismos contratos", () => {
    expect(EVENTS.schema).toBe("raiz-vectors/events/1");
    expect(PAYMENTS.schema).toBe("raiz-vectors/payment_v2/1");
    // Cada dirección de payment_v2.json es la misma, con el mismo papel, en events.json.
    expect(Object.keys(PAYMENTS.addresses)).toEqual(expect.arrayContaining(["pool", "asset", "payer", "merchant"]));
    for (const [role, address] of Object.entries(PAYMENTS.addresses)) expect(address, role).toBe(addr(role));
    expect(PAYMENTS.territory).toEqual(EVENTS.territory);
  });
});

describe("[TM-V2-13] cada decodificador de v2, con el ejemplo de events.json", () => {
  it.each(V2.map((source) => [source.event, source] as const))("%s", (_name, source) => {
    const vector = vectorEvent(source.event);
    expect(vector.contract_id).toBe(addr(source.contract));
    const decoded = decodeEvent({ kind: source.kind, schemaVersion: 2 }, rawParts(vector));
    expect(decoded).toEqual(expectedOf(vector));
    // Las claves de `payload` son las de la API: ni una más ni una menos.
    expect(Object.keys(decoded.payload).sort()).toEqual([...source.keys]);
    expect(decoded.territoryId).toBe(EVENTS.territory.id);
  });

  it("las fuentes que se configuran con el esquema 2 son esas cuatro, en la versión 2, y cada una tiene su decodificador", () => {
    const config = testConfig({ DEPLOYMENTS_FILE: writeDeployments(deploymentWithVectorContracts().json) });
    const sources = configuredEventSources(config);
    expect(sources.map((s) => [s.kind, s.schemaVersion, s.topic, s.contractId])).toEqual(
      V2.map((source) => [source.kind, 2, source.event, addr(source.contract)]),
    );
    for (const spec of sources) expect(canDecode(spec.kind, spec.schemaVersion), spec.kind).toBe(true);
  });

  it("los demás eventos de los vectores no se indexan: no hay decodificador para ellos", () => {
    const indexed = new Set<string>(V2.map((source) => source.event));
    const others = EVENTS.events.map((e) => e.event.name).filter((name) => !indexed.has(name));
    expect(new Set(others)).toEqual(
      new Set(["territory_registered", "merchant_registered", "vault_deposit", "vault_redeem", "merchant_removed", "operator_set", "proposal_created", "vote_cast", "proposal_tallied", "upgraded"]),
    );
    for (const name of others) expect(canDecode(name as never, 2), name).toBe(false);
  });
});

describe("[TM-V2-13] payment_v2 con los cinco pagos de payment_v2.json", () => {
  it("son cinco: con el interruptor apagado y encendido, y el aporte que redondea a 0", () => {
    expect(PAYMENTS.cases.map((c) => [c.name, valueOf(c.event, "contribute"), valueOf(c.event, "contribution")])).toEqual([
      ["contribution-off", false, "0"],
      ["contribution-on", true, expect.any(String)],
      ["rounds-to-zero", true, "0"],
      ["first-contribution", true, expect.any(String)],
      ["default", true, expect.any(String)],
    ]);
  });

  it.each(PAYMENTS.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(c.event.contract_id).toBe(addr("pool"));
    const decoded = decodeEvent(PAYMENT_V2, rawParts(c.event));
    expect(decoded).toEqual(expectedOf(c.event));
    // Lo que dice el evento es lo de la llamada: el comercio, el precio y el interruptor, y el aporte que devolvió.
    expect(decoded.payload).toMatchObject({
      merchant: argOf(c, "merchant"),
      price: argOf(c, "price"),
      contribute: argOf(c, "contribute"),
      contribution: c.returns.value,
    });
    // El pagador va en la llamada y no en el evento (D-21): tampoco sale de aquí.
    expect(JSON.stringify(decoded)).not.toContain(argOf(c, "payer") as string);
  });

  it("el aporte que redondea a 0 con el interruptor encendido sale encendido, con aporte 0", () => {
    const zero = PAYMENTS.cases.filter((c) => valueOf(c.event, "contribute") === true && valueOf(c.event, "contribution") === "0");
    expect(zero.map((c) => c.name)).toEqual(["rounds-to-zero"]);
    const decoded = decodeEvent(PAYMENT_V2, rawParts((zero[0] as (typeof zero)[number]).event));
    expect(decoded.payload["contribute"]).toBe(true);
    expect(decoded.payload["contribution"]).toBe("0");
  });

  it("los i128 y los u64 salen como string decimal, también los que no caben en un número de JavaScript", () => {
    const huge = 2n ** 100n + 7n;
    const entries = entriesOf(vectorEvent("payment_v2")).map((e) =>
      keyOf(e) === "price" ? entry("price", i128(huge)) : keyOf(e) === "contribution" ? entry("contribution", i128(-3n)) : e,
    );
    const payment = decodeEvent(PAYMENT_V2, { topic: rawParts(vectorEvent("payment_v2")).topic, value: withEntries(entries) });
    expect(payment.payload).toMatchObject({ price: huge.toString(), contribution: "-3" });

    const max = 2n ** 64n - 1n;
    const issued = decodeEvent({ kind: "credential_issued", schemaVersion: 2 }, {
      topic: rawParts(vectorEvent("credential_issued")).topic,
      value: withEntries([entry("issued_at", xdr.ScVal.scvU64(max))]),
    });
    expect(issued.payload["issuedAt"]).toBe("18446744073709551615");
    const execution = decodeEvent(EXECUTION_V2, {
      topic: rawParts(vectorEvent("execution_v2")).topic,
      value: withEntries(entriesOf(vectorEvent("execution_v2")).map((e) => (keyOf(e) === "proposal_id" ? entry("proposal_id", xdr.ScVal.scvU64(max)) : e))),
    });
    expect(execution.payload["proposalId"]).toBe("18446744073709551615");
  });
});

describe("[TM-V2-13] lo que no tiene exactamente la forma de los vectores no se decodifica", () => {
  describe.each(V2.map((source) => [source.event, source] as const))("%s", (_name, source) => {
    const vector = vectorEvent(source.event);
    const decoder = { kind: source.kind, schemaVersion: 2 };
    const { topic, value } = rawParts(vector);
    const count = topic.length;

    it("un tema de más o de menos", () => {
      rejects(decoder, { topic: topic.slice(0, -1), value }, new RegExp(`se esperaban ${count} temas y llegaron ${count - 1}`));
      rejects(decoder, { topic: [...topic, symbol("extra")], value }, new RegExp(`se esperaban ${count} temas y llegaron ${count + 1}`));
      rejects(decoder, { value }, new RegExp(`se esperaban ${count} temas y llegaron 0`));
    });

    it("otro nombre en el primer tema, o el nombre como texto y no como símbolo", () => {
      // Los de las otras fuentes, el nombre de v1 (`payment`, `execution`) y uno que emiten dos contratos.
      const others = [...V2.map((other) => other.event), source.event.replace(/_v2$/, ""), "operator_set"].filter((name) => name !== source.event);
      expect(others.length).toBeGreaterThanOrEqual(4);
      for (const name of others) {
        rejects(decoder, { topic: [symbol(name), ...topic.slice(1)], value }, new RegExp(`el primer tema no es el símbolo "${source.event}"`));
      }
      rejects(decoder, { topic: [b64(xdr.ScVal.scvString(source.event)), ...topic.slice(1)], value }, /el primer tema no es el símbolo/);
    });

    it("un territorio que no son 32 bytes", () => {
      const rest = topic.slice(2);
      rejects(decoder, { topic: [topic[0] as string, b64(xdr.ScVal.scvBytes(Buffer.alloc(31, 1))), ...rest], value }, /el territorio mide 31 bytes/);
      rejects(decoder, { topic: [topic[0] as string, b64(xdr.ScVal.scvBytes(Buffer.alloc(33, 1))), ...rest], value }, /el territorio mide 33 bytes/);
      rejects(decoder, { topic: [topic[0] as string, symbol("candelaria"), ...rest], value }, /el segundo tema es scvSymbol y se esperaban 32 bytes/);
    });

    if (count === 3) {
      it("un tercer tema que no es una cuenta ni un contrato", () => {
        rejects(decoder, { topic: [...topic.slice(0, 2), symbol("alguien")], value }, /el tercer tema es scvSymbol y se esperaba una dirección/);
        rejects(decoder, { topic: [...topic.slice(0, 2), b64(muxed())], value }, /el tercer tema no es una cuenta ni un contrato/);
      });
    }

    it("una clave de menos, cualquiera", () => {
      for (const field of vector.data.fields) {
        const fewer = entriesOf(vector).filter((e) => keyOf(e) !== field.name);
        rejects(decoder, { topic, value: withEntries(fewer) }, new RegExp(`faltan datos: "${field.name}"`));
      }
    });

    it("una clave de más: la del pagador, o cualquier otra", () => {
      const payer = entry("payer", new Address(addr("payer")).toScVal());
      rejects(decoder, { topic, value: withEntries([...entriesOf(vector), payer]) }, /sobran datos: "payer"/);
      rejects(decoder, { topic, value: withEntries([entry("aaa", xdr.ScVal.scvU32(1)), ...entriesOf(vector)]) }, /sobran datos: "aaa"/);
    });

    it("una clave repetida, o una clave que no es un símbolo", () => {
      const entries = entriesOf(vector);
      const first = entries[0] as xdr.ScMapEntry;
      rejects(decoder, { topic, value: withEntries([first, ...entries]) }, new RegExp(`el dato "${keyOf(first)}" está repetido`));
      const asString = new xdr.ScMapEntry({ key: xdr.ScVal.scvString(keyOf(first)), val: first.val });
      rejects(decoder, { topic, value: withEntries([asString, ...entries.slice(1)]) }, /una clave de los datos es scvString y se esperaba un símbolo/);
    });

    it("un tipo cambiado, en cualquier dato", () => {
      for (const field of vector.data.fields) {
        const [other, type] = OTHER_TYPE[field.type] as [xdr.ScVal, string];
        const changed = entriesOf(vector).map((e) => (keyOf(e) === field.name ? entry(field.name, other) : e));
        rejects(decoder, { topic, value: withEntries(changed) }, new RegExp(`el dato "${field.name}" es ${type} y se esperaba`));
      }
    });

    it("datos que no son un mapa: los mismos valores en una tupla, como en v1", () => {
      const tuple = b64(xdr.ScVal.scvVec(entriesOf(vector).map((e) => e.val)));
      rejects(decoder, { topic, value: tuple }, /los datos son scvVec y se esperaba un mapa/);
      rejects(decoder, { topic, value: b64(xdr.ScVal.scvMap(null)) }, /los datos son scvMap y se esperaba un mapa/);
    });

    it("un XDR que no se puede leer", () => {
      rejects(decoder, { topic, value: value.slice(0, 20) }, /el XDR del evento no se puede leer/);
      rejects(decoder, { topic: ["no es base64 !!", ...topic.slice(1)], value }, /el XDR del evento no se puede leer/);
    });
  });

  it("una dirección en los datos que no es una cuenta ni un contrato", () => {
    const payment = vectorEvent("payment_v2");
    const entries = entriesOf(payment).map((e) => (keyOf(e) === "asset" ? entry("asset", muxed()) : e));
    rejects(PAYMENT_V2, { topic: rawParts(payment).topic, value: withEntries(entries) }, /el dato "asset" no es una cuenta ni un contrato/);
  });

  it("otro evento de los contratos con temas de la misma forma no pasa por un pago, ni con el nombre cambiado", () => {
    // merchant_registered lleva [símbolo, territorio, comercio], como payment_v2.
    const registered = vectorEvent("merchant_registered");
    rejects(PAYMENT_V2, rawParts(registered), /el primer tema no es el símbolo "payment_v2"/);
    const renamed = { topic: [symbol("payment_v2"), ...rawParts(registered).topic.slice(1)], value: registered.data.xdr };
    rejects(PAYMENT_V2, renamed, /faltan datos: "asset", "contribute", "contribution", "price"/);
    // credential_issued y credential_revoked tienen la misma forma: cada decodificador exige su nombre.
    rejects({ kind: "credential_revoked", schemaVersion: 2 }, rawParts(vectorEvent("credential_issued")), /el primer tema no es el símbolo "credential_revoked"/);
    rejects({ kind: "credential_issued", schemaVersion: 2 }, rawParts(vectorEvent("credential_revoked")), /el primer tema no es el símbolo "credential_issued"/);
  });

  it("los decodificadores de v1 no leen un evento de v2, ni los de v2 uno de v1", () => {
    rejects({ kind: "payment", schemaVersion: 1 }, rawParts(vectorEvent("payment_v2")), /se esperaban 2 temas y llegaron 3/);
    rejects({ kind: "execution", schemaVersion: 1 }, rawParts(vectorEvent("execution_v2")), /el primer tema no es el símbolo "execution"/);
    rejects(PAYMENT_V2, paymentEvent({ ledger: 1_000 }), /se esperaban 3 temas y llegaron 2/);
    rejects(EXECUTION_V2, executionEvent({ ledger: 1_000 }), /el primer tema no es el símbolo "execution_v2"/);
    // Y las credenciales no existen en v1.
    expect(canDecode("credential_issued", 1)).toBe(false);
    expect(canDecode("credential_revoked", 1)).toBe(false);
  });
});
