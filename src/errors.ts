/**
 * Modelo de errores del relayer.
 *
 * Toda respuesta de error tiene la forma
 *   { ok: false, error: { code, message, retryable, details? } }
 * y el HTTP status se deriva del `code` (tabla HTTP_BY_CODE).
 *
 * Los errores de contrato (`Error(Contract, #N)`) se atribuyen al contrato que
 * falló usando los eventos de diagnóstico de la simulación: los códigos de
 * Pool, Governance, yield_adapter y el SAC del activo colisionan entre sí
 * (p. ej. #5 es AlreadyResident en Governance pero InsufficientShares en el
 * adapter), así que nunca se mapea un número sin saber de qué contrato viene.
 *
 * Qué significa cada número depende además del esquema del despliegue:
 *  - con el 1 (v1), las tablas de este archivo, espejo de los contratos de v1;
 *  - con el 2 (v2), el archivo de vectores de los contratos
 *    (src/errorVectors.ts) da el NOMBRE del error según el contrato que lo
 *    devolvió, y `V2_CONTRACT_ERRORS` el código y el mensaje de ese nombre.
 * El SAC del activo es el mismo con los dos. Sus errores, y los del pago del
 * faucet, nombran el activo de la configuración (`ErrorContext.assetCode`).
 *
 * src/stellar/submit.ts traduce sin saber el esquema ni el activo. Por eso
 * cada error que sale de aquí recuerda de dónde viene, y `withErrorContext` lo
 * vuelve a traducir con la configuración: lo hacen el servicio y las lecturas
 * previas (src/stellar/service.ts y reads.ts) antes de que el error llegue a
 * la respuesta o al diario de tareas.
 *
 * XDR: este repo usa @stellar/stellar-sdk 17 (XDR basado en clases: campos
 * como propiedades readonly, uniones con discriminante `.type`). Ver
 * docs/SDK17_XDR.md.
 */
import { StrKey, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { type V2Contract, errorVectors, isV2Contract } from "./errorVectors.js";

export type ErrorCode =
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "BARRIO_NOT_FOUND"
  | "BARRIO_ADMIN_NOT_SET"
  | "ACCOUNT_NOT_FOUND"
  | "TERRITORY_NOT_FOUND"
  | "MERCHANT_NOT_FOUND"
  | "NOT_A_RESIDENT"
  | "ALREADY_RESIDENT"
  | "MERCHANT_EXISTS"
  | "TERRITORY_EXISTS"
  | "PAYLOAD_TOO_LARGE"
  | "NO_TRUSTLINE"
  | "TRUSTLINE_DEAUTHORIZED"
  | "IDEMPOTENCY_MISMATCH"
  | "CONTRACT_ERROR"
  | "CONSENT_NOT_ALLOWED"
  | "RATE_LIMITED"
  | "UNAUTHORIZED_ADMIN"
  | "TX_FAILED"
  | "FAUCET_EMPTY"
  | "RPC_UNREACHABLE"
  | "QUEUE_FULL"
  | "RESTORE_REQUIRED"
  | "TX_TIMEOUT"
  | "TX_EXPIRED"
  | "TX_OUTCOME_UNKNOWN"
  | "RELAYER_RESTARTED"
  | "INVITE_REQUIRED"
  | "INVITE_MALFORMED"
  | "INVITE_NOT_FOUND"
  | "INVITE_REVOKED"
  | "INVITE_EXPIRED"
  | "INVITE_ISSUER_RETIRED"
  | "INVITE_ALREADY_REDEEMED"
  | "INVITE_IN_USE"
  | "INVITE_ALREADY_ISSUED"
  | "OPERATOR_UNAUTHORIZED"
  // Con v2, el relayer no es la autoridad que emite y revoca las credenciales
  // de ese territorio: su admin propio, o un operador de Governance que ya no
  // es la cuenta del relayer. Reintentar no cambia nada.
  | "NOT_ISSUING_AUTHORITY"
  // Pago diferido: el bolsillo no está en la cadena, sus llaves no pasan la
  // verificación, o falta la lista de Google para verificarlas.
  | "POCKET_NOT_FOUND"
  | "ATTESTATION_REJECTED"
  | "REVOCATION_LIST_UNAVAILABLE"
  // Pago diferido: el sobre no vale para ese bolsillo, su llave ya pagó otro, o
  // pasó el plazo para cobrarlo. Los tres son definitivos.
  | "ENVELOPE_REJECTED"
  | "ENVELOPE_CONFLICT"
  | "ENVELOPE_EXPIRED"
  | "INTERNAL";

export const HTTP_BY_CODE: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  NOT_FOUND: 404,
  BARRIO_NOT_FOUND: 404,
  BARRIO_ADMIN_NOT_SET: 404,
  ACCOUNT_NOT_FOUND: 404,
  TERRITORY_NOT_FOUND: 404,
  MERCHANT_NOT_FOUND: 404,
  NOT_A_RESIDENT: 404,
  ALREADY_RESIDENT: 409,
  MERCHANT_EXISTS: 409,
  TERRITORY_EXISTS: 409,
  PAYLOAD_TOO_LARGE: 413,
  NO_TRUSTLINE: 422,
  TRUSTLINE_DEAUTHORIZED: 422,
  IDEMPOTENCY_MISMATCH: 422,
  CONTRACT_ERROR: 422,
  // Registro de un comercio con el esquema 2: el consentimiento no está en CONSENT_HASHES (TM-V2-03).
  CONSENT_NOT_ALLOWED: 422,
  RATE_LIMITED: 429,
  UNAUTHORIZED_ADMIN: 502,
  TX_FAILED: 502,
  FAUCET_EMPTY: 503,
  RPC_UNREACHABLE: 503,
  QUEUE_FULL: 503,
  RESTORE_REQUIRED: 503,
  TX_TIMEOUT: 503,
  TX_EXPIRED: 503,
  TX_OUTCOME_UNKNOWN: 503,
  RELAYER_RESTARTED: 503,
  INVITE_REQUIRED: 403,
  INVITE_MALFORMED: 400,
  INVITE_NOT_FOUND: 404,
  INVITE_REVOKED: 410,
  INVITE_EXPIRED: 410,
  INVITE_ISSUER_RETIRED: 410,
  INVITE_ALREADY_REDEEMED: 409,
  INVITE_IN_USE: 409,
  INVITE_ALREADY_ISSUED: 409,
  OPERATOR_UNAUTHORIZED: 401,
  NOT_ISSUING_AUTHORITY: 403,
  POCKET_NOT_FOUND: 404,
  ATTESTATION_REJECTED: 422,
  REVOCATION_LIST_UNAVAILABLE: 503,
  ENVELOPE_REJECTED: 422,
  ENVELOPE_CONFLICT: 409,
  ENVELOPE_EXPIRED: 410,
  INTERNAL: 500,
};

/** Códigos que el cliente puede reintentar tal cual (misma request). */
const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "RATE_LIMITED",
  "RPC_UNREACHABLE",
  "QUEUE_FULL",
  "TX_TIMEOUT",
  "RESTORE_REQUIRED",
  // La transacción caducó sin aplicarse, o el relayer se reinició antes de
  // enviarla: en los dos casos no pasó nada en la cadena.
  "TX_EXPIRED",
  "RELAYER_RESTARTED",
  // Otra dirección está canjeando ese código ahora mismo. Si su canje no llega
  // a aplicarse, el código vuelve a quedar libre.
  "INVITE_IN_USE",
  "REVOCATION_LIST_UNAVAILABLE",
  // TX_OUTCOME_UNKNOWN no está aquí a propósito: no se sabe si se aplicó, y
  // reintentar podría ejecutarla dos veces. La cierra quien opera el relayer.
]);

export type ErrorDetails = Record<string, string | number | boolean | null>;

export interface ErrorBody {
  ok: false;
  error: { code: ErrorCode; message: string; retryable: boolean; details?: ErrorDetails };
}

export class RelayerError extends Error {
  readonly code: ErrorCode;
  readonly http: number;
  readonly retryable: boolean;
  readonly details: ErrorDetails | undefined;

  constructor(code: ErrorCode, message: string, details?: ErrorDetails) {
    super(message);
    this.name = "RelayerError";
    this.code = code;
    this.http = HTTP_BY_CODE[code];
    this.retryable = RETRYABLE.has(code);
    this.details = details;
  }

  toBody(): ErrorBody {
    return {
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        retryable: this.retryable,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export function isRelayerError(e: unknown): e is RelayerError {
  return e instanceof RelayerError;
}

// ─────────────────────────────────────────────────────────────────────────────
// Contratos conocidos y sus tablas de errores (espejo de contracts/*/src/lib.rs)
// ─────────────────────────────────────────────────────────────────────────────

/** Rol de cada contrato que el relayer conoce (por address). */
export type ContractRole =
  | "pool"
  | "governance"
  | "treasury"
  | "rewards"
  | "yield_adapter"
  | "usdc_sac"
  | "blend_pool"
  | "pocket";

interface ContractErrorSpec {
  name: string;
  code: ErrorCode;
  message: string;
}

/** contracts/pool/src/lib.rs — enum Error */
const POOL_ERRORS: Record<number, ContractErrorSpec> = {
  1: { name: "NotInitialized", code: "CONTRACT_ERROR", message: "El contrato Pool no está inicializado." },
  2: { name: "AlreadyInitialized", code: "CONTRACT_ERROR", message: "El contrato Pool ya estaba inicializado." },
  3: { name: "Unauthorized", code: "UNAUTHORIZED_ADMIN", message: "La cuenta del relayer no es el admin del Pool (relayer mal configurado)." },
  4: { name: "MerchantNotFound", code: "NOT_FOUND", message: "El comercio no existe." },
  5: { name: "MerchantNotVerified", code: "CONTRACT_ERROR", message: "El comercio no está verificado." },
  6: { name: "BarrioNotFound", code: "BARRIO_NOT_FOUND", message: "El barrio no existe en el Pool." },
  7: { name: "InvalidAmount", code: "CONTRACT_ERROR", message: "Monto inválido." },
  8: { name: "InvalidTipBps", code: "CONTRACT_ERROR", message: "tip_bps inválido." },
  9: { name: "AdapterNotConfigured", code: "CONTRACT_ERROR", message: "El Pool no tiene yield_adapter configurado." },
  10: { name: "InsufficientLiquidity", code: "CONTRACT_ERROR", message: "El depósito violaría el colchón líquido del barrio." },
  11: { name: "AdapterHasPositions", code: "CONTRACT_ERROR", message: "El adapter aún tiene posiciones." },
  12: { name: "InvalidBps", code: "CONTRACT_ERROR", message: "Basis points inválidos." },
};

/** contracts/governance/src/lib.rs — enum Error */
const GOVERNANCE_ERRORS: Record<number, ContractErrorSpec> = {
  1: { name: "NotInitialized", code: "CONTRACT_ERROR", message: "El contrato Governance no está inicializado." },
  2: { name: "AlreadyInitialized", code: "CONTRACT_ERROR", message: "Governance ya estaba inicializado." },
  3: { name: "Unauthorized", code: "UNAUTHORIZED_ADMIN", message: "La cuenta del relayer no es el admin de este barrio (relayer mal configurado)." },
  4: { name: "BarrioAdminNotSet", code: "BARRIO_ADMIN_NOT_SET", message: "El barrio no tiene admin configurado on-chain." },
  5: { name: "AlreadyResident", code: "ALREADY_RESIDENT", message: "Esta dirección ya tiene su soulbound de residente." },
  6: { name: "NotAResident", code: "CONTRACT_ERROR", message: "No es residente." },
  7: { name: "ProposalNotFound", code: "NOT_FOUND", message: "Propuesta no encontrada." },
  8: { name: "InvalidDuration", code: "CONTRACT_ERROR", message: "Duración inválida." },
  9: { name: "InvalidAmount", code: "CONTRACT_ERROR", message: "Monto inválido." },
  10: { name: "AlreadyVoted", code: "CONTRACT_ERROR", message: "Ya votó." },
  11: { name: "ProposalClosed", code: "CONTRACT_ERROR", message: "Propuesta cerrada." },
  12: { name: "ProposalNotActive", code: "CONTRACT_ERROR", message: "Propuesta no activa." },
};

/** contracts/yield_adapter/src/lib.rs — enum Error (¡colisiona con Pool/Governance!) */
const ADAPTER_ERRORS: Record<number, ContractErrorSpec> = {
  1: { name: "NotInitialized", code: "CONTRACT_ERROR", message: "El yield_adapter no está inicializado." },
  2: { name: "AlreadyInitialized", code: "CONTRACT_ERROR", message: "El yield_adapter ya estaba inicializado." },
  3: { name: "Unauthorized", code: "CONTRACT_ERROR", message: "El Pool no está autorizado en el yield_adapter." },
  4: { name: "InvalidAmount", code: "CONTRACT_ERROR", message: "Monto inválido para el yield_adapter (¿shares demasiado pequeños?)." },
  5: { name: "InsufficientShares", code: "CONTRACT_ERROR", message: "El barrio no tiene suficientes shares en el yield_adapter." },
};

/**
 * Stellar Asset Contract — rs-soroban-env `contract_error.rs` (enum
 * ContractError, numerado desde 1: InternalError=1, OperationNotSupportedError=2,
 * AlreadyInitializedError=3, UnauthorizedError=4, AuthenticationError=5,
 * AccountMissingError=6, AccountIsNotClassic=7, NegativeAmountError=8,
 * AllowanceError=9, BalanceError=10, BalanceDeauthorizedError=11,
 * OverflowError=12, TrustlineMissingError=13, InsufficientAccountReserve=14,
 * TooManyAccountSubentries=15).
 * OJO: NO copiar el mapeo `#7 → InsufficientBalance` de la app (SAC #7 es
 * AccountIsNotClassic). Los relevantes para el faucet son 6/10/11/13.
 * Vale para los dos esquemas: el SAC es el de Stellar, no uno de RAÍZ.
 * Los tres que hablan del activo (#10, #11 y #13) están en `SAC_ASSET_ERRORS`.
 */
const SAC_ERRORS: Record<number, ContractErrorSpec> = {
  1: { name: "InternalError", code: "CONTRACT_ERROR", message: "Error interno del SAC." },
  2: { name: "OperationNotSupportedError", code: "CONTRACT_ERROR", message: "Operación no soportada por el SAC." },
  3: { name: "AlreadyInitializedError", code: "CONTRACT_ERROR", message: "SAC ya inicializado." },
  4: { name: "UnauthorizedError", code: "CONTRACT_ERROR", message: "No autorizado en el SAC." },
  5: { name: "AuthenticationError", code: "CONTRACT_ERROR", message: "Error de autenticación en el SAC." },
  6: { name: "AccountMissingError", code: "ACCOUNT_NOT_FOUND", message: "La cuenta destino no existe en la red (fondéala primero con friendbot)." },
  7: { name: "AccountIsNotClassic", code: "CONTRACT_ERROR", message: "La cuenta no es una cuenta clásica." },
  8: { name: "NegativeAmountError", code: "CONTRACT_ERROR", message: "Monto negativo." },
  9: { name: "AllowanceError", code: "CONTRACT_ERROR", message: "Allowance insuficiente." },
  12: { name: "OverflowError", code: "CONTRACT_ERROR", message: "Overflow en el SAC." },
  14: { name: "InsufficientAccountReserve", code: "CONTRACT_ERROR", message: "La cuenta no tiene reserva de XLM suficiente para la operación del SAC." },
  15: { name: "TooManyAccountSubentries", code: "CONTRACT_ERROR", message: "La cuenta tiene demasiadas subentradas para la operación del SAC." },
};

/** Los textos que nombran el activo del faucet. */
export interface AssetMessages {
  /** NO_TRUSTLINE: la cuenta destino no tiene trustline al activo. */
  noTrustline: string;
  /** TRUSTLINE_DEAUTHORIZED: su trustline al activo está desautorizada. */
  deauthorized: string;
  /** FAUCET_EMPTY: la cuenta firmante no tiene bastante del activo. */
  faucetEmpty: string;
}

/**
 * Los textos del activo, con su código (`USDC`, `EURC`…). Son los mismos para
 * la lectura previa del faucet (src/stellar/service.ts), para el SAC y para la
 * operación `payment`. Sin código —quien traduce sin la configuración, como
 * src/stellar/submit.ts— dicen "el activo del faucet", y el servicio los
 * vuelve a traducir con el código antes de responder (`withErrorContext`).
 */
export function assetMessages(assetCode?: string): AssetMessages {
  const refund = "Hay que re-fondear la cuenta firmante (el admin en v1, el operador en v2; ver el runbook).";
  if (assetCode === undefined) {
    return {
      noTrustline: "La cuenta destino no tiene trustline al activo del faucet. La app debe crearla antes de pedir el faucet.",
      deauthorized: "La trustline de la cuenta destino al activo del faucet está desautorizada.",
      faucetEmpty: `El faucet no tiene saldo suficiente del activo. ${refund}`,
    };
  }
  return {
    noTrustline: `La cuenta destino no tiene trustline al ${assetCode} del faucet. La app debe crearla antes de pedir el faucet.`,
    deauthorized: `La trustline ${assetCode} de la cuenta destino está desautorizada.`,
    faucetEmpty: `El faucet no tiene ${assetCode} suficiente. ${refund}`,
  };
}

/** Los errores del SAC que hablan del activo: su texto sale de `assetMessages`. */
const SAC_ASSET_ERRORS: Record<number, { name: string; code: ErrorCode; text: keyof AssetMessages }> = {
  10: { name: "BalanceError", code: "FAUCET_EMPTY", text: "faucetEmpty" },
  11: { name: "BalanceDeauthorizedError", code: "TRUSTLINE_DEAUTHORIZED", text: "deauthorized" },
  13: { name: "TrustlineMissingError", code: "NO_TRUSTLINE", text: "noTrustline" },
};

/**
 * Los del SAC al cobrar un sobre: de `pocket` sale el monto para el comercio y,
 * aparte, el aporte para el Pool. El error no dice de quién es el saldo. Casi
 * siempre es del comercio; de los otros dos lo es solo si el emisor lo congela o lo
 * retira. Y una cuenta que no existe da el mismo #13 que una sin trustline.
 */
const SAC_MERCHANT_ERRORS: Record<number, ContractErrorSpec> = {
  10: { name: "BalanceError", code: "CONTRACT_ERROR", message: "El monto no cabe en la trustline del comercio, o el emisor del activo retiró el saldo de los bolsillos." },
  11: { name: "BalanceDeauthorizedError", code: "TRUSTLINE_DEAUTHORIZED", message: "El emisor del activo tiene congelado el saldo del comercio, el de los bolsillos o el del Pool." },
  13: { name: "TrustlineMissingError", code: "NO_TRUSTLINE", message: "La cuenta del comercio no existe o no tiene trustline al activo del bolsillo." },
};

function sacSpec(code: number, context: ErrorContext | undefined): ContractErrorSpec | undefined {
  const merchant = context?.payee === "merchant" ? SAC_MERCHANT_ERRORS[code] : undefined;
  if (merchant !== undefined) return merchant;
  const asset = SAC_ASSET_ERRORS[code];
  if (asset === undefined) return SAC_ERRORS[code];
  return { name: asset.name, code: asset.code, message: assetMessages(context?.assetCode)[asset.text] };
}

/**
 * contracts/pocket/src/lib.rs — enum Error. Solo los de las funciones que llama
 * el relayer, `status` y `redeem`. `pocket` se despliega aparte de los cinco
 * contratos y sus errores no están en el archivo de vectores de los demás.
 */
const POCKET_ERRORS: Record<number, ContractErrorSpec> = {
  601: { name: "PocketNotFound", code: "POCKET_NOT_FOUND", message: "No hay ningún bolsillo con ese identificador." },
  604: { name: "InvalidAmount", code: "ENVELOPE_REJECTED", message: "El monto del sobre tiene que ser mayor que cero." },
  607: { name: "KeyNotFound", code: "ENVELOPE_REJECTED", message: "El bolsillo no tiene una llave con ese índice." },
  608: { name: "KeyUsed", code: "ENVELOPE_CONFLICT", message: "Esa llave del bolsillo ya pagó un sobre." },
  609: { name: "AmountOverCap", code: "ENVELOPE_REJECTED", message: "El monto pasa del tope del bolsillo." },
  610: { name: "RedeemExpired", code: "ENVELOPE_EXPIRED", message: "El plazo para cobrar los sobres de este bolsillo ya pasó." },
  613: { name: "PaymentMismatch", code: "CONTRACT_ERROR", message: "El Pool no movió justo el monto y su aporte: el pago se deshizo." },
};

/**
 * Las tablas por rol: las de v1 (esquema 1) y la de `pocket`, que solo existe
 * con el 2. El SAC va aparte: es el mismo con los dos esquemas.
 */
const TABLES: Partial<Record<ContractRole, Record<number, ContractErrorSpec>>> = {
  pool: POOL_ERRORS,
  governance: GOVERNANCE_ERRORS,
  yield_adapter: ADAPTER_ERRORS,
  pocket: POCKET_ERRORS,
};

// ─────────────────────────────────────────────────────────────────────────────
// Contratos de v2 (esquema 2): el número sale del archivo de vectores
// ─────────────────────────────────────────────────────────────────────────────

/** Lo que el relayer responde para un error de v2, una vez conocido su nombre. */
export interface V2ErrorSpec {
  code: ErrorCode;
  message: string;
}

/**
 * El código y el mensaje de cada error de los contratos de v2, por contrato y
 * por NOMBRE: el número lo da config/vectors/errors.json (src/errorVectors.ts).
 * Tiene exactamente los nombres de ese archivo, ni uno más
 * (test/errorsV2.test.ts). Casi todos son CONTRACT_ERROR (422); tienen código
 * propio los que la API distingue: el territorio, el comercio y la credencial
 * que no existen o que ya existen, y el `Unauthorized` de Governance, que solo
 * sale de emitir o revocar una credencial sin ser la autoridad de su territorio
 * (NOT_ISSUING_AUTHORITY, 403: el canje y la revocación lo dicen así, y
 * reintentar no cambia nada).
 *
 * Los mensajes describen la condición que comprueba el contrato (el código de
 * contracts/<contrato>/src en el monorepo), no la operación del relayer que lo
 * encontró: el mismo error puede salir de varias funciones.
 */
export const V2_CONTRACT_ERRORS: Readonly<Record<V2Contract, Readonly<Record<string, V2ErrorSpec>>>> = {
  pool: {
    Unauthorized: {
      code: "CONTRACT_ERROR",
      message:
        "El Pool rechazó la llamada: quien la hace no es el operador ni la otra dirección que la función admite (el comercio, o el Treasury cuando ejecuta una propuesta).",
    },
    TerritoryNotFound: { code: "TERRITORY_NOT_FOUND", message: "El territorio no existe en el Pool." },
    TerritoryExists: { code: "TERRITORY_EXISTS", message: "El territorio ya está registrado en el Pool." },
    MerchantNotFound: { code: "MERCHANT_NOT_FOUND", message: "El comercio no está registrado en el Pool." },
    MerchantExists: { code: "MERCHANT_EXISTS", message: "El comercio ya está registrado en el Pool." },
    InvalidAmount: {
      code: "CONTRACT_ERROR",
      message: "Monto inválido para el Pool: tiene que ser mayor que cero y, si sale del fondo de un territorio, no pasar de su saldo.",
    },
    InvalidName: { code: "CONTRACT_ERROR", message: "Nombre inválido para el Pool: de 2 a 40 caracteres; el de un territorio no puede ir vacío." },
    InvalidCoordinates: { code: "CONTRACT_ERROR", message: "Coordenadas fuera de rango: la latitud va de −90° a 90° y la longitud de −180° a 180°." },
    ConsentRequired: { code: "CONTRACT_ERROR", message: "Falta el consentimiento del comercio: su hash no puede ser 32 bytes a cero." },
    InsufficientLiquidity: { code: "CONTRACT_ERROR", message: "El depósito dejaría el fondo del territorio por debajo de su colchón líquido." },
    InvalidBps: { code: "CONTRACT_ERROR", message: "Basis points inválidos: como mucho 10 000 (el 100 %)." },
    InvalidPage: { code: "CONTRACT_ERROR", message: "Página demasiado grande: como mucho 50 elementos por llamada." },
    InvalidOperator: { code: "CONTRACT_ERROR", message: "El operador del Pool no puede ser su admin." },
    NotAContract: { code: "CONTRACT_ERROR", message: "El activo, el Treasury, Rewards y el adapter del Pool tienen que ser direcciones de contrato." },
  },
  governance: {
    Unauthorized: {
      code: "NOT_ISSUING_AUTHORITY",
      message:
        "Governance rechazó la llamada: quien emite o revoca la credencial no es la autoridad del territorio (su admin, o el operador si no tiene).",
    },
    AlreadyResident: { code: "ALREADY_RESIDENT", message: "Esta dirección ya tiene una credencial de residente." },
    NotAResident: { code: "NOT_A_RESIDENT", message: "Esta dirección no tiene credencial de residente, o la tiene de otro territorio." },
    NotEligible: { code: "CONTRACT_ERROR", message: "La credencial se emitió después de crearse la propuesta: no vota en ella." },
    ProposalNotFound: { code: "CONTRACT_ERROR", message: "La propuesta no existe." },
    InvalidDuration: { code: "CONTRACT_ERROR", message: "Duración inválida: una propuesta dura de 3 a 14 días." },
    InvalidAmount: { code: "CONTRACT_ERROR", message: "Monto inválido: el de una propuesta tiene que ser mayor que cero." },
    AlreadyVoted: { code: "CONTRACT_ERROR", message: "Esta dirección ya votó esa propuesta." },
    ProposalClosed: { code: "CONTRACT_ERROR", message: "La votación de la propuesta ya cerró." },
    ProposalNotActive: {
      code: "CONTRACT_ERROR",
      message: "La propuesta no está en el estado que pide la operación: para votar tiene que estar activa, y para ejecutarla, aprobada.",
    },
    InvalidOperator: { code: "CONTRACT_ERROR", message: "El operador de Governance no puede ser su admin." },
    NotAContract: { code: "CONTRACT_ERROR", message: "El Treasury de Governance tiene que ser una dirección de contrato." },
  },
  treasury: {
    ProposalNotPassed: { code: "CONTRACT_ERROR", message: "La propuesta no se aprobó: el Treasury no la ejecuta." },
    NotAContract: { code: "CONTRACT_ERROR", message: "El Pool y Governance del Treasury tienen que ser direcciones de contrato." },
  },
  rewards: {
    Unauthorized: { code: "CONTRACT_ERROR", message: "Rewards rechazó la llamada: solo el artesano del premio puede entregar su canje." },
    RewardNotFound: { code: "CONTRACT_ERROR", message: "El premio no existe." },
    InsufficientPoints: { code: "CONTRACT_ERROR", message: "No hay puntos suficientes para ese premio." },
    OutOfStock: { code: "CONTRACT_ERROR", message: "El premio está agotado." },
    RedemptionNotFound: { code: "CONTRACT_ERROR", message: "El canje del premio no existe." },
    AlreadyClaimed: { code: "CONTRACT_ERROR", message: "Ese canje del premio ya se entregó." },
    InvalidParams: { code: "CONTRACT_ERROR", message: "Premio inválido: su costo en puntos y su stock tienen que ser mayores que cero." },
    InvalidOperator: { code: "CONTRACT_ERROR", message: "El operador de Rewards no puede ser su admin." },
    NotAContract: { code: "CONTRACT_ERROR", message: "El Pool de Rewards tiene que ser una dirección de contrato." },
  },
  yield_adapter: {
    InvalidAmount: { code: "CONTRACT_ERROR", message: "Monto inválido para el yield_adapter: tiene que ser mayor que cero (¿muy pocas shares?)." },
    InsufficientShares: { code: "CONTRACT_ERROR", message: "El territorio no tiene suficientes shares en el yield_adapter." },
    NotAContract: { code: "CONTRACT_ERROR", message: "El Pool, el pool de Blend y el activo del yield_adapter tienen que ser direcciones de contrato." },
  },
};

/** El nombre de un error de v2 y lo que el relayer responde por él. */
function v2Spec(contract: V2Contract, code: number): ContractErrorSpec | undefined {
  const name = errorVectors().nameOf(contract, code);
  if (name === undefined) return undefined;
  const spec = V2_CONTRACT_ERRORS[contract][name];
  // Un nombre del archivo sin entrada en la tabla no llega a una versión publicada
  // (test/errorsV2.test.ts falla): si llegara, sale con su nombre y CONTRACT_ERROR.
  return spec === undefined
    ? { name, code: "CONTRACT_ERROR", message: `El contrato ${contract} devolvió el error ${name} (#${code}).` }
    : { name, ...spec };
}

// ─────────────────────────────────────────────────────────────────────────────
// Lo que la traducción necesita saber de la configuración
// ─────────────────────────────────────────────────────────────────────────────

/** El esquema del despliegue, el código del activo del faucet y, si no es el faucet, quién recibe el activo. */
export interface ErrorContext {
  schema: 1 | 2;
  assetCode: string;
  payee?: "merchant";
}

export function errorContext(config: { deploymentsSchema: 1 | 2; asset: { code: string } }): ErrorContext {
  return { schema: config.deploymentsSchema, assetCode: config.asset.code };
}

/** El del cobro de un sobre: el activo lo recibe un comercio. */
export function redeemErrorContext(config: Parameters<typeof errorContext>[0]): ErrorContext {
  return { ...errorContext(config), payee: "merchant" };
}

/** De dónde sale cada error de contrato o de pago: con eso se vuelve a traducir. */
type ErrorOrigin =
  | { kind: "contract"; contract: ContractRole | "unknown"; code: number; contractId: string | undefined }
  | { kind: "payment"; name: string; raw: string | undefined };

const ORIGINS = new WeakMap<RelayerError, ErrorOrigin>();

/**
 * Convierte `(contrato, #N)` en un RelayerError con mensaje en español.
 *
 * `context` dice el esquema del despliegue y el activo. Sin él (así lo llama
 * src/stellar/submit.ts) se traduce como con el esquema 1 y los textos del
 * activo no lo nombran; `withErrorContext` lo corrige después.
 */
export function mapContractError(
  contract: ContractRole | "unknown",
  code: number,
  contractId?: string,
  context?: ErrorContext,
): RelayerError {
  let spec: ContractErrorSpec | undefined;
  if (contract === "usdc_sac") spec = sacSpec(code, context);
  else if (contract === "unknown") spec = undefined;
  else if (context?.schema === 2 && isV2Contract(contract)) spec = v2Spec(contract, code);
  else spec = TABLES[contract]?.[code];
  const details: ErrorDetails = {
    contract,
    contractCode: code,
    ...(contractId ? { contractId } : {}),
    ...(spec ? { name: spec.name } : {}),
  };
  const error = spec
    ? new RelayerError(spec.code, spec.message, details)
    : new RelayerError("CONTRACT_ERROR", `El contrato ${contract} devolvió el error #${code}.`, details);
  ORIGINS.set(error, { kind: "contract", contract, code, contractId });
  return error;
}

/**
 * El mismo error, traducido con el esquema y el activo de la configuración.
 * Solo cambia un error de contrato o de pago (los que salen de
 * `mapContractError` y `mapPaymentOpResult`); cualquier otro sale tal cual.
 */
export function withErrorContext(e: RelayerError, context: ErrorContext): RelayerError;
export function withErrorContext(e: unknown, context: ErrorContext): unknown;
export function withErrorContext(e: unknown, context: ErrorContext): unknown {
  if (!(e instanceof RelayerError)) return e;
  const origin = ORIGINS.get(e);
  if (origin === undefined) return e;
  return origin.kind === "contract"
    ? mapContractError(origin.contract, origin.code, origin.contractId, context)
    : mapPaymentOpResult(origin.name, origin.raw, context);
}

// ─────────────────────────────────────────────────────────────────────────────
// Parser de errores de simulación
// ─────────────────────────────────────────────────────────────────────────────

const CONTRACT_ERROR_RE = /Error\(Contract, #(\d+)\)/;
/**
 * Línea del log de simulación que es un evento `error` con contractId
 * (`contract:C…, topics:[error, …]`). Las líneas fn_call/fn_return también
 * llevan `contract:C…` pero son frames del caller: no atribuyen el error.
 */
const ERROR_LINE_IN_LOG_RE = /contract:\s*(C[A-Z2-7]{55}).*topics:\s*\[\s*error/;

export interface SimulationErrorLike {
  error: string;
  events?: xdr.DiagnosticEvent[] | undefined;
}

/**
 * Extrae `#N` y el contractId del frame que falló.
 *
 * Atribución (en orden de preferencia):
 *  1. Eventos de diagnóstico XDR: el PRIMER evento con topic[0] == "error"
 *     que lleve contractId y cuyo topic[1] sea `Error(Contract, #N)` con el
 *     mismo N. Los eventos van en orden de emisión, así que el primero es el
 *     frame más interno (donde nació el error). Si ninguno trae el código,
 *     el primer evento "error" con contractId.
 *  2. Texto del log de la simulación (`Event log (newest first)`): de las
 *     líneas que son eventos `error` con `contract:C…`, la ÚLTIMA es la más
 *     antigua = frame más interno. Las líneas fn_call/fn_return se ignoran:
 *     en llamadas anidadas (Pool → adapter → SAC) el último `contract:C…` a
 *     secas puede ser un fn_call del caller.
 *  3. El contrato invocado (targetContractId).
 */
export function parseContractError(
  sim: SimulationErrorLike,
  targetContractId: string,
): { code: number; contractId: string } | undefined {
  const m = CONTRACT_ERROR_RE.exec(sim.error);
  if (!m?.[1]) return undefined;
  const code = Number.parseInt(m[1], 10);

  const fromEvents = contractFromEvents(sim.events, code);
  if (fromEvents) return { code, contractId: fromEvents };

  const fromLog = contractFromLogText(sim.error);
  if (fromLog) return { code, contractId: fromLog };

  return { code, contractId: targetContractId };
}

function contractFromEvents(events: xdr.DiagnosticEvent[] | undefined, code: number): string | undefined {
  if (!events?.length) return undefined;
  let firstErrorWithContract: string | undefined;
  for (const ev of events) {
    let contractId: string | undefined;
    let isError = false;
    let matchesCode = false;
    try {
      const event = ev.event;
      if (event.contractId != null) {
        contractId = StrKey.encodeContract(event.contractId.toBytes());
      }
      if (event.body.type !== "v0") continue;
      const topics = event.body.v0.topics;
      const t0 = topics[0];
      if (t0?.type === "scvSymbol" && t0.sym.toString() === "error") {
        isError = true;
        const t1 = topics[1];
        if (t1?.type === "scvError" && t1.error.type === "sceContract") {
          matchesCode = t1.error.contractCode === code;
        }
      }
    } catch {
      continue;
    }
    if (isError && contractId) {
      if (matchesCode) return contractId;
      firstErrorWithContract ??= contractId;
    }
  }
  return firstErrorWithContract;
}

function contractFromLogText(text: string): string | undefined {
  let last: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const m = ERROR_LINE_IN_LOG_RE.exec(line);
    if (m?.[1]) last = m[1];
  }
  return last;
}

// ─────────────────────────────────────────────────────────────────────────────
// Resultados de transacción (clásica y Soroban)
// ─────────────────────────────────────────────────────────────────────────────

/** Nombre del código de resultado de la tx (`txSuccess`, `txBadSeq`, …). */
export function txResultCodeName(result: xdr.TransactionResult): string {
  try {
    return result.result.type;
  } catch {
    return "unknown";
  }
}

/**
 * Códigos de tx que se resuelven reconstruyendo la transacción (1 intento). En
 * la respuesta a un envío no prueban que el sobre no entrara (ver la cabecera
 * de stellar/submit.ts): solo se reconstruye cuando ya no puede aplicarse.
 */
export const REBUILDABLE_TX_CODES: ReadonlySet<string> = new Set(["txBadSeq", "txTooLate", "txInsufficientFee"]);

/**
 * Para una tx clásica de 1 operación `payment` que falló con `txFailed`,
 * devuelve el nombre del resultado de la operación (`paymentNoTrust`, …), o
 * el del resultado de la operación si no llegó a ejecutarse (`opNoAccount`…).
 */
export function paymentOpResultName(result: xdr.TransactionResult): string | undefined {
  try {
    const r = result.result;
    if (r.type !== "txFailed" && r.type !== "txSuccess") return undefined;
    const op = r.results[0];
    if (!op) return undefined;
    if (op.type !== "opInner") return op.type;
    const tr = op.tr;
    if (tr.type !== "payment") return undefined;
    return tr.paymentResult.type;
  } catch {
    return undefined;
  }
}

/**
 * Mapea el resultado de una operación `payment` a RelayerError. Con `context`
 * los textos nombran el activo; sin él, "el activo del faucet" (ver
 * `assetMessages` y `withErrorContext`).
 */
export function mapPaymentOpResult(name: string, raw?: string, context?: ErrorContext): RelayerError {
  const error = paymentError(name, raw, assetMessages(context?.assetCode));
  ORIGINS.set(error, { kind: "payment", name, raw });
  return error;
}

function paymentError(name: string, raw: string | undefined, asset: AssetMessages): RelayerError {
  const details: ErrorDetails = { opResult: name, ...(raw ? { txResult: raw } : {}) };
  switch (name) {
    case "paymentNoTrust":
      return new RelayerError("NO_TRUSTLINE", asset.noTrustline, details);
    case "paymentUnderfunded":
      return new RelayerError("FAUCET_EMPTY", asset.faucetEmpty, details);
    case "paymentNoDestination":
      return new RelayerError("ACCOUNT_NOT_FOUND", "La cuenta destino no existe en la red (fondéala primero con friendbot).", details);
    case "opNoAccount":
      // opNoAccount = falta la cuenta ORIGEN de la operación (la cuenta firmante
      // del relayer), no el destino: es un fallo de despliegue, no del cliente.
      return new RelayerError(
        "INTERNAL",
        "La cuenta firmante del relayer (el admin en v1, el operador en v2) no existe en la red (relayer mal configurado).",
        details,
      );
    case "paymentNotAuthorized":
      return new RelayerError("TRUSTLINE_DEAUTHORIZED", asset.deauthorized, details);
    default:
      return new RelayerError("TX_FAILED", `La transacción falló on-chain (${name}).`, details);
  }
}

/**
 * ¿La red rechazó la FIRMA del sobre? Tiene dos formas de decirlo:
 *  - `txBadAuth`: no hay firma válida para la cuenta origen (la clave del
 *    relayer no es firmante de la cuenta firmante —el admin en v1, el operador
 *    en v2—, tiene peso 0 o no llega al umbral bajo).
 *  - `txFailed` con `opBadAuth`: la clave es firmante, pero su peso no alcanza
 *    el umbral de la operación (medio para `payment` e `invoke_host_function`).
 * En los dos casos el fallo es del despliegue (clave rotada o mal configurada),
 * no del cliente, y reintentar no lo arregla: UNAUTHORIZED_ADMIN (502, no
 * reintentable), el mismo código que "el relayer no es admin". Devuelve
 * undefined si el resultado es otro.
 */
export function mapBadAuthResult(result: xdr.TransactionResult, details?: ErrorDetails): RelayerError | undefined {
  let codes: ErrorDetails;
  try {
    const r = result.result;
    if (r.type === "txBadAuth") codes = { txResult: r.type };
    else if (r.type === "txFailed" && r.results.some((op) => op.type === "opBadAuth")) {
      codes = { txResult: r.type, opResult: "opBadAuth" };
    } else return undefined;
  } catch {
    return undefined;
  }
  return new RelayerError(
    "UNAUTHORIZED_ADMIN",
    "La clave del relayer no está autorizada para firmar por la cuenta firmante (el admin en v1, el operador en v2): clave rotada o relayer mal configurado.",
    { ...codes, ...details },
  );
}

/** Decodifica un ScVal devuelto por simulación a nativo, o undefined si no se puede. */
export function safeScValToNative<T = unknown>(v: xdr.ScVal | undefined | null): T | undefined {
  if (v == null) return undefined;
  try {
    return scValToNative(v) as T;
  } catch {
    return undefined;
  }
}
