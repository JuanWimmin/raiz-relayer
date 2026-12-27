/**
 * Tipos compartidos entre la capa HTTP (routes) y la capa Stellar (service).
 * La capa HTTP SOLO conoce `StellarService`; los tests de rutas inyectan un
 * servicio falso que implementa esta interfaz.
 */
import type { SignedEnvelope } from "./pockets/envelope.js";
import type { PocketReading } from "./pockets/status.js";

export const MERCHANT_CATEGORIES = [
  "cafe",
  "restaurante",
  "artesania",
  "tienda",
  "cultura",
  "hospedaje",
  "otro",
] as const;
export type MerchantCategory = (typeof MERCHANT_CATEGORIES)[number];

export interface SubmitResult {
  /** Hash hex (64) de la transacción aplicada. */
  txHash: string;
  /** Ledger en el que se aplicó. */
  ledger: number;
}

export interface RegisterMerchantInput {
  /** G… o C… */
  address: string;
  /** 2..40 chars, sin caracteres de control. */
  name: string;
  /** hex de 64 chars (BytesN<32>). */
  barrioId: string;
  latE6: number;
  lngE6: number;
  category: MerchantCategory;
}

export interface MintResidentInput {
  address: string;
  barrioId: string;
}

/** La emisión de una credencial de residente de v2 (`Governance.issue_credential`). */
export interface IssueCredentialInput {
  /** La dirección que la recibe: cuenta G… o contrato C…. */
  address: string;
  /** hex de 64 chars en minúsculas (BytesN<32>): el territorio de la invitación. */
  territoryId: string;
}

/** Una credencial de residente de v2, como la guarda Governance (`Credential`). */
export interface ResidentCredential {
  /** Cuenta G… o contrato C…. */
  resident: string;
  /** hex de 64 chars en minúsculas (BytesN<32>). */
  territoryId: string;
  /** Cuándo se emitió: segundos Unix, la hora del ledger que la emitió. */
  issuedAt: number;
}

/** El alta de un territorio en el Pool de v2 (`register_territory`). */
export interface RegisterTerritoryInput {
  /** hex de 64 chars en minúsculas (BytesN<32>): `SHA-256("raiz/territory/<slug>")`. */
  territoryId: string;
  /** De 2 a 40 caracteres (puntos de código), como lo pide el Pool. */
  name: string;
}

/** El registro de un comercio en el Pool de v2 (`register_merchant`, R3). */
export interface RegisterMerchantV2Input {
  /** G… o C…: la dirección del comercio. */
  address: string;
  /** hex de 64 chars en minúsculas (BytesN<32>). */
  territoryId: string;
  /** Vacío, o de 2 a 40 caracteres (puntos de código). Sin nombre, va vacío. */
  name: string;
  /** Un `Symbol` de Soroban. */
  category: string;
  /** Milésimas de grado, en [−90 000, 90 000]. */
  latE3: number;
  /** Milésimas de grado, en [−180 000, 180 000]. */
  lngE3: number;
  /** hex de 64 chars en minúsculas: el SHA-256 del manifiesto de consentimiento. */
  consent: string;
}

/** La baja de un comercio del Pool de v2 que pide el operador (`deregister_merchant`, R3). */
export interface DeregisterMerchantInput {
  /** G… o C…: la dirección del comercio. */
  merchant: string;
}

export interface FaucetInput {
  address: string;
}

export interface FaucetResult extends SubmitResult {
  amountStroops: string;
  /** "USDC:G…" (code:issuer). */
  asset: string;
  /** `payment` (G…, op clásica) o `sac_transfer` (C…, SAC transfer). */
  method: "payment" | "sac_transfer";
}

export interface VaultDepositInput {
  barrioId: string;
  amountStroops: bigint;
}

export interface VaultRedeemInput {
  barrioId: string;
  shares: bigint;
}

/** El cobro de un sobre del pago diferido (`redeem` de `pocket`). */
export interface RedeemEnvelopeInput extends SignedEnvelope {
  /** hex de 64 chars (BytesN<32>). */
  pocketId: string;
}

export interface HealthSnapshot {
  protocolVersion: number;
  latestLedger: number;
  /** Saldo (stroops) del activo del faucet en la cuenta firmante, como string decimal. */
  signerAssetStroops: string;
  /**
   * ¿La clave con la que firma el relayer puede firmar por la cuenta firmante
   * (firmante de la cuenta con peso suficiente)? `null` = no se pudo verificar.
   */
  signerAuthorized: boolean | null;
}

/**
 * Diario de los intentos de UNA tarea (lo implementa src/journal/store.ts).
 *
 * Un intento es un sobre firmado. `submit.ts` avisa de dos momentos y no sabe
 * qué hay detrás:
 *  - `signed`: escritura anticipada. Se llama después de firmar y ANTES del
 *    primer envío. Si lanza, el sobre no sale a la red.
 *  - `settled`: resultado DEFINITIVO de ese intento. Solo se llama con prueba:
 *    la red lo aplicó (`success`, `failed`), lo rechazó en el primer envío
 *    (`rejected`) o ya no puede aplicarse (`expired`).
 * Un intento del que no se avisa `settled` sigue pendiente: puede aplicarse
 * todavía, y mientras tanto no se firma ningún otro sobre.
 */
export interface AttemptJournal {
  signed(a: { hash: string; envelopeXdr: string; sequence: string; maxTime: number }): void;
  settled(
    hash: string,
    o: { state: "success" | "failed" | "expired" | "rejected"; ledger?: number; txResult?: string },
  ): void;
}

/** Lo que el servicio ya sabe de la tarea cuando llama a `afterPreflight`. */
export interface TaskDetails {
  /**
   * Campos que la respuesta añade a `txHash` y `ledger` (en el faucet: monto,
   * activo y método). Se conocen antes de firmar y se guardan con la tarea: si
   * el relayer cae y es la recuperación la que confirma la transacción, la
   * respuesta sale igual de completa.
   */
  resultExtras?: Record<string, string>;
}

/**
 * Hooks que la capa HTTP pasa al servicio.
 *
 * `afterPreflight` se invoca cuando las validaciones y lecturas previas han
 * pasado y JUSTO ANTES de encolar el submit. Ahí la ruta, en una sola unidad,
 * consume los cupos y registra la tarea en el diario: un 400/404/422 de
 * preflight no quema cupo ni deja tarea, pero un TX_TIMEOUT que luego se aplica
 * sí consumió. Si el hook lanza (p. ej. RATE_LIMITED), el servicio aborta sin
 * enviar nada. Lo que devuelve es el diario de intentos de esa tarea.
 */
export interface ServiceHooks {
  afterPreflight?: (task?: TaskDetails) => AttemptJournal | void;
}

export interface StellarService {
  registerMerchant(input: RegisterMerchantInput, hooks?: ServiceHooks): Promise<SubmitResult>;
  /**
   * Solo con el esquema 2: `register_merchant` del Pool de v2. Antes lee que el
   * territorio exista (si no, TERRITORY_NOT_FOUND) y que el comercio no
   * (si no, MERCHANT_EXISTS). Lo firma la cuenta del operador.
   */
  registerMerchantV2(input: RegisterMerchantV2Input, hooks?: ServiceHooks): Promise<SubmitResult>;
  /**
   * Solo con el esquema 2: `deregister_merchant(cuenta firmante, comercio)` del
   * Pool de v2. Antes lee que el comercio exista (si no, MERCHANT_NOT_FOUND).
   */
  deregisterMerchant(input: DeregisterMerchantInput, hooks?: ServiceHooks): Promise<SubmitResult>;
  /** Solo con el esquema 2: el Pool de v1 no tiene territorios. Lo firma la cuenta del operador. */
  registerTerritory(input: RegisterTerritoryInput, hooks?: ServiceHooks): Promise<SubmitResult>;
  mintResident(input: MintResidentInput, hooks?: ServiceHooks): Promise<SubmitResult>;
  /**
   * Solo con el esquema 2: emite la credencial con `Governance.issue_credential`,
   * firmada por la cuenta del operador. Lecturas previas: el territorio en el
   * Pool (TERRITORY_NOT_FOUND), la autoridad del territorio
   * (NOT_ISSUING_AUTHORITY) y que la dirección no la tenga ya (ALREADY_RESIDENT).
   */
  issueCredential(input: IssueCredentialInput, hooks?: ServiceHooks): Promise<SubmitResult>;
  /** Solo con el esquema 2: la credencial de esa dirección en Governance, o `undefined` si no tiene. No firma nada. */
  credentialOf(resident: string): Promise<ResidentCredential | undefined>;
  /**
   * Solo con el esquema 2: revoca esa credencial con `Governance.revoke_credential`,
   * firmada por la cuenta del operador. Lectura previa: la misma llamada, que
   * dice si la dirección la sigue teniendo (NOT_A_RESIDENT) y si el relayer es
   * la autoridad de su territorio (NOT_ISSUING_AUTHORITY).
   */
  revokeCredential(credential: ResidentCredential, hooks?: ServiceHooks): Promise<SubmitResult>;
  faucet(input: FaucetInput, hooks?: ServiceHooks): Promise<FaucetResult>;
  vaultDeposit(input: VaultDepositInput, hooks?: ServiceHooks): Promise<SubmitResult>;
  vaultRedeem(input: VaultRedeemInput, hooks?: ServiceHooks): Promise<SubmitResult>;
  /** Solo con un `pocket` configurado: un bolsillo como está en la cadena. POCKET_NOT_FOUND si no existe. No firma nada. */
  pocketStatus(pocketId: string): Promise<PocketReading>;
  /**
   * Solo con un `pocket` configurado: cobra el sobre con `redeem`, y la cuenta
   * firmante paga la comisión. Lectura previa: la misma llamada, que dice si el
   * contrato lo paga (el comercio puede no estar registrado, o no tener
   * trustline). La firma del sobre la comprueba antes quien llama.
   */
  redeemEnvelope(input: RedeemEnvelopeInput, hooks?: ServiceHooks): Promise<SubmitResult>;
  /** Lanza RelayerError(RPC_UNREACHABLE) si el RPC/Horizon no responden. */
  health(): Promise<HealthSnapshot>;
  /** Jobs esperando o en curso en la cola serializada. */
  queuePending(): number;
  /**
   * Si quedó un sobre firmado sin resultado (el relayer cayó, o se agotó el
   * tiempo con la transacción en vuelo), le pregunta a la red qué pasó y lo
   * asienta en el diario. `pending: true` si todavía no se puede saber.
   * Opcional: un servicio sin diario no tiene nada que resolver.
   */
  settlePending?(): Promise<{ pending: boolean }>;
}
