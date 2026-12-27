/**
 * Lecturas previas al envío (preflights) y datos de salud.
 *
 * Todas son puras (no firman ni envían nada) y viven FUERA de la cola: un
 * 404/422 de preflight no debe esperar detrás de un job lento ni quemar cupo
 * de rate-limit. Dos fuentes:
 *  - Horizon para cuentas clásicas (existencia, trustline del activo, balances):
 *    es la API que la app ya usa para el historial y no depende de TTLs.
 *  - RPC por simulación para estado de contratos (`Pool.get_merchant`,
 *    `Pool.get_territory` de v2, `pocket.status`).
 *    OJO (CLAUDE.md): una lectura sobre entradas con TTL vencido la trata el
 *    host como restore. Para una LECTURA eso significa que la entrada existe
 *    (archivada): se responde con el dato, no con RESTORE_REQUIRED, que se
 *    reserva para el submit (ahí sí hay que restaurar antes de escribir).
 *  - RPC `getLedgerEntries` (vía getContractInstance) para saber si un C…
 *    existe antes de transferirle el activo por su SAC.
 *
 * Ningún mensaje crudo de red llega al cliente: los RPC_UNREACHABLE llevan
 * solo `{ stage }` en details —más un `reason` de lista cerrada en
 * `networkInfo`— y el texto del error va al log.
 *
 * Un error de contrato de una lectura se traduce con el esquema del despliegue
 * (src/errors.ts): "no existe" se reconoce por el NOMBRE del error, que es el
 * mismo con los dos esquemas aunque cambie su número (MerchantNotFound es el
 * #4 del Pool de v1 y el #104 del de v2).
 */
import { Address, Contract, Keypair, NotFoundError, StrKey, type Transaction, TransactionBuilder, rpc as sdkRpc, xdr, type Horizon } from "@stellar/stellar-sdk";
import type { AssetConfig, Config } from "../config.js";
import { type ErrorContext, RelayerError, errorContext, mapContractError, parseContractError, redeemErrorContext, withErrorContext } from "../errors.js";
import type { ChainHistory } from "../journal/resolve.js";
import type { Logger } from "../logger.js";
import { type PocketReading, pocketFromScVal } from "../pockets/status.js";
import type { ResidentCredential } from "../types.js";
import { addressToScVal, bytes32FromHex, bytes32ToScVal } from "./encode.js";
import { simulationErrorToRelayerError, type RpcLike } from "./submit.js";

/** Subconjunto de Horizon.Server que usamos; en tests se inyecta un falso. */
export interface HorizonLike {
  loadAccount(accountId: string): Promise<{ balances: Horizon.HorizonApi.BalanceLine[] }>;
}

/**
 * Subconjunto del RPC para networkInfo. A propósito SOLO métodos cuya respuesta
 * es JSON plano: `getHealth` y `getNetwork` no llevan XDR, así que el health
 * no depende de que el SDK sepa decodificar el ledger del protocolo vigente.
 *
 * `getLatestLedger` NO sirve aquí: el SDK decodifica en cada llamada la
 * cabecera (`LedgerHeader`) y los metadatos del cierre (`LedgerCloseMeta`), y
 * un SDK anterior al protocolo de la red lanza al encontrar un tipo que no
 * conoce. Así cayó `/v1/health` cuando testnet pasó al Protocolo 30
 * (noviembre de 2026): CAP-88 añade dos variantes a `StellarValue.ext` y el
 * SDK 17.0.1 no las conocía. Además `getHealth` pesa unos bytes; el otro trae
 * el ledger entero.
 */
export interface NetworkRpcLike {
  getNetwork(): Promise<{ passphrase: string; protocolVersion: string | number }>;
  getHealth(): Promise<{ status: string; latestLedger: number }>;
}

/**
 * Protocolo más alto contra el que esta versión está VERIFICADA: la sonda
 * (`npm run sonda`, workflow `sonda` de CI) pasó contra una red en ese
 * protocolo con el SDK del lockfile. No bloquea nada —la mayoría de los
 * upgrades no rompe a los clientes—: si la red va por delante, `/v1/health`
 * responde `protocolVerified: false` y el servicio lo avisa una vez en el log.
 * Se sube a mano, en el mismo PR en que la sonda pasa contra el protocolo nuevo.
 */
export const VERIFIED_PROTOCOL = 30;

/** Por qué `networkInfo` no pudo leer la red (lista cerrada; va en `details.reason`). */
export type NetworkFailureReason = "network" | "rpc_error" | "unexpected_response" | "network_mismatch";

/**
 * Subconjunto del RPC para contractExists. `rpc.Server.getContractInstance`
 * devuelve la instancia (ScContractInstance) o RECHAZA con un objeto plano
 * `{ code: 404, message: "Could not obtain contract instance from server" }`
 * (no un Error) cuando getLedgerEntries no trae la entrada. El valor no nos
 * interesa, solo si existe.
 */
export interface ContractRpcLike {
  getContractInstance(contractId: string): Promise<unknown>;
}

export interface HorizonAccountInfo {
  exists: boolean;
  /** Presente solo si la cuenta tiene trustline al activo indicado (código y emisor). */
  trustline?: { authorized: boolean; balance: string };
}

const DECIMAL_RE = /^(\d+)(?:\.(\d{1,7}))?$/;

/**
 * Texto de un rechazo para el LOG (nunca para el cliente). El SDK rechaza los
 * errores JSON-RPC con el objeto plano `{ code, message }` de la respuesta, no
 * con un Error: `String(e)` lo dejaría en "[object Object]".
 */
function errorMessage(e: unknown): string {
  if (e instanceof Error) {
    // fetch (undici) dice solo "fetch failed": el motivo real (ECONNREFUSED,
    // ENOTFOUND, timeout…) viene en `cause`.
    const cause = (e as { cause?: unknown }).cause;
    if (cause === undefined || cause === null) return e.message;
    const { code, message } = cause as { code?: unknown; message?: unknown };
    const why = typeof code === "string" ? code : typeof message === "string" ? message : undefined;
    return why ? `${e.message} (${why})` : e.message;
  }
  if (typeof e === "object" && e !== null) {
    const message = (e as { message?: unknown }).message;
    if (typeof message === "string") return message;
    try {
      return JSON.stringify(e).slice(0, 300);
    } catch {
      return Object.prototype.toString.call(e);
    }
  }
  return String(e);
}

/**
 * ¿El rechazo es un error JSON-RPC (el nodo CONTESTÓ, con error)? El SDK lanza
 * tal cual el `error` de la respuesta: `{ code: number, message: string }`.
 * Es lo que devuelve `getHealth` cuando el nodo está atrasado o arrancando.
 */
function jsonRpcError(e: unknown): { code: number; message: string } | undefined {
  if (typeof e !== "object" || e === null || e instanceof Error) return undefined;
  const { code, message } = e as { code?: unknown; message?: unknown };
  return typeof code === "number" && typeof message === "string" ? { code, message } : undefined;
}

/** ¿El rechazo de Horizon significa "la cuenta no existe" (404)? Lo reutiliza signer.ts. */
export function isHorizonNotFound(e: unknown): boolean {
  if (e instanceof NotFoundError) return true;
  // Cinturón y tirantes: cualquier NetworkError con status 404.
  if (typeof e === "object" && e !== null && "response" in e) {
    const status = (e as { response?: { status?: number } }).response?.status;
    return status === 404;
  }
  return false;
}

/**
 * ¿El rechazo de getContractInstance significa "no existe"? El SDK 17 rechaza
 * con `{ code: 404, message }` (objeto plano) tanto si la entrada no está como
 * si no es una instancia de contrato; cualquier otra cosa es fallo de red.
 */
function isContractNotFound(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const { code, message } = e as { code?: unknown; message?: unknown };
  if (code === 404) return true;
  return typeof message === "string" && /not found|could not obtain contract instance|expected contract/i.test(message);
}

function findAssetLine(
  balances: Horizon.HorizonApi.BalanceLine[],
  asset: Pick<AssetConfig, "code" | "issuer">,
): Horizon.HorizonApi.BalanceLineAsset | undefined {
  for (const b of balances) {
    if ("asset_code" in b && b.asset_code === asset.code && b.asset_issuer === asset.issuer) return b;
  }
  return undefined;
}

/** "341.2700000" (Horizon) → 3412700000n stroops. */
export function decimalToStroops(s: string): bigint {
  const m = DECIMAL_RE.exec(s);
  if (!m?.[1]) throw new RelayerError("INTERNAL", `Balance con formato inesperado: ${s}`);
  const whole = BigInt(m[1]);
  const frac = BigInt((m[2] ?? "").padEnd(7, "0"));
  return whole * 10_000_000n + frac;
}

/** Lo que la recuperación le pregunta al RPC sobre una cuenta (ver `chainHistory`). */
export interface AccountEntriesRpcLike {
  getLedgerEntries(...keys: xdr.LedgerKey[]): Promise<{ entries: Array<{ val: xdr.LedgerEntryData }>; latestLedger: number }>;
}

/** Lo que la recuperación le pregunta a Horizon (ver `chainHistory`). */
export interface HorizonHistoryLike {
  transactions(): { transaction(hash: string): { call(): Promise<{ successful: boolean; ledger_attr: number }> } };
}

/**
 * Las dos lecturas de respaldo de la recuperación (src/journal/resolve.ts),
 * para cuando la historia de transacciones del RPC no alcanza.
 *
 * La secuencia de la cuenta se lee en el RPC con `getLedgerEntries`, no con
 * `getAccount`: hace falta el `latestLedger` de esa misma respuesta, para saber
 * de qué ledger es el dato, y `getAccount` además convierte cualquier fallo de
 * red en "la cuenta no existe". La transacción se busca en Horizon, que
 * conserva la historia más tiempo. "No existe" se devuelve como `undefined`;
 * cualquier otro fallo se deja subir, porque de un servicio que no contesta no
 * se puede concluir nada.
 */
export function chainHistory(rpc: AccountEntriesRpcLike, horizon: HorizonHistoryLike): ChainHistory {
  return {
    async accountSequence(account: string): Promise<{ sequence: string | undefined; ledger: number }> {
      const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(account).xdrPublicKey() }));
      const res = await rpc.getLedgerEntries(key);
      const data = res.entries[0]?.val;
      return { sequence: data?.type === "account" ? data.value.seqNum.toString() : undefined, ledger: res.latestLedger };
    },
    async transaction(hash: string): Promise<{ successful: boolean; ledger: number } | undefined> {
      try {
        const tx = await horizon.transactions().transaction(hash).call();
        const ledger = Number(tx.ledger_attr);
        // Una respuesta que no se entiende no prueba nada: cuenta como una lectura fallida.
        if (typeof tx.successful !== "boolean" || !Number.isSafeInteger(ledger) || ledger <= 0) {
          throw new Error("Horizon devolvió una transacción sin `successful` o sin número de ledger.");
        }
        return { successful: tx.successful, ledger };
      } catch (e) {
        if (isHorizonNotFound(e)) return undefined;
        throw e;
      }
    },
  };
}

/**
 * Existencia y trustline al activo (código y emisor) de una cuenta clásica (G…).
 * Cuenta inexistente → `{ exists: false }` (no es error). Horizon caído → RPC_UNREACHABLE.
 */
export async function loadHorizonAccount(
  horizon: HorizonLike,
  address: string,
  asset: Pick<AssetConfig, "code" | "issuer">,
  logger?: Logger,
): Promise<HorizonAccountInfo> {
  let balances: Horizon.HorizonApi.BalanceLine[];
  try {
    balances = (await horizon.loadAccount(address)).balances;
  } catch (e) {
    if (isHorizonNotFound(e)) return { exists: false };
    const stage = "horizon.loadAccount";
    logger?.warn({ stage, err: errorMessage(e) }, "horizon: fallo de red");
    throw new RelayerError("RPC_UNREACHABLE", "Horizon no responde; reintenta en unos segundos.", { stage });
  }
  const line = findAssetLine(balances, asset);
  return line ? { exists: true, trustline: { authorized: line.is_authorized, balance: line.balance } } : { exists: true };
}

/** Saldo (stroops) del activo del faucet en la cuenta firmante. Sin trustline → 0n. */
export async function signerAssetBalanceStroops(horizon: HorizonLike, config: Config, logger?: Logger): Promise<bigint> {
  const info = await loadHorizonAccount(horizon, config.signerAccount, config.asset, logger);
  if (!info.exists) {
    // La cuenta origen de las transacciones no existe: es un error de despliegue, no del cliente.
    throw new RelayerError("INTERNAL", "La cuenta firmante del relayer no existe en la red (relayer mal configurado).", {
      signerAccount: config.signerAccount,
    });
  }
  if (!info.trustline) return 0n;
  return decimalToStroops(info.trustline.balance);
}

/**
 * ¿Existe el contrato `address` en la red? Un C… es válido como strkey sin que
 * nadie lo haya desplegado, y el SAC acepta transferir USDC a cualquier
 * dirección: sin este preflight, un faucet a un C… inventado quema 20 USDC
 * irrecuperables (y evade la ventana por address con C… aleatorios).
 * No existe → false · RPC caído → RPC_UNREACHABLE.
 */
export async function contractExists(rpc: ContractRpcLike, address: string, logger?: Logger): Promise<boolean> {
  try {
    await rpc.getContractInstance(address);
    return true;
  } catch (e) {
    if (isContractNotFound(e)) return false;
    const stage = "getContractInstance";
    logger?.warn({ stage, err: errorMessage(e) }, "rpc: fallo de red");
    throw new RelayerError("RPC_UNREACHABLE", "No se pudo contactar con el RPC de Stellar (getContractInstance).", {
      stage,
    });
  }
}

/** Lo que se ofrece por incluir una llamada a un contrato, en stroops, además de los recursos. */
export const SOROBAN_FEE = "500000";

/**
 * Simula una llamada a un contrato desde la cuenta firmante, sin firmar ni enviar
 * nada. Un fallo de red sale como RPC_UNREACHABLE; qué significa la respuesta lo
 * decide quien llama.
 */
async function simulateTx(
  rpc: RpcLike,
  config: Config,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  logger?: Logger,
): Promise<{ tx: Transaction; sim: sdkRpc.Api.SimulateTransactionResponse }> {
  let account;
  try {
    account = await rpc.getAccount(config.signerAccount);
  } catch (e) {
    const stage = "getAccount";
    logger?.warn({ stage, err: errorMessage(e) }, "rpc: fallo de red");
    throw new RelayerError("RPC_UNREACHABLE", "No se pudo contactar con el RPC de Stellar (getAccount).", { stage });
  }
  const tx = new TransactionBuilder(account, { fee: SOROBAN_FEE, networkPassphrase: config.networkPassphrase })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(config.txTimeoutSeconds)
    .build();
  try {
    return { tx, sim: await rpc.simulateTransaction(tx) };
  } catch (e) {
    const stage = "simulateTransaction";
    logger?.warn({ stage, err: errorMessage(e) }, "rpc: fallo de red");
    throw new RelayerError("RPC_UNREACHABLE", "No se pudo contactar con el RPC de Stellar (simulateTransaction).", {
      stage,
    });
  }
}

/** Lo mismo, cuando la transacción no hace falta. */
const simulateCall = async (...call: Parameters<typeof simulateTx>): Promise<sdkRpc.Api.SimulateTransactionResponse> => (await simulateTx(...call)).sim;

/**
 * Por qué no saldría la llamada que se simuló, o `undefined` si saldría. Es el
 * error que daría el envío, que vuelve a simular: entre una y otra puede cambiar
 * el estado.
 */
function refusalIn(
  sim: sdkRpc.Api.SimulateTransactionResponse,
  config: Config,
  contractId: string,
  method: string,
  logger: Logger | undefined,
  context: ErrorContext = errorContext(config),
): RelayerError | undefined {
  if (sdkRpc.Api.isSimulationRestore(sim)) {
    logger?.warn({ contractId }, `${method} (lectura previa): requiere restaurar entradas archivadas`);
    return new RelayerError(
      "RESTORE_REQUIRED",
      "Alguna entrada del ledger que usa esta operación tiene el TTL vencido y debe restaurarse antes (ver runbook).",
      { contractId },
    );
  }
  if (!sdkRpc.Api.isSimulationError(sim)) return undefined;
  return withErrorContext(simulationErrorToRelayerError(sim, contractId, config, logger, `${method} (lectura previa)`), context);
}

/**
 * Lectura previa de `Governance.mint_resident`: simula la MISMA llamada que
 * después firmará la cola. Si el contrato la rechazaría, lanza aquí el error
 * que daría el envío: ALREADY_RESIDENT si la dirección ya tiene su credencial,
 * BARRIO_ADMIN_NOT_SET si el territorio no tiene admin en la cadena… Así un
 * canje que no puede salir no gasta su código ni el cupo del día.
 *
 * No es una garantía: entre esta lectura y el envío puede cambiar el estado.
 * El envío vuelve a simular y, si falla ahí, el canje termina sin emitir nada
 * y el código queda libre otra vez.
 */
export async function assertCanMintResident(
  rpc: RpcLike,
  config: Config,
  args: xdr.ScVal[],
  logger?: Logger,
): Promise<void> {
  const governance = config.contracts.governance;
  const sim = await simulateCall(rpc, config, governance, "mint_resident", args, logger);
  const refusal = refusalIn(sim, config, governance, "mint_resident", logger);
  if (refusal !== undefined) throw refusal;
}

// ─── Credenciales de residente de v2 (Governance) ───────────────────────────
//
// En v2 la credencial se emite con `issue_credential(issuer, resident,
// territory_id)` y se revoca con `revoke_credential(issuer, resident)`. Las dos
// exigen que `issuer` sea la autoridad emisora del territorio: su admin propio,
// si Governance le asignó uno (`set_territory_admin`), y si no, el operador de
// Governance. El relayer pasa como `issuer` la cuenta con la que firma, la del
// operador: emite y revoca en los territorios sin admin propio, mientras siga
// siendo el operador. Si no lo es, Governance responde Unauthorized (#201), que
// sale como NOT_ISSUING_AUTHORITY (src/errors.ts), y aquí se averigua por qué.

/** Por qué el relayer no es la autoridad emisora del territorio. */
export type NotIssuingReason = "territory_admin" | "operator_changed";

/** El territorio tiene admin propio: emite y revoca él, con su propia cuenta. */
export const TERRITORY_ADMIN_MESSAGE = "Las credenciales de este territorio las emite y las revoca su admin, no este relayer.";
/** El operador de Governance ya no es la cuenta del relayer: está mal configurado. */
export const OPERATOR_CHANGED_MESSAGE =
  "El operador de Governance ya no es la cuenta de este relayer: no puede emitir ni revocar credenciales hasta que quien lo opera corrija su configuración.";

/** Un contrato devolvió algo que no tiene la forma de su interfaz. No debería pasar: va al log como error. */
function unexpectedReply(contractId: string, method: string, logger: Logger | undefined): RelayerError {
  logger?.error({ contractId, method }, "la respuesta no tiene la forma del contrato");
  return new RelayerError("INTERNAL", `El contrato devolvió una respuesta inesperada (${method}).`, { contractId, stage: method });
}

/** Los campos de un struct de Soroban (un mapa con claves símbolo), por nombre. `undefined` si no lo es. */
function structFields(value: xdr.ScVal | undefined): Map<string, xdr.ScVal> | undefined {
  if (value?.type !== "scvMap" || value.map === null) return undefined;
  const fields = new Map<string, xdr.ScVal>();
  for (const entry of value.map) {
    if (entry.key.type !== "scvSymbol") return undefined;
    fields.set(entry.key.sym.toString(), entry.val);
  }
  return fields;
}

/** Una cuenta G… o un contrato C…, lo único que puede ser un residente o un rol. `undefined` si el valor no es eso. */
function accountOrContract(value: xdr.ScVal | undefined): string | undefined {
  if (value?.type !== "scvAddress") return undefined;
  try {
    const strkey = Address.fromScVal(value).toString();
    return StrKey.isValidEd25519PublicKey(strkey) || StrKey.isValidContract(strkey) ? strkey : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `Credential { resident, territory_id, issued_at }` de Governance de v2, como
 * la devuelve `get_credential`. `undefined` si el valor no tiene esa forma.
 */
export function credentialFromScVal(value: xdr.ScVal | undefined): ResidentCredential | undefined {
  const fields = structFields(value);
  const resident = accountOrContract(fields?.get("resident"));
  const territory = fields?.get("territory_id");
  const issuedAt = fields?.get("issued_at");
  if (resident === undefined || territory?.type !== "scvBytes" || issuedAt?.type !== "scvU64") return undefined;
  const bytes = territory.bytes.value;
  const seconds = Number(issuedAt.u64);
  if (bytes.length !== 32 || !Number.isSafeInteger(seconds)) return undefined;
  return { resident, territoryId: Buffer.from(bytes).toString("hex"), issuedAt: seconds };
}

/**
 * La credencial de esa dirección en Governance de v2: simula
 * `get_credential(resident)`. NotAResident (#203) → `undefined`. Si la entrada
 * está archivada (el host pide restaurarla), la credencial existe y la
 * simulación la devuelve igual: es una lectura. Otro error → como el envío.
 */
export async function readCredential(rpc: RpcLike, config: Config, resident: string, logger?: Logger): Promise<ResidentCredential | undefined> {
  const governance = config.contracts.governance;
  const sim = await simulateCall(rpc, config, governance, "get_credential", [addressToScVal(resident)], logger);
  if (sdkRpc.Api.isSimulationError(sim)) {
    const parsed = parseContractError(sim, governance);
    if (parsed === undefined) throw simulationErrorToRelayerError(sim, governance, config, logger, "get_credential");
    const role = config.rolesByAddress[parsed.contractId] ?? "unknown";
    const error = mapContractError(role, parsed.code, parsed.contractId, errorContext(config));
    if (role === "governance" && error.details?.["name"] === "NotAResident") return undefined;
    throw error;
  }
  if (sdkRpc.Api.isSimulationRestore(sim)) {
    logger?.warn({ contractId: governance }, "get_credential: entrada archivada (TTL vencido); se lee igual");
  }
  const credential = credentialFromScVal(sim.result?.retval);
  if (credential?.resident !== resident) throw unexpectedReply(governance, "get_credential", logger);
  return credential;
}

/** El operador de Governance de v2, de `config() -> GovernanceConfig { admin, operator, treasury }`. */
async function governanceOperator(rpc: RpcLike, config: Config, logger: Logger | undefined): Promise<string> {
  const governance = config.contracts.governance;
  const sim = await simulateCall(rpc, config, governance, "config", [], logger);
  if (sdkRpc.Api.isSimulationError(sim)) {
    throw withErrorContext(simulationErrorToRelayerError(sim, governance, config, logger, "config"), errorContext(config));
  }
  const operator = accountOrContract(structFields(sim.result?.retval)?.get("operator"));
  if (operator === undefined) throw unexpectedReply(governance, "config", logger);
  return operator;
}

/**
 * Governance dijo que el relayer no es la autoridad emisora del territorio.
 * ¿Por qué? Si el operador de Governance sigue siendo la cuenta del relayer, el
 * territorio tiene admin propio, y emite y revoca él. Si no, el relayer está
 * mal configurado (o el admin de Governance cambió el operador): además de
 * responderlo, va al log como error.
 */
async function notIssuingAuthority(
  rpc: RpcLike,
  config: Config,
  error: RelayerError,
  territoryId: string,
  logger: Logger | undefined,
): Promise<RelayerError> {
  const operator = await governanceOperator(rpc, config, logger);
  const details = { ...error.details, territoryId };
  if (operator === config.signerAccount) {
    const reason: NotIssuingReason = "territory_admin";
    return new RelayerError("NOT_ISSUING_AUTHORITY", TERRITORY_ADMIN_MESSAGE, { ...details, reason });
  }
  logger?.error(
    { contractId: config.contracts.governance, signerAccount: config.signerAccount, operator, territoryId },
    "el operador de Governance ya no es la cuenta del relayer: no puede emitir ni revocar credenciales",
  );
  const reason: NotIssuingReason = "operator_changed";
  return new RelayerError("NOT_ISSUING_AUTHORITY", OPERATOR_CHANGED_MESSAGE, { ...details, reason });
}

/**
 * Lectura previa de una emisión o una revocación: simula la MISMA llamada que
 * después firmará la cola y, si Governance la rechazaría, lanza aquí el error
 * que daría el envío (ALREADY_RESIDENT, NOT_A_RESIDENT…). Si el rechazo es que
 * el relayer no es la autoridad del territorio, dice por qué (ver arriba).
 * Como `assertCanMintResident`, no es una garantía: el envío vuelve a simular.
 */
async function assertCredentialCall(
  rpc: RpcLike,
  config: Config,
  method: "issue_credential" | "revoke_credential",
  args: xdr.ScVal[],
  territoryId: string,
  logger: Logger | undefined,
): Promise<void> {
  const governance = config.contracts.governance;
  const sim = await simulateCall(rpc, config, governance, method, args, logger);
  const refusal = refusalIn(sim, config, governance, method, logger);
  if (refusal === undefined) return;
  throw refusal.code === "NOT_ISSUING_AUTHORITY" ? await notIssuingAuthority(rpc, config, refusal, territoryId, logger) : refusal;
}

/**
 * Lectura previa de `Governance.issue_credential(issuer, resident, territory_id)`
 * con sus mismos argumentos: NOT_ISSUING_AUTHORITY si el relayer no es la
 * autoridad del territorio (el contrato lo mira primero) y ALREADY_RESIDENT si
 * la dirección ya tiene credencial, de ese o de otro territorio.
 */
export function assertCanIssueCredential(rpc: RpcLike, config: Config, args: xdr.ScVal[], territoryId: string, logger?: Logger): Promise<void> {
  return assertCredentialCall(rpc, config, "issue_credential", args, territoryId, logger);
}

/**
 * Lectura previa de `Governance.revoke_credential(issuer, resident)` con sus
 * mismos argumentos: NOT_A_RESIDENT si la dirección ya no tiene credencial (el
 * contrato lo mira primero) y NOT_ISSUING_AUTHORITY si el relayer no es la
 * autoridad del territorio de esa credencial, `territoryId`.
 */
export function assertCanRevokeCredential(rpc: RpcLike, config: Config, args: xdr.ScVal[], territoryId: string, logger?: Logger): Promise<void> {
  return assertCredentialCall(rpc, config, "revoke_credential", args, territoryId, logger);
}

/**
 * ¿Existe en el Pool lo que lee `method`? Simula la lectura:
 * OK → true · restore requerido → true (existe, archivado) ·
 * el error del Pool que se llama `notFound` → false · otro error → como submit.
 */
async function poolEntryExists(
  rpc: RpcLike,
  config: Config,
  method: string,
  args: () => xdr.ScVal[],
  notFound: string,
  logger: Logger | undefined,
  logFields: Record<string, string>,
): Promise<boolean> {
  const pool = config.contracts.pool;
  const sim = await simulateCall(rpc, config, pool, method, args(), logger);

  if (sdkRpc.Api.isSimulationRestore(sim)) {
    // El host pide restaurar la entrada: la lectura en sí fue OK, luego la
    // entrada EXISTE (con TTL vencido). Para un preflight eso es suficiente;
    // RESTORE_REQUIRED se reserva para el submit.
    logger?.warn({ contractId: pool, ...logFields }, `${method}: entrada archivada (TTL vencido); se trata como existente`);
    return true;
  }
  if (sdkRpc.Api.isSimulationError(sim)) {
    const parsed = parseContractError(sim, pool);
    if (parsed) {
      const role = config.rolesByAddress[parsed.contractId] ?? "unknown";
      const error = mapContractError(role, parsed.code, parsed.contractId, errorContext(config));
      if (role === "pool" && error.details?.["name"] === notFound) return false;
      throw error;
    }
    throw simulationErrorToRelayerError(sim, pool, config, logger, method);
  }
  return true;
}

/**
 * ¿Existe ya el comercio en el Pool? Simula `get_merchant(address)`:
 * OK → true · restore requerido → true (existe, archivado) ·
 * MerchantNotFound del Pool (#4 en v1, #104 en v2) → false · otro error → como submit.
 */
export function merchantExists(rpc: RpcLike, config: Config, address: string, logger?: Logger): Promise<boolean> {
  // Sin `async`: devuelve la promesa de `poolEntryExists` tal cual, sin un salto
  // de promesa más que cuando la lectura vivía aquí. Los argumentos se arman
  // dentro, así que una dirección inválida sigue saliendo como promesa rechazada.
  return poolEntryExists(rpc, config, "get_merchant", () => [addressToScVal(address)], "MerchantNotFound", logger, { address });
}

/**
 * ¿Existe ya el territorio en el Pool de v2? Simula `get_territory(id)`:
 * OK → true · restore requerido → true (existe, archivado) ·
 * TerritoryNotFound (#102) → false · otro error → como submit.
 */
export function territoryExists(rpc: RpcLike, config: Config, territoryId: string, logger?: Logger): Promise<boolean> {
  return poolEntryExists(rpc, config, "get_territory", () => [bytes32ToScVal(bytes32FromHex(territoryId))], "TerritoryNotFound", logger, {
    territoryId,
  });
}

/**
 * Un bolsillo y el ledger en el que se leyó: simula `status(pocket_id)` de
 * `pocket`. Si no existe, POCKET_NOT_FOUND. Si alguna entrada está archivada,
 * existe y la simulación lo devuelve igual.
 */
export async function readPocket(rpc: RpcLike, config: Config, contract: string, pocketId: string, logger?: Logger): Promise<PocketReading> {
  const sim = await simulateCall(rpc, config, contract, "status", [bytes32ToScVal(bytes32FromHex(pocketId))], logger);
  if (sdkRpc.Api.isSimulationError(sim)) {
    throw withErrorContext(simulationErrorToRelayerError(sim, contract, config, logger, "status"), errorContext(config));
  }
  if (sdkRpc.Api.isSimulationRestore(sim)) {
    logger?.warn({ contractId: contract }, "status: entrada archivada (TTL vencido); se lee igual");
  }
  const pocket = pocketFromScVal(sim.result?.retval);
  if (pocket === undefined) throw unexpectedReply(contract, "status", logger);
  return { pocket, ledger: sim.latestLedger };
}

/**
 * Lectura previa del cobro de un sobre, con los argumentos que se van a firmar.
 * Con el sobre ya comprobado contra el bolsillo, lo que puede faltar es cosa del
 * comercio: estar en el Pool (MERCHANT_NOT_FOUND) y poder recibir el activo
 * (NO_TRUSTLINE, TRUSTLINE_DEAUTHORIZED…). Devuelve la transacción armada, sin
 * firmar: la orden `redeem` la firma y la envía; el relayer arma otra en la cola.
 */
export async function prepareRedeem(rpc: RpcLike, config: Config, contract: string, args: xdr.ScVal[], logger?: Logger): Promise<Transaction> {
  const { tx, sim } = await simulateTx(rpc, config, contract, "redeem", args, logger);
  const refusal = refusalIn(sim, config, contract, "redeem", logger, redeemErrorContext(config));
  if (refusal !== undefined) throw refusal;
  return sdkRpc.assembleTransaction(tx, sim).build();
}

/**
 * Versión de protocolo y último ledger del RPC (health), sin decodificar XDR:
 * `getNetwork` + `getHealth` (ver `NetworkRpcLike`).
 *
 * El fallo se clasifica en `details.reason` para que se diagnostique desde la
 * propia respuesta y no leyendo el código:
 *  - `network`: el RPC no contestó (red, timeout, HTTP ≠ 2xx).
 *  - `rpc_error`: contestó con un error JSON-RPC o con un `status` que no es
 *    "healthy" (nodo atrasado o arrancando).
 *  - `unexpected_response`: contestó algo que este relayer no entiende.
 *  - `network_mismatch`: el RPC es de OTRA red que la de `NETWORK`. No es una
 *    caída sino un despliegue mal hecho → INTERNAL, como la cuenta firmante
 *    inexistente; todas las firmas serían inválidas en esa red.
 */
export async function networkInfo(
  rpc: NetworkRpcLike,
  networkPassphrase: string,
  logger?: Logger,
): Promise<{ protocolVersion: number; latestLedger: number }> {
  const stage = "networkInfo";
  const unreachable = (reason: NetworkFailureReason, message: string): RelayerError =>
    new RelayerError("RPC_UNREACHABLE", message, { stage, reason });

  let net: Awaited<ReturnType<NetworkRpcLike["getNetwork"]>> | null | undefined;
  let health: Awaited<ReturnType<NetworkRpcLike["getHealth"]>> | null | undefined;
  try {
    [net, health] = await Promise.all([rpc.getNetwork(), rpc.getHealth()]);
  } catch (e) {
    const rpcError = jsonRpcError(e);
    if (rpcError) {
      logger?.warn({ stage, reason: "rpc_error", rpcCode: rpcError.code, err: rpcError.message }, "rpc: el nodo respondió con un error");
      throw unreachable("rpc_error", "El RPC de Stellar respondió con un error (puede estar atrasado o arrancando).");
    }
    logger?.warn({ stage, reason: "network", err: errorMessage(e) }, "rpc: fallo de red");
    throw unreachable("network", "El RPC de Stellar no responde.");
  }

  const protocolVersion = Number(net?.protocolVersion);
  const latestLedger = Number(health?.latestLedger);
  const wellFormed =
    typeof net?.passphrase === "string" &&
    net.passphrase.length > 0 &&
    Number.isSafeInteger(protocolVersion) &&
    protocolVersion > 0 &&
    typeof health?.status === "string" &&
    Number.isSafeInteger(latestLedger) &&
    latestLedger > 0;
  if (!net || !health || !wellFormed) {
    // error, no warn: no es un parpadeo de red, es una incompatibilidad que no se arregla sola.
    logger?.error({ stage, reason: "unexpected_response" }, "rpc: respuesta de getNetwork/getHealth con forma inesperada");
    throw unreachable(
      "unexpected_response",
      "El RPC de Stellar respondió algo que este relayer no reconoce; puede necesitar una actualización.",
    );
  }
  if (net.passphrase !== networkPassphrase) {
    logger?.error(
      { stage, reason: "network_mismatch", expected: networkPassphrase, got: net.passphrase },
      "rpc: el RPC configurado pertenece a otra red",
    );
    throw new RelayerError("INTERNAL", "El RPC configurado pertenece a otra red que NETWORK (relayer mal configurado).", {
      stage,
      reason: "network_mismatch",
    });
  }
  if (health.status !== "healthy") {
    logger?.warn({ stage, reason: "rpc_error", status: health.status }, "rpc: el nodo no se declara healthy");
    throw unreachable("rpc_error", "El RPC de Stellar respondió con un error (puede estar atrasado o arrancando).");
  }
  return { protocolVersion, latestLedger };
}
