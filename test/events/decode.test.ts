/**
 * Decodificadores de los eventos v1 (src/events/decode.ts).
 *
 * Los vectores de test/fixtures/events-v1.json son eventos reales de los
 * contratos desplegados en testnet. Lo demás son eventos armados aquí con el
 * mismo XDR, para probar cada cosa que el decodificador tiene que rechazar.
 */
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { EventDecodeError, canDecode, decodeEvent } from "../../src/events/decode.js";
import { EVENT_KINDS, eventSourcesFor } from "../../src/events/sources.js";
import { MERCHANT, POOL, TERRITORY_A, TREASURY, VISITOR, executionEvent, paymentEvent, realEvents, visitorOf } from "../helpers/events.js";

const PAYMENT = { kind: "payment", schemaVersion: 1 } as const;
const EXECUTION = { kind: "execution", schemaVersion: 1 } as const;

const b64 = (value: xdr.ScVal): string => value.toXdr("base64");
const symbol = (name: string): string => b64(xdr.ScVal.scvSymbol(name));
const bytes = (length: number): string => b64(xdr.ScVal.scvBytes(Buffer.alloc(length, 0xab)));
const address = (strkey: string): xdr.ScVal => new Address(strkey).toScVal();
const i128 = (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i128" });
const tuple = (...items: xdr.ScVal[]): string => b64(xdr.ScVal.scvVec(items));

const PAYMENT_TOPICS = [symbol("payment"), b64(xdr.ScVal.scvBytes(Buffer.from(TERRITORY_A, "hex")))];
const EXECUTION_TOPICS = [symbol("execution"), b64(xdr.ScVal.scvBytes(Buffer.from(TERRITORY_A, "hex")))];
const PAYMENT_VALUE = tuple(address(VISITOR), address(MERCHANT), i128(7_500_000n), i128(150_000n));
const EXECUTION_VALUE = tuple(xdr.ScVal.scvU64(8n), i128(500_000n), address(MERCHANT));

describe("eventos reales de testnet", () => {
  const vectors = realEvents();

  it("el archivo trae un pago y dos ejecuciones de los contratos desplegados", () => {
    expect(vectors.map((v) => [v.kind, v.contractId])).toEqual([
      ["payment", POOL],
      ["execution", TREASURY],
      ["execution", TREASURY],
    ]);
  });

  it.each(vectors.map((v) => [v.name, v] as const))("[TM-EVT-03] %s", (_name, vector) => {
    expect(decodeEvent(vector, vector)).toEqual(vector.expected);
  });

  it("[TM-EVT-03] de un pago real sale el comercio, el monto, la propina y el territorio; la dirección de quien pagó, no", () => {
    const payment = vectors.find((v) => v.kind === "payment")!;
    // Quién pagó se saca del propio XDR: no está escrito en claro en el repo.
    const visitor = visitorOf(payment);
    expect(visitor).toMatch(/^G[A-Z2-7]{55}$/);

    const decoded = decodeEvent(payment, payment);
    expect(Object.keys(decoded).sort()).toEqual(["payload", "territoryId"]);
    expect(Object.keys(decoded.payload).sort()).toEqual(["amount", "merchant", "tip"]);
    expect(decoded.payload["merchant"]).not.toBe(visitor);
    expect(JSON.stringify(decoded)).not.toContain(visitor);
    // La propina es la del contrato: monto × tip_bps / 10000, con tip_bps = 200.
    expect(BigInt(decoded.payload["tip"]!)).toBe((BigInt(decoded.payload["amount"]!) * 200n) / 10_000n);
  });
});

describe("lo que se guarda de cada evento", () => {
  it("[TM-EVT-03] un pago: `{ merchant, amount, tip }` y su territorio", () => {
    const event = paymentEvent({ ledger: 1_000 }, { amount: 12_345_678n, tip: 246_913n });
    expect(decodeEvent(PAYMENT, event)).toEqual({
      territoryId: TERRITORY_A,
      payload: { merchant: MERCHANT, amount: "12345678", tip: "246913" },
    });
  });

  it("[TM-EVT-03] una ejecución: `{ proposalId, amount, recipient }` y su territorio", () => {
    const event = executionEvent({ ledger: 1_000 }, { proposalId: 42n, amount: 9_000_000n });
    expect(decodeEvent(EXECUTION, event)).toEqual({
      territoryId: TERRITORY_A,
      payload: { proposalId: "42", amount: "9000000", recipient: MERCHANT },
    });
  });

  it("los enteros salen como string decimal, también los que no caben en un número de JavaScript", () => {
    const huge = 2n ** 100n + 7n;
    const payment = decodeEvent(PAYMENT, { topic: PAYMENT_TOPICS, value: tuple(address(VISITOR), address(MERCHANT), i128(huge), i128(-3n)) });
    expect(payment.payload).toEqual({ merchant: MERCHANT, amount: huge.toString(), tip: "-3" });
    const execution = decodeEvent(EXECUTION, {
      topic: EXECUTION_TOPICS,
      value: tuple(xdr.ScVal.scvU64(2n ** 64n - 1n), i128(0n), address(MERCHANT)),
    });
    expect(execution.payload).toEqual({ proposalId: "18446744073709551615", amount: "0", recipient: MERCHANT });
  });

  it("el comercio o el destinatario pueden ser un contrato", () => {
    const decoded = decodeEvent(PAYMENT, { topic: PAYMENT_TOPICS, value: tuple(address(VISITOR), address(POOL), i128(1n), i128(0n)) });
    expect(decoded.payload["merchant"]).toBe(POOL);
  });

  it("el territorio sale en hexadecimal en minúsculas, los 32 bytes", () => {
    const territory = "AB".repeat(32);
    const topic = [symbol("payment"), b64(xdr.ScVal.scvBytes(Buffer.from(territory, "hex")))];
    expect(decodeEvent(PAYMENT, { topic, value: PAYMENT_VALUE }).territoryId).toBe("ab".repeat(32));
  });
});

describe("[TM-EVT-03] lo que no tiene exactamente la forma esperada no se decodifica", () => {
  const rejects = (source: typeof PAYMENT | typeof EXECUTION, raw: { topic?: string[]; value: string }, message: RegExp): void => {
    let thrown: unknown;
    try {
      decodeEvent(source, raw);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(EventDecodeError);
    expect((thrown as Error).message).toMatch(message);
  };

  it("los temas: ni uno de más, ni uno de menos, ni otro símbolo, ni un territorio de otro tamaño", () => {
    rejects(PAYMENT, { value: PAYMENT_VALUE }, /se esperaban 2 temas y llegaron 0/);
    rejects(PAYMENT, { topic: [symbol("payment")], value: PAYMENT_VALUE }, /llegaron 1/);
    rejects(PAYMENT, { topic: [...PAYMENT_TOPICS, symbol("extra")], value: PAYMENT_VALUE }, /llegaron 3/);
    rejects(PAYMENT, { topic: EXECUTION_TOPICS, value: PAYMENT_VALUE }, /el primer tema no es el símbolo "payment"/);
    rejects(PAYMENT, { topic: [b64(xdr.ScVal.scvString("payment")), PAYMENT_TOPICS[1]!], value: PAYMENT_VALUE }, /el primer tema no es el símbolo/);
    rejects(PAYMENT, { topic: [symbol("payment"), bytes(31)], value: PAYMENT_VALUE }, /mide 31 bytes/);
    rejects(PAYMENT, { topic: [symbol("payment"), bytes(33)], value: PAYMENT_VALUE }, /mide 33 bytes/);
    rejects(PAYMENT, { topic: [symbol("payment"), symbol("barrio")], value: PAYMENT_VALUE }, /el segundo tema es scvSymbol/);
    rejects(EXECUTION, { topic: PAYMENT_TOPICS, value: EXECUTION_VALUE }, /el primer tema no es el símbolo "execution"/);
  });

  it("los datos de un pago: una tupla de cuatro, con sus tipos", () => {
    const visitor = address(VISITOR);
    const merchant = address(MERCHANT);
    rejects(PAYMENT, { topic: PAYMENT_TOPICS, value: b64(i128(1n)) }, /los datos son scvI128 y se esperaba una tupla/);
    rejects(PAYMENT, { topic: PAYMENT_TOPICS, value: tuple(visitor, merchant, i128(1n)) }, /trae 3 datos y se esperaban 4/);
    rejects(PAYMENT, { topic: PAYMENT_TOPICS, value: tuple(visitor, merchant, i128(1n), i128(0n), i128(0n)) }, /trae 5 datos/);
    rejects(PAYMENT, { topic: PAYMENT_TOPICS, value: tuple(i128(1n), merchant, i128(1n), i128(0n)) }, /el visitante es scvI128/);
    rejects(PAYMENT, { topic: PAYMENT_TOPICS, value: tuple(visitor, i128(1n), i128(1n), i128(0n)) }, /el comercio es scvI128/);
    rejects(PAYMENT, { topic: PAYMENT_TOPICS, value: tuple(visitor, merchant, xdr.ScVal.scvU64(1n), i128(0n)) }, /el monto es scvU64/);
    rejects(PAYMENT, { topic: PAYMENT_TOPICS, value: tuple(visitor, merchant, i128(1n), xdr.ScVal.scvU32(200)) }, /la propina es scvU32/);
    // Los datos de una ejecución con el tema de un pago.
    rejects(PAYMENT, { topic: PAYMENT_TOPICS, value: EXECUTION_VALUE }, /trae 3 datos y se esperaban 4/);
  });

  it("los datos de una ejecución: una tupla de tres, con sus tipos", () => {
    const recipient = address(MERCHANT);
    rejects(EXECUTION, { topic: EXECUTION_TOPICS, value: PAYMENT_VALUE }, /trae 4 datos y se esperaban 3/);
    rejects(EXECUTION, { topic: EXECUTION_TOPICS, value: tuple(xdr.ScVal.scvU32(8), i128(1n), recipient) }, /la propuesta es scvU32/);
    rejects(EXECUTION, { topic: EXECUTION_TOPICS, value: tuple(xdr.ScVal.scvU64(8n), xdr.ScVal.scvU64(1n), recipient) }, /el monto es scvU64/);
    rejects(EXECUTION, { topic: EXECUTION_TOPICS, value: tuple(xdr.ScVal.scvU64(8n), i128(1n), xdr.ScVal.scvSymbol("alguien")) }, /el destinatario es scvSymbol/);
  });

  it("una dirección que no es una cuenta ni un contrato", () => {
    const muxed = xdr.ScVal.scvAddress(
      xdr.ScAddress.scAddressTypeMuxedAccount(new xdr.MuxedEd25519Account({ id: 7n, ed25519: Keypair.random().rawPublicKey() })),
    );
    rejects(PAYMENT, { topic: PAYMENT_TOPICS, value: tuple(address(VISITOR), muxed, i128(1n), i128(0n)) }, /el comercio no es una cuenta ni un contrato/);
    rejects(PAYMENT, { topic: PAYMENT_TOPICS, value: tuple(muxed, address(MERCHANT), i128(1n), i128(0n)) }, /el visitante no es una cuenta ni un contrato/);
  });

  it("un base64 o un XDR que no se puede leer, en los temas o en los datos", () => {
    rejects(PAYMENT, { topic: PAYMENT_TOPICS, value: "@@@" }, /el XDR del evento no se puede leer/);
    rejects(PAYMENT, { topic: PAYMENT_TOPICS, value: "" }, /el XDR del evento no se puede leer/);
    rejects(PAYMENT, { topic: PAYMENT_TOPICS, value: PAYMENT_VALUE.slice(0, 40) }, /el XDR del evento no se puede leer/);
    rejects(PAYMENT, { topic: ["no es base64 !!", PAYMENT_TOPICS[1]!], value: PAYMENT_VALUE }, /el XDR del evento no se puede leer/);
  });

  it("una versión para la que no hay decodificador (los de v2 están en test/events/vectors.test.ts)", () => {
    rejects({ kind: "payment", schemaVersion: 3 } as never, { topic: PAYMENT_TOPICS, value: PAYMENT_VALUE }, /no hay decodificador para payment versión 3/);
    // `constructor` y compañía no son tipos de evento, aunque existan en cualquier objeto.
    rejects({ kind: "constructor", schemaVersion: 1 } as never, { topic: PAYMENT_TOPICS, value: PAYMENT_VALUE }, /no hay decodificador/);
  });
});

describe("las fuentes salen del archivo de despliegue", () => {
  it("el Pool emite `payment` y el Treasury `execution`, los dos en la versión 1", () => {
    expect(eventSourcesFor({ pool: POOL, treasury: TREASURY })).toEqual([
      { contractId: POOL, kind: "payment", schemaVersion: 1, topic: "payment" },
      { contractId: TREASURY, kind: "execution", schemaVersion: 1, topic: "execution" },
    ]);
  });

  it("hay decodificador para cada fuente que se configura, y para nada más", () => {
    for (const spec of eventSourcesFor({ pool: POOL, treasury: TREASURY })) {
      expect(canDecode(spec.kind, spec.schemaVersion)).toBe(true);
    }
    for (const kind of EVENT_KINDS) expect(canDecode(kind, 3)).toBe(false);
    expect(canDecode("toString" as never, 1)).toBe(false);
  });
});
