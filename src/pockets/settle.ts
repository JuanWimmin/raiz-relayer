/**
 * Cobrar un sobre y decir cómo quedó. Lo usan la pasarela
 * (src/routes/envelopes.ts) y la orden `redeem` (src/cli/redeem.ts).
 *
 * Si está pagado, si la llave pagó otro o si venció lo dice siempre el bolsillo,
 * nunca un error del envío. Otra cuenta puede cobrar la llave mientras la
 * transacción de aquí va de camino: la de aquí falla y cuesta una comisión, pero
 * lo que se responde sale de leer el bolsillo otra vez.
 */
import { type ErrorCode, RelayerError, isRelayerError } from "../errors.js";
import type { SubmitResult } from "../types.js";
import { type SignedEnvelope, assertPayable, isPaid } from "./envelope.js";
import type { PocketRef } from "./ref.js";
import type { PocketReading } from "./status.js";

/** Con qué transacción se pagó un sobre. Si la envió otra cuenta, no se sabe: `null`. */
export type Settlement = SubmitResult | { txHash: null; ledger: null };

export const PAID_ELSEWHERE: Settlement = { txHash: null, ledger: null };

/** La lectura del bolsillo es de antes de lo que ya se sabe que pasó. */
export const behind = (): RelayerError =>
  new RelayerError("RPC_UNREACHABLE", "El RPC de Stellar todavía no muestra cómo quedó el bolsillo. Reintenta en unos segundos.");

/** Los errores tras los que hay que volver a leer el bolsillo: otra cuenta pudo cobrar la llave antes. */
const MAY_BE_SETTLED: ReadonlySet<ErrorCode> = new Set<ErrorCode>(["ENVELOPE_CONFLICT", "ENVELOPE_EXPIRED", "TX_EXPIRED", "TX_FAILED", "TX_OUTCOME_UNKNOWN"]);

export interface Settling {
  readonly ref: PocketRef;
  readonly envelope: SignedEnvelope;
  readonly digest: string;
  /** Lee el bolsillo en la cadena. */
  readonly read: () => Promise<PocketReading>;
  /**
   * Cobra el sobre. `isPaid` dice si ya lo estaba al leer el bolsillo, en el ledger
   * `readAt`, y lanza si ya no se podrá cobrar.
   */
  readonly pay: (isPaid: () => boolean, readAt: number) => Promise<Settlement>;
}

export async function settle({ ref, envelope, digest, read, pay }: Settling): Promise<Settlement> {
  const { keyIndex } = envelope;
  const before = await read();
  // Antes de `pay`: en la pasarela, las peticiones a la vez por un mismo sobre comparten
  // lo que le pase a la primera, y una con la firma mala haría fallar a las demás.
  assertPayable(ref, before.pocket, envelope);
  try {
    return await pay(() => isPaid(before, keyIndex, digest), before.ledger);
  } catch (e) {
    if (!isRelayerError(e) || !MAY_BE_SETTLED.has(e.code)) throw e;
    const after = await read();
    if (isPaid(after, keyIndex, digest)) return PAID_ELSEWHERE;
    // Todavía se puede cobrar, según esta lectura. Si el error viene de un ledger
    // posterior, contestó un nodo del RPC que va por detrás.
    const failedIn = Number(e.details?.["ledger"] ?? 0);
    if (e.code === "ENVELOPE_CONFLICT" || e.code === "ENVELOPE_EXPIRED" || failedIn > after.ledger) throw behind();
    throw e;
  }
}
