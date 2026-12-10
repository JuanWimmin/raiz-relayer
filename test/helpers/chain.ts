/**
 * Una cadena de mentira con estado, para probar el diario de tareas con el
 * servicio REAL (src/stellar) y la recuperación (src/journal/resolve.ts).
 *
 * A diferencia de un guion de respuestas, esta recuerda lo que pasó: la
 * secuencia de la cuenta, qué sobres recibió, cuáles aplicó y en qué ledger. Así
 * un test puede tirar el relayer en cualquier punto, levantar otro sobre la
 * misma base y preguntarle a "la red" qué pasó de verdad.
 *
 * Reglas, las de Stellar que importan aquí:
 *  - un sobre solo entra si su secuencia es la siguiente de la cuenta y el
 *    último ledger cerró antes de su `maxTime`;
 *  - al cerrar un ledger se aplican los sobres en espera; aplicado (bien o con
 *    fallo), la secuencia de la cuenta avanza;
 *  - un sobre en espera cuyo `maxTime` ya pasó se descarta: no se aplica nunca;
 *  - a un envío contesta en el orden de stellar-core (`TransactionQueue::canAdd`
 *    y `TransactionFrame::commonValid`) para un sobre que el nodo no tiene
 *    baneado: DUPLICATE si el sobre ya está en espera; txInsufficientFee si la
 *    cola está llena (`congested`), porque el límite de la cola se mira antes de
 *    validar el sobre; txTooLate si ya pasó su `maxTime`, porque se mira antes
 *    que la secuencia; y txBadSeq si su secuencia no es la siguiente, también
 *    porque ya se aplicó. Así, la segunda entrega de un sobre ya aplicado no
 *    siempre recibe txBadSeq. El baneo no está modelado: un nodo real banea 10
 *    ledgers el sobre que aplica (y el que su cola rechaza), y a otra entrega en
 *    ese tiempo contesta TRY_AGAIN_LATER. Por eso, en la red de verdad, un
 *    txInsufficientFee a un sobre que ya entró llega sobre todo de otro nodo, el
 *    de un failover, que aún no lo tiene y tiene la cola llena.
 *
 * `behavior` decide qué hace la red con lo que le llega:
 *   ok      lo aplica con éxito en el siguiente ledger
 *   fail    lo aplica con fallo en el siguiente ledger
 *   never   no lo recibe: el envío falla como un corte de red
 *   expire  lo acepta, pero no lo incluye nunca; acaba caducando
 *
 * La red cierra un ledger cada `ledgerEveryMs` (5 s), le pregunte alguien o no.
 * Su reloj es `Date.now()`: con `vi.useFakeTimers` (incluidos `Date` y
 * `setInterval`) el relayer y la red comparten reloj y el test lo adelanta.
 *
 * El RPC conserva las transacciones de los ledgers cerrados desde
 * `oldestCloseTime`; de las anteriores dice NOT_FOUND, como un nodo real al que
 * se le acabó la ventana de retención. Horizon las recuerda todas, salvo que
 * `horizonKnowsTransactions` diga lo contrario.
 *
 * Vigila la regla de oro vista desde fuera: si alguien le manda un sobre NUEVO
 * mientras otro anterior todavía podía aplicarse (en espera, o perdido por el
 * camino sin que el remitente pueda saberlo), lo apunta en `violations`.
 * "Nuevo" es que la red no lo había visto, y eso no dice cuándo se firmó: una
 * llamada colgada puede entregar tarde un sobre viejo. Si llega ya caducado no
 * puede aplicarse, y que haya otro en espera no rompe nada… salvo que ese otro
 * sea posterior y saliera cuando el viejo todavía podía aplicarse: entonces sí
 * hubo dos sobres vivos a la vez, y también lo apunta.
 *
 * De los contratos conoce dos reglas. La de `Governance.mint_resident`: una
 * dirección recibe su credencial una sola vez. Recuerda a quién se la emitió
 * (`residents`, `minted`); simular esa llamada para alguien que ya la tiene
 * responde el error #5 del contrato (AlreadyResident), y un sobre que llegara a
 * aplicarse para alguien que ya la tiene se aplica con fallo. Y la del Pool de
 * v2 con los territorios: un territorio se registra una sola vez. Recuerda
 * cuáles hay (`territories`, `registered`); `get_territory` de uno que no está
 * responde el error #102 (TerritoryNotFound), simular `register_territory` de
 * uno que ya está responde el #103 (TerritoryExists), y un sobre que llegara a
 * aplicarse para uno que ya está se aplica con fallo.
 *
 * Y las del Pool de v2 con los comercios (R3), en el orden en que las mira el
 * contrato. Recuerda cuáles hay (`merchants`, `merchantsRegistered`,
 * `merchantsRemoved`): `get_merchant` de uno que no está responde el #104
 * (MerchantNotFound); simular `register_merchant` en un territorio que no está
 * responde el #102 y, si el comercio ya está, el #105 (MerchantExists); y
 * simular `deregister_merchant` de uno que no está responde el #104. Un sobre
 * que llegara a aplicarse en cualquiera de esos casos se aplica con fallo. No
 * mira quién da de baja: eso lo comprueba cada test en los argumentos.
 */
import { Account, Address, type Transaction, rpc as sdkRpc, xdr } from "@stellar/stellar-sdk";
import { simFailed, simOk } from "./sim.js";

export type Behavior = "ok" | "fail" | "never" | "expire";
/**
 * Puntos donde una llamada se queda colgada hasta `release()`. Si el test no la
 * suelta nunca, el proceso "murió" ahí; si la suelta más tarde, fue un RPC lento.
 *   getAccount   antes de construir nada
 *   send:before  el sobre no llega a salir
 *   send:after   la red ya hizo con el sobre lo que fuera; la respuesta no vuelve
 *   poll         la consulta por el hash llegó; la respuesta no vuelve
 */
export type FreezePoint = "getAccount" | "send:before" | "send:after" | "poll";
type TxState = "lost" | "waiting" | "rejected" | "applied_ok" | "applied_fail" | "dropped";

/** Una llamada a `mint_resident`: para quién y en qué territorio. */
export interface Mint {
  address: string;
  /** 64 caracteres hex. */
  territoryId: string;
}

/** Una llamada del Pool de v2 sobre un territorio: `register_territory(id, nombre)` o `get_territory(id)`. */
export interface TerritoryCall {
  fn: "register_territory" | "get_territory";
  /** 64 caracteres hex. */
  id: string;
  /** El nombre, en `register_territory`. */
  name: string | undefined;
}

/** Una llamada del Pool de v2 sobre un comercio, con sus argumentos ya leídos. */
export type MerchantCall =
  | { fn: "get_merchant"; merchant: string }
  | {
      fn: "register_merchant";
      merchant: string;
      /** 64 caracteres hex. */
      territoryId: string;
      name: string;
      category: string;
      latE3: number;
      lngE3: number;
      /** 64 caracteres hex. */
      consent: string;
    }
  | { fn: "deregister_merchant"; caller: string; merchant: string };

/** Lo que guarda el Pool de un comercio registrado (sin `registered_at`). */
export type MerchantRecord = Omit<Extract<MerchantCall, { fn: "register_merchant" }>, "fn" | "merchant">;

export interface ChainTx {
  hash: string;
  sequence: bigint;
  maxTime: number;
  state: TxState;
  /** Ledger en que se aplicó y su hora de cierre (unix s), si se aplicó. */
  ledger: number | undefined;
  closedAt: number | undefined;
  /** Si el sobre llama a `mint_resident`, con qué argumentos. */
  mint: Mint | undefined;
  /** Si el sobre llama a `register_territory`, con qué argumentos. */
  territory: TerritoryCall | undefined;
  /** Si el sobre llama a `register_merchant` o a `deregister_merchant`, con qué argumentos. */
  merchant: MerchantCall | undefined;
  /** El sobre tal como llegó. */
  envelope: Transaction;
}

export interface FakeChainOptions {
  behavior?: Behavior;
  /** Emisor del USDC de las cuentas que muestra Horizon (para el faucet). */
  usdcIssuer?: string;
  /** Cada cuánto cierra un ledger. Por defecto 5 s. */
  ledgerEveryMs?: number;
}

type SendRes = sdkRpc.Api.SendTransactionResponse;
type GetRes = sdkRpc.Api.GetTransactionResponse;
const GetTxStatus = sdkRpc.Api.GetTransactionStatus;

const txResult = (r: xdr.TransactionResultResult): xdr.TransactionResult =>
  new xdr.TransactionResult({ feeCharged: 100n, result: r, ext: xdr.TransactionResultExt.v0() });

export const hashOf = (tx: Transaction): string => Buffer.from(tx.hash()).toString("hex");

/** Lo que responde el contrato de gobernanza cuando la dirección ya tiene su credencial (Governance #5). */
export const SIM_ALREADY_RESIDENT = "HostError: Error(Contract, #5)\n\nEvent log (newest first):\n";

/** Si la transacción llama a `mint_resident(admin, residente, territorio)`, sus argumentos. */
export function mintOf(tx: Transaction): Mint | undefined {
  const op = tx.operations[0];
  if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") return undefined;
  const call = op.func.invokeContract;
  if (call.functionName.toString() !== "mint_resident") return undefined;
  const [, resident, territory] = call.args;
  if (resident === undefined || territory?.type !== "scvBytes") return undefined;
  return { address: Address.fromScVal(resident).toString(), territoryId: Buffer.from(territory.bytes.toBytes()).toString("hex") };
}

/** Lo que responde el Pool de v2 cuando el territorio no existe (#102, TerritoryNotFound). */
export const SIM_TERRITORY_NOT_FOUND = "HostError: Error(Contract, #102)\n\nEvent log (newest first):\n";
/** Lo que responde el Pool de v2 cuando el territorio ya existe (#103, TerritoryExists). */
export const SIM_TERRITORY_EXISTS = "HostError: Error(Contract, #103)\n\nEvent log (newest first):\n";

/** Si la transacción llama a `register_territory(id, nombre)` o a `get_territory(id)`, cuál y con qué argumentos. */
export function territoryCallOf(tx: Transaction): TerritoryCall | undefined {
  const op = tx.operations[0];
  if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") return undefined;
  const call = op.func.invokeContract;
  const fn = call.functionName.toString();
  if (fn !== "register_territory" && fn !== "get_territory") return undefined;
  const [id, name] = call.args;
  if (id?.type !== "scvBytes") return undefined;
  return { fn, id: Buffer.from(id.bytes.toBytes()).toString("hex"), name: name?.type === "scvString" ? name.str.toString() : undefined };
}

/** Si la transacción llama a `register_territory`, sus argumentos. */
function registrationOf(tx: Transaction): TerritoryCall | undefined {
  const call = territoryCallOf(tx);
  return call?.fn === "register_territory" ? call : undefined;
}

/** Lo que responde el Pool de v2 cuando el comercio no existe (#104, MerchantNotFound). */
export const SIM_MERCHANT_NOT_FOUND = "HostError: Error(Contract, #104)\n\nEvent log (newest first):\n";
/** Lo que responde el Pool de v2 cuando el comercio ya existe (#105, MerchantExists). */
export const SIM_MERCHANT_EXISTS = "HostError: Error(Contract, #105)\n\nEvent log (newest first):\n";

const addressArg = (value: xdr.ScVal | undefined): string | undefined =>
  value?.type === "scvAddress" ? Address.fromScVal(value).toString() : undefined;
const bytesArg = (value: xdr.ScVal | undefined): string | undefined =>
  value?.type === "scvBytes" ? Buffer.from(value.bytes.toBytes()).toString("hex") : undefined;

/**
 * Si la transacción llama a `get_merchant(comercio)`,
 * `register_merchant(comercio, territorio, nombre, categoría, lat_e3, lng_e3, consentimiento)`
 * o `deregister_merchant(quien, comercio)` del Pool de v2, cuál y con qué
 * argumentos. Con otros tipos de argumentos (el `register_merchant` de v1, que
 * recibe un mapa) no es una de estas.
 */
export function merchantCallOf(tx: Transaction): MerchantCall | undefined {
  const op = tx.operations[0];
  if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") return undefined;
  const call = op.func.invokeContract;
  const fn = call.functionName.toString();
  const args = call.args;
  if (fn === "get_merchant") {
    const merchant = addressArg(args[0]);
    return merchant === undefined ? undefined : { fn, merchant };
  }
  if (fn === "deregister_merchant") {
    const caller = addressArg(args[0]);
    const merchant = addressArg(args[1]);
    return caller === undefined || merchant === undefined ? undefined : { fn, caller, merchant };
  }
  if (fn !== "register_merchant" || args.length !== 7) return undefined;
  const [, , name, category, lat, lng] = args;
  const merchant = addressArg(args[0]);
  const territoryId = bytesArg(args[1]);
  const consent = bytesArg(args[6]);
  if (merchant === undefined || territoryId === undefined || consent === undefined) return undefined;
  if (name?.type !== "scvString" || category?.type !== "scvSymbol" || lat?.type !== "scvI32" || lng?.type !== "scvI32") return undefined;
  return {
    fn,
    merchant,
    territoryId,
    name: name.str.toString(),
    category: category.sym.toString(),
    latE3: lat.i32,
    lngE3: lng.i32,
    consent,
  };
}

/** Si la transacción da de alta o de baja un comercio del Pool de v2, sus argumentos. */
function merchantChangeOf(tx: Transaction): MerchantCall | undefined {
  const call = merchantCallOf(tx);
  return call?.fn === "get_merchant" ? undefined : call;
}

/** Lo que lanza Horizon cuando no conoce algo. */
function notFound(): Error {
  return Object.assign(new Error("Not Found"), { response: { status: 404 } });
}

export class FakeChain {
  behavior: Behavior;
  /** Si es `true`, ninguna llamada llega: todas fallan como un corte de red. */
  down = false;
  /** Hora de cierre (unix s) del ledger más antiguo cuyas transacciones conserva el RPC. */
  oldestCloseTime = 1;
  /** Si es `false`, Horizon no conoce ninguna transacción (su historia tampoco alcanza). */
  horizonKnowsTransactions = true;
  /** Se llama con el hash de cada sobre justo cuando alguien intenta enviarlo. */
  onSend: ((hash: string) => void) | undefined;
  /** Punto en el que la siguiente llamada se queda colgada. */
  freezeAt: FreezePoint | undefined;
  /** Hay una llamada colgada. */
  frozen = false;
  /**
   * La cola del nodo está llena y la comisión del sobre no basta para entrar en
   * ella: un envío recibe txInsufficientFee antes de que se mire nada más del
   * sobre (salvo que ya esté en espera), como en stellar-core cuando el nodo no
   * lo tiene baneado (arriba).
   */
  congested = false;
  private readonly held: Array<() => void> = [];

  ledger = 1_000;
  sequence = 5_000n;
  private closeTime: number;
  /** Todo sobre que alguien intentó enviar, llegara o no. */
  private readonly txs = new Map<string, ChainTx>();
  /** Hora del último ledger cerrado cuando la red vio por primera vez cada sobre. */
  private readonly firstSeenAt = new Map<string, number>();
  /** Hash de cada intento de envío, en orden (reenvíos incluidos). */
  readonly sendAttempts: string[] = [];
  /** Veces que se pidió la cuenta para construir un sobre. Sin eso no se construye ninguno. */
  accountReads = 0;
  readonly violations: string[] = [];
  /** Direcciones que ya tienen su credencial de residente. Un test puede añadir las que "ya lo eran". */
  readonly residents = new Set<string>();
  /** Credenciales emitidas por un sobre aplicado en esta red, en orden. */
  readonly minted: Array<Mint & { hash: string }> = [];
  /** Territorios registrados en el Pool: id (hex) → nombre. Un test puede añadir los que "ya estaban". */
  readonly territories = new Map<string, string>();
  /** Territorios registrados por un sobre aplicado en esta red, en orden. */
  readonly registered: Array<{ id: string; name: string; hash: string }> = [];
  /** Comercios registrados en el Pool de v2: dirección → sus datos. Un test puede añadir los que "ya estaban". */
  readonly merchants = new Map<string, MerchantRecord>();
  /** Comercios registrados por un sobre aplicado en esta red, en orden. */
  readonly merchantsRegistered: Array<Extract<MerchantCall, { fn: "register_merchant" }> & { hash: string }> = [];
  /** Comercios dados de baja por un sobre aplicado en esta red, en orden. */
  readonly merchantsRemoved: Array<Extract<MerchantCall, { fn: "deregister_merchant" }> & { hash: string }> = [];
  /** Simulaciones atendidas. */
  simulations = 0;
  /** Las transacciones que se simularon, en orden. */
  readonly simulated: Transaction[] = [];
  /** Se llama justo antes de contestar cada simulación, con su número de orden (desde 1). */
  onSimulate: ((n: number) => void) | undefined;

  private readonly usdcIssuer: string;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(opts: FakeChainOptions = {}) {
    this.behavior = opts.behavior ?? "ok";
    this.usdcIssuer = opts.usdcIssuer ?? "";
    this.closeTime = this.now();
    this.timer = setInterval(() => this.closeLedger(), opts.ledgerEveryMs ?? 5_000);
    this.timer.unref();
  }

  /** La red deja de cerrar ledgers (fin del test). */
  stop(): void {
    clearInterval(this.timer);
  }

  now(): number {
    return Math.floor(Date.now() / 1000);
  }

  /** Cierra un ledger: aplica, descarta o deja en espera cada sobre, según `behavior`. */
  closeLedger(): void {
    this.ledger += 1;
    this.closeTime = Math.max(this.closeTime + 1, this.now());
    for (const tx of this.txs.values()) {
      if (tx.state !== "waiting") continue;
      if (this.closeTime > tx.maxTime || tx.sequence !== this.sequence + 1n) {
        tx.state = "dropped";
        continue;
      }
      if (this.behavior === "expire" || this.behavior === "never") continue;
      this.sequence = tx.sequence;
      // El contrato no emite dos credenciales a la misma dirección, ni registra dos veces un territorio.
      const repeated =
        (tx.mint !== undefined && this.residents.has(tx.mint.address)) ||
        (tx.territory !== undefined && this.territories.has(tx.territory.id));
      tx.state = this.behavior === "fail" || repeated ? "applied_fail" : "applied_ok";
      tx.ledger = this.ledger;
      tx.closedAt = this.closeTime;
      if (tx.state === "applied_ok" && tx.mint !== undefined) {
        this.residents.add(tx.mint.address);
        this.minted.push({ ...tx.mint, hash: tx.hash });
      }
      if (tx.state === "applied_ok" && tx.territory !== undefined) {
        const name = tx.territory.name ?? "";
        this.territories.set(tx.territory.id, name);
        this.registered.push({ id: tx.territory.id, name, hash: tx.hash });
      }
      // Los comercios del Pool de v2: el contrato rechaza lo mismo que su simulación.
      if (tx.merchant !== undefined && tx.state === "applied_ok" && this.merchantRejection(tx.merchant) !== undefined) {
        tx.state = "applied_fail";
      }
      if (tx.state === "applied_ok" && tx.merchant?.fn === "register_merchant") {
        const { fn: _fn, merchant, ...record } = tx.merchant;
        this.merchants.set(merchant, record);
        this.merchantsRegistered.push({ ...tx.merchant, hash: tx.hash });
      }
      if (tx.state === "applied_ok" && tx.merchant?.fn === "deregister_merchant") {
        this.merchants.delete(tx.merchant.merchant);
        this.merchantsRemoved.push({ ...tx.merchant, hash: tx.hash });
      }
    }
  }

  /** El error con el que el Pool de v2 rechazaría esta llamada sobre un comercio, o `undefined` si la acepta. */
  private merchantRejection(call: MerchantCall): string | undefined {
    switch (call.fn) {
      case "get_merchant":
      case "deregister_merchant":
        return this.merchants.has(call.merchant) ? undefined : SIM_MERCHANT_NOT_FOUND;
      case "register_merchant":
        if (!this.territories.has(call.territoryId)) return SIM_TERRITORY_NOT_FOUND;
        return this.merchants.has(call.merchant) ? SIM_MERCHANT_EXISTS : undefined;
    }
  }

  /** Sobres distintos que alguien intentó enviar. */
  seen(): ChainTx[] {
    return [...this.txs.values()];
  }

  applied(state: "applied_ok" | "applied_fail" = "applied_ok"): ChainTx[] {
    return this.seen().filter((tx) => tx.state === state);
  }

  get(hash: string): ChainTx | undefined {
    return this.txs.get(hash);
  }

  /** Si toca colgarse en `point`, espera a `release()`. */
  private async hold(point: FreezePoint): Promise<void> {
    if (this.freezeAt !== point) return;
    this.freezeAt = undefined;
    this.frozen = true;
    await new Promise<void>((resolve) => this.held.push(resolve));
  }

  /** Suelta las llamadas colgadas: el RPC lento por fin contesta. */
  release(): void {
    this.frozen = false;
    for (const resume of this.held.splice(0)) resume();
  }

  private assertUp(): void {
    if (this.down) throw new Error("ECONNREFUSED (red de mentira caída)");
  }

  // ─── RPC ───────────────────────────────────────────────────────────────────

  async getAccount(address: string): Promise<Account> {
    this.assertUp();
    await this.hold("getAccount");
    this.accountReads += 1;
    return new Account(address, this.sequence.toString());
  }

  /** La cuenta tal como está en el último ledger cerrado, con el número de ese ledger. */
  async getLedgerEntries(
    ...keys: xdr.LedgerKey[]
  ): Promise<{ entries: Array<{ key: xdr.LedgerKey; val: xdr.LedgerEntryData }>; latestLedger: number }> {
    this.assertUp();
    const key = keys[0];
    if (key === undefined || key.type !== "account") return { entries: [], latestLedger: this.ledger };
    const entry = new xdr.AccountEntry({
      accountId: key.value.accountId,
      balance: 1_000_000_000n,
      seqNum: this.sequence,
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: new Uint8Array([1, 0, 0, 0]),
      signers: [],
      ext: xdr.AccountEntryExt.v0(),
    });
    return { entries: [{ key, val: xdr.LedgerEntryData.account(entry) }], latestLedger: this.ledger };
  }

  async simulateTransaction(tx: Transaction): Promise<sdkRpc.Api.SimulateTransactionResponse> {
    this.assertUp();
    this.simulations += 1;
    this.simulated.push(tx);
    this.onSimulate?.(this.simulations);
    const mint = mintOf(tx);
    if (mint !== undefined && this.residents.has(mint.address)) return simFailed(SIM_ALREADY_RESIDENT);
    const territory = territoryCallOf(tx);
    if (territory?.fn === "get_territory" && !this.territories.has(territory.id)) return simFailed(SIM_TERRITORY_NOT_FOUND);
    if (territory?.fn === "register_territory" && this.territories.has(territory.id)) return simFailed(SIM_TERRITORY_EXISTS);
    const merchant = merchantCallOf(tx);
    const rejection = merchant === undefined ? undefined : this.merchantRejection(merchant);
    if (rejection !== undefined) return simFailed(rejection);
    return simOk();
  }

  async sendTransaction(tx: Transaction): Promise<SendRes> {
    this.assertUp();
    await this.hold("send:before");
    const hash = hashOf(tx);
    this.onSend?.(hash);
    this.sendAttempts.push(hash);

    let known = this.txs.get(hash);
    if (known === undefined) {
      const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
      const short = hash.slice(0, 8);
      for (const prev of this.txs.values()) {
        const other = prev.hash.slice(0, 8);
        if (this.closeTime <= maxTime) {
          // Llega pudiendo aplicarse: no debe haber otro que también pueda.
          if ((prev.state === "waiting" || prev.state === "lost") && this.closeTime <= prev.maxTime) {
            this.violations.push(`llegó ${short} mientras ${other} (${prev.state}) todavía podía aplicarse`);
          }
        } else if (prev.maxTime > maxTime && (this.firstSeenAt.get(prev.hash) ?? 0) <= maxTime) {
          // Llega ya caducado (lo entrega tarde una llamada que estaba colgada) y no puede aplicarse.
          // Solo cuenta si `prev`, que es posterior, ya había salido cuando este todavía podía.
          this.violations.push(`llegó ${short} ya caducado, y ${other} había salido cuando ${short} todavía podía aplicarse`);
        }
      }
      known = {
        hash,
        sequence: BigInt(tx.sequence),
        maxTime,
        state: "lost",
        ledger: undefined,
        closedAt: undefined,
        mint: mintOf(tx),
        territory: registrationOf(tx),
        merchant: merchantChangeOf(tx),
        envelope: tx,
      };
      this.txs.set(hash, known);
      this.firstSeenAt.set(hash, this.closeTime);
    }

    const base = { hash, latestLedger: this.ledger, latestLedgerCloseTime: this.closeTime };
    const error = (code: xdr.TransactionResultResult): SendRes => ({ ...base, status: "ERROR", errorResult: txResult(code) });
    let answer: SendRes | Error;
    if (this.behavior === "never") {
      answer = new Error("ECONNRESET (la red nunca recibe el sobre)");
    } else if (known.state === "waiting") {
      answer = { ...base, status: "DUPLICATE" };
    } else if (this.congested) {
      // La cola, llena: stellar-core lo mira antes de validar el sobre.
      if (known.state === "lost") known.state = "rejected";
      answer = error(xdr.TransactionResultResult.txInsufficientFee());
    } else if (this.closeTime > known.maxTime) {
      // El maxTime se mira antes que la secuencia: también lo recibe un sobre que ya se aplicó.
      if (known.state === "lost") known.state = "rejected";
      answer = error(xdr.TransactionResultResult.txTooLate());
    } else if (known.state === "applied_ok" || known.state === "applied_fail") {
      // Ya se aplicó: su secuencia está gastada.
      answer = error(xdr.TransactionResultResult.txBadSeq());
    } else if (known.sequence !== this.sequence + 1n) {
      if (known.state === "lost") known.state = "rejected";
      answer = error(xdr.TransactionResultResult.txBadSeq());
    } else {
      known.state = "waiting";
      answer = { ...base, status: "PENDING" };
    }

    await this.hold("send:after");
    if (answer instanceof Error) throw answer;
    return answer;
  }

  async getTransaction(hash: string): Promise<GetRes> {
    this.assertUp();
    await this.hold("poll");
    const base = {
      txHash: hash,
      latestLedger: this.ledger,
      latestLedgerCloseTime: this.closeTime,
      oldestLedger: 1,
      oldestLedgerCloseTime: this.oldestCloseTime,
    };
    const found = this.txs.get(hash);
    // Lo que se aplicó antes de la ventana de retención, este RPC ya no lo tiene.
    const tx = found?.closedAt !== undefined && found.closedAt >= this.oldestCloseTime ? found : undefined;
    if (tx?.state === "applied_ok") {
      return { ...base, status: GetTxStatus.SUCCESS, ledger: tx.ledger } as unknown as GetRes;
    }
    if (tx?.state === "applied_fail") {
      return {
        ...base,
        status: GetTxStatus.FAILED,
        ledger: tx.ledger,
        resultXdr: txResult(xdr.TransactionResultResult.txFailed([])),
      } as unknown as GetRes;
    }
    return { ...base, status: GetTxStatus.NOT_FOUND } as unknown as GetRes;
  }

  async getHealth(): Promise<{ status: string; latestLedger: number; latestLedgerCloseTime: string }> {
    this.assertUp();
    return { status: "healthy", latestLedger: this.ledger, latestLedgerCloseTime: String(this.closeTime) };
  }

  async getNetwork(): Promise<{ passphrase: string; protocolVersion: string }> {
    this.assertUp();
    return { passphrase: "Test SDF Network ; September 2015", protocolVersion: "28" };
  }

  async getContractInstance(_contractId: string): Promise<unknown> {
    this.assertUp();
    return { executable: { type: "contractExecutableWasm" } };
  }

  // ─── Horizon ───────────────────────────────────────────────────────────────

  /** Horizon de la misma red: toda cuenta existe y tiene USDC; las transacciones, las que se aplicaron. */
  readonly horizon = {
    loadAccount: async (_account: string): Promise<{ balances: unknown[] }> => {
      this.assertUp();
      return {
        balances: [
          {
            asset_type: "credit_alphanum4",
            asset_code: "USDC",
            asset_issuer: this.usdcIssuer,
            balance: "1000000.0000000",
            is_authorized: true,
            is_authorized_to_maintain_liabilities: true,
          },
        ],
      };
    },
    transactions: () => ({
      transaction: (hash: string) => ({
        call: async (): Promise<{ successful: boolean; ledger_attr: number }> => {
          this.assertUp();
          const tx = this.txs.get(hash);
          if (!this.horizonKnowsTransactions || tx?.ledger === undefined) throw notFound();
          return { successful: tx.state === "applied_ok", ledger_attr: tx.ledger };
        },
      }),
    }),
  };
}
