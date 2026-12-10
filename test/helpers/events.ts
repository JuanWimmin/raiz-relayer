/**
 * Lo que necesitan los tests del índice de eventos: un RPC de mentira que se
 * comporta como el de verdad en lo que el indexador usa, y eventos con el mismo
 * XDR que emiten los contratos v1.
 *
 * `FakeEventsRpc` reproduce lo medido contra el RPC 30.0.1 de testnet el
 * 2026-12-09 (y lo que la sonda vuelve a comprobar contra la red):
 *  - recorre como mucho 10.000 ledgers por llamada;
 *  - devuelve cursor aunque la página venga vacía: el final del último ledger
 *    recorrido, o el id del último evento si la página se llenó;
 *  - en la punta repite el cursor hasta que cierra otro ledger;
 *  - con un ledger de inicio o un cursor fuera de lo que conserva, falla con el
 *    error -32600 y el rango en el mensaje;
 *  - no devuelve `inSuccessfulContractCall`.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Address, Keypair, type rpc as sdkRpc, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { EventsRpc } from "../../src/events/indexer.js";

type RawEvent = sdkRpc.Api.RawEventResponse;
type RawPage = sdkRpc.Api.RawGetEventsResponse;

export const POOL = "CD775D33SPEO3BTAZIEQTQGN6HERTR5YNEQOZWWKXLDKLJ2B34LCKBE2";
export const TREASURY = "CACZWU3BXMCHI23CFN2GTPWCGSQKABMYF7EOMA2J63RMGAEZVXDFPATB";
export const TERRITORY_A = "ce47120000000000000000000000000000000000000000000000000000000001";
export const TERRITORY_B = "bba17e0000000000000000000000000000000000000000000000000000000002";
/** Ledgers que recorre el RPC en una llamada. */
export const SCAN_WINDOW = 10_000;

const LAST_POSITION = 4_294_967_295;
const b64 = (value: xdr.ScVal): string => value.toXdr("base64");
const symbol = (name: string): string => b64(xdr.ScVal.scvSymbol(name));
const bytes32 = (hex: string): xdr.ScVal => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
const address = (strkey: string): xdr.ScVal => new Address(strkey).toScVal();
const i128 = (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i128" });

/** El id que el RPC le pone a un evento (y la forma de sus cursores). */
export function eventId(ledger: number, tx = 0, index = 0): string {
  const packed = (BigInt(ledger) << 32n) | (BigInt(tx) << 12n);
  return `${packed.toString().padStart(19, "0")}-${String(index).padStart(10, "0")}`;
}

/** El cursor "final del ledger": lo que devuelve el RPC cuando una página no se llena. */
export function endOfLedger(ledger: number): string {
  const packed = (BigInt(ledger) << 32n) | 0xffff_ffffn;
  return `${packed.toString().padStart(19, "0")}-${String(LAST_POSITION)}`;
}

const ledgerOf = (cursor: string): number => Number(BigInt(cursor.split("-")[0] as string) >> 32n);

export interface EventAt {
  ledger: number;
  /** Posición de la transacción en el ledger. */
  tx?: number;
  /** Posición del evento en la transacción. */
  index?: number;
}

/** Un evento como lo entrega `getEvents`, en esa posición de la cadena, con sus temas y sus datos en XDR base64. */
export function envelope(at: EventAt, contractId: string, topic: string[], value: string): RawEvent {
  const id = eventId(at.ledger, at.tx ?? 0, at.index ?? 0);
  return {
    type: "contract",
    ledger: at.ledger,
    ledgerClosedAt: new Date(closedAt(at.ledger)).toISOString().replace(".000Z", "Z"),
    contractId,
    id,
    operationIndex: 0,
    transactionIndex: at.tx ?? 0,
    txHash: txHashOf(at.ledger, at.tx ?? 0),
    topic,
    value,
  };
}

/** El hash (inventado) de la transacción que ocupa esa posición en ese ledger. */
export function txHashOf(ledger: number, tx = 0): string {
  return createHash("sha256").update(`tx ${ledger}/${tx}`, "utf8").digest("hex");
}

/** Hora de cierre inventada de un ledger: uno cada cinco segundos. */
export function closedAt(ledger: number): number {
  return 1_700_000_000_000 + ledger * 5_000;
}

export interface PaymentFields {
  territory?: string;
  visitor?: string;
  merchant?: string;
  amount?: bigint;
  tip?: bigint;
}

/** Un evento `payment` como el del Pool v1. */
export function paymentEvent(at: EventAt, fields: PaymentFields = {}): RawEvent {
  const value = xdr.ScVal.scvVec([
    address(fields.visitor ?? VISITOR),
    address(fields.merchant ?? MERCHANT),
    i128(fields.amount ?? 7_500_000n),
    i128(fields.tip ?? 150_000n),
  ]);
  return envelope(at, POOL, [symbol("payment"), b64(bytes32(fields.territory ?? TERRITORY_A))], b64(value));
}

/** Un evento `execution` como el del Treasury v1. */
export function executionEvent(at: EventAt, fields: { territory?: string; proposalId?: bigint; amount?: bigint; recipient?: string } = {}): RawEvent {
  const value = xdr.ScVal.scvVec([
    xdr.ScVal.scvU64(fields.proposalId ?? 8n),
    i128(fields.amount ?? 500_000n),
    address(fields.recipient ?? MERCHANT),
  ]);
  return envelope(at, TREASURY, [symbol("execution"), b64(bytes32(fields.territory ?? TERRITORY_A))], b64(value));
}

/** Un evento del Pool con el tema `payment` y unos datos que no son los de un pago. */
export function brokenPaymentEvent(at: EventAt): RawEvent {
  return envelope(at, POOL, [symbol("payment"), b64(bytes32(TERRITORY_A))], b64(xdr.ScVal.scvVec([i128(1n)])));
}

/** Una cuenta fija para el comercio y el destinatario de los eventos inventados. */
export const MERCHANT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
/** Quien paga en los eventos inventados: una cuenta de prueba, de una semilla fija (32 bytes 0x07). */
export const VISITOR = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();

export interface FakeRpcOptions {
  /** El más antiguo que conserva. */
  oldest?: number;
  /** El último cerrado. */
  latest?: number;
  events?: RawEvent[];
}

export class FakeEventsRpc implements EventsRpc {
  oldest: number;
  latest: number;
  /** Lo que hay en la cadena, en cualquier orden: al responder se ordena por id. */
  readonly chain: RawEvent[];
  /** Cada petición que llegó, tal cual. */
  readonly requests: sdkRpc.Api.GetEventsRequest[] = [];
  healthCalls = 0;
  /** Fallos pendientes: cada llamada (a `getEvents` o a `getHealth`) se lleva el primero, si hay. */
  readonly failures: unknown[] = [];
  /** Corre antes de responder cada `getEvents`: para parar a alguien a mitad de una llamada. */
  onRequest: ((request: sdkRpc.Api.GetEventsRequest) => void | Promise<void>) | undefined;
  /** Lo mismo, antes de responder cada `getHealth`. */
  onHealth: (() => void | Promise<void>) | undefined;
  /** Cambia la respuesta de `getEvents` antes de entregarla: para simular un RPC que contesta mal. */
  tamper: ((page: RawPage, request: sdkRpc.Api.GetEventsRequest) => RawPage) | undefined;
  /** Si está, es lo que responde `getHealth`. */
  healthAnswer: (() => { latestLedger?: number; oldestLedger?: number }) | undefined;

  constructor(opts: FakeRpcOptions = {}) {
    this.oldest = opts.oldest ?? 1_000;
    this.latest = opts.latest ?? 5_000;
    this.chain = [...(opts.events ?? [])];
  }

  /** Cierra `n` ledgers más. */
  close(n = 1): void {
    this.latest += n;
  }

  /** Las próximas llamadas fallan con estos errores, uno por llamada. */
  fail(...errors: unknown[]): void {
    this.failures.push(...errors);
  }

  private maybeFail(): void {
    if (this.failures.length > 0) throw this.failures.shift();
  }

  /** Las peticiones de `getEvents` que fueron a ese contrato. */
  requestsTo(contractId: string): sdkRpc.Api.GetEventsRequest[] {
    return this.requests.filter((request) => request.filters[0]?.contractIds?.[0] === contractId);
  }

  private outOfRange(): { code: number; message: string } {
    return { code: -32600, message: `startLedger must be within the ledger range: ${this.oldest} - ${this.latest}` };
  }

  async getHealth(): Promise<{ latestLedger?: number; oldestLedger?: number }> {
    this.healthCalls += 1;
    await this.onHealth?.();
    this.maybeFail();
    if (this.healthAnswer !== undefined) return this.healthAnswer();
    return { latestLedger: this.latest, oldestLedger: this.oldest };
  }

  async _getEvents(request: sdkRpc.Api.GetEventsRequest): Promise<RawPage> {
    this.requests.push(request);
    await this.onRequest?.(request);
    this.maybeFail();

    const limit = request.limit ?? 100;
    /** Solo se devuelve lo posterior a esta posición. */
    let after: string;
    let from: number;
    if (request.cursor !== undefined) {
      after = request.cursor;
      from = ledgerOf(after);
    } else {
      from = request.startLedger;
      after = endOfLedger(from - 1);
    }
    if (from < this.oldest || from > this.latest) throw this.outOfRange();

    /** Último ledger que entra en esta llamada. */
    const through = Math.min(from + SCAN_WINDOW - 1, this.latest);
    const filter = request.filters[0];
    const matches = this.chain
      .filter((event) => event.ledger <= through && event.id > after)
      .filter((event) => filter?.contractIds === undefined || filter.contractIds.includes(event.contractId))
      .filter((event) => {
        const wanted = filter?.topics?.[0]?.[0];
        return wanted === undefined || wanted === "*" || event.topic?.[0] === wanted;
      })
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const events = matches.slice(0, limit);
    const full = events.length === limit;
    const page: RawPage = {
      events,
      cursor: full ? (events[events.length - 1] as RawEvent).id : endOfLedger(through),
      latestLedger: this.latest,
      oldestLedger: this.oldest,
      latestLedgerCloseTime: String(Math.floor(closedAt(this.latest) / 1000)),
      oldestLedgerCloseTime: String(Math.floor(closedAt(this.oldest) / 1000)),
    };
    return this.tamper === undefined ? page : this.tamper(page, request);
  }
}

export interface EventVector {
  name: string;
  kind: "payment" | "execution";
  schemaVersion: number;
  txHash: string;
  ledger: number;
  /** Segundos Unix. */
  closedAt: number;
  eventIndex: number;
  contractId: string;
  topic: string[];
  value: string;
  expected: { territoryId: string; payload: Record<string, string> };
}

/** Los eventos reales de testnet que están en test/fixtures/events-v1.json. */
export function realEvents(): EventVector[] {
  const file = new URL("../fixtures/events-v1.json", import.meta.url);
  return (JSON.parse(readFileSync(file, "utf8")) as { events: EventVector[] }).events;
}

/** La cadena con la que arranca el proceso auxiliar del test de SIGKILL, y cuánto crece cada vez que la alcanza. */
export const WORKER_CHAIN = { oldest: 1_000, latest: 121_000, step: 20_000 } as const;

const BURST_EVERY = 20_000;
const BURST_AT = 5_001;
const BURST_SIZE = 230;

/**
 * Una cadena inventada y determinista: los eventos de los ledgers `from`..`to`.
 * Lo que hay en cada ledger depende solo de su número, así que dos procesos que
 * pidan el mismo rango (o el mismo rango por trozos) obtienen los mismos eventos:
 *  - un pago cada 250 ledgers y una ejecución cada 400;
 *  - cada 20.000 ledgers, 230 pagos en un mismo ledger: más de una página, así
 *    que el cursor queda a mitad de ese ledger.
 */
export function syntheticChain(from: number, to: number): RawEvent[] {
  const events: RawEvent[] = [];
  for (let ledger = Math.ceil(from / 250) * 250; ledger <= to; ledger += 250) {
    events.push(paymentEvent({ ledger }, { amount: BigInt(ledger) }));
  }
  for (let ledger = Math.ceil(from / 400) * 400; ledger <= to; ledger += 400) {
    events.push(executionEvent({ ledger, tx: 1 }, { proposalId: BigInt(ledger) }));
  }
  const firstBurst = from + ((((BURST_AT - from) % BURST_EVERY) + BURST_EVERY) % BURST_EVERY);
  for (let ledger = firstBurst; ledger <= to; ledger += BURST_EVERY) {
    for (let i = 0; i < BURST_SIZE; i += 1) events.push(paymentEvent({ ledger, tx: i + 2 }));
  }
  return events;
}

/** La dirección de quien pagó en un evento `payment`, leída de su XDR. */
export function visitorOf(event: { value: string }): string {
  const data = xdr.ScVal.fromXdr(event.value, "base64");
  if (data.type !== "scvVec" || data.vec === null || data.vec[0] === undefined) throw new Error("los datos del evento no son una tupla");
  return Address.fromScVal(data.vec[0]).toString();
}

/** Un logger que guarda lo que se le dice, por nivel. */
export function recordingLogger() {
  const entries: { level: string; fields: Record<string, unknown>; message: string }[] = [];
  const at =
    (level: string) =>
    (fields: unknown, message?: string): void => {
      if (typeof fields === "string") entries.push({ level, fields: {}, message: fields });
      else entries.push({ level, fields: fields as Record<string, unknown>, message: message ?? "" });
    };
  return {
    logger: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") },
    entries,
    of: (level: string) => entries.filter((entry) => entry.level === level),
  };
}
