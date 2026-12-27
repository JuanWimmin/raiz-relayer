/**
 * Configuración del relayer: variables de entorno + el archivo de despliegue
 * (`DEPLOYMENTS_FILE`).
 *
 * Reglas duras (el proceso NO arranca si fallan):
 *  - La clave con la que firma: RELAYER_SIGNER_SECRET, una seed S… válida.
 *    RELAYER_ADMIN_SECRET, su nombre en la 0.4.0, vale como alias: si solo
 *    está el alias se usa y `loadConfig()` devuelve un aviso; si están las dos
 *    con valores distintos, no arranca.
 *  - NETWORK === "testnet". Este servicio no está pensado para mainnet.
 *  - El archivo de despliegue es de uno de los dos esquemas que se conocen
 *    (ver `loadDeployments`) y, con el esquema 2, la clave no es la del admin.
 *  - Con el esquema 2, la tabla de errores de los contratos de v2
 *    (config/vectors/errors.json, src/errorVectors.ts) está y es la esperada.
 *
 * No hay API key de aplicación: se eliminó en la 0.3.0 (viajaba en el APK y
 * era extraíble; el relayer es un servicio público acotado por cupos). Si
 * RELAYER_APP_KEY sigue definida en el entorno se IGNORA —ni se valida ni se
 * guarda su valor— y `loadConfig()` devuelve un aviso para el arranque.
 *
 * Cuenta firmante ≠ clave que firma (D-19). Son dos claves públicas con dos papeles:
 *  - `signerAccount` = la CUENTA por la que firma el relayer: `admin` con el
 *    esquema 1 (v1) y `operator` con el 2 (v2). Es el origen de las
 *    transacciones y lo que se consulta en Horizon/RPC. No cambia aunque se
 *    rote la clave.
 *  - `signerPublicKey` = la que deriva del secreto: QUIÉN firma. Puede ser la
 *    maestra de la cuenta firmante o un firmante autorizado de ella (tras una
 *    rotación la maestra queda con peso 0 y firma un firmante).
 * Por eso aquí no se exige que el secreto derive a la cuenta firmante. Que la
 * clave PUEDE firmar por ella no se deduce del secreto: está en el ledger, y se
 * comprueba al arrancar (src/stellar/signer.ts, desde index.ts). Lo único que
 * se mira aquí es lo que se sabe sin red: con el esquema 2 la clave no puede
 * derivar a la cuenta admin, porque la clave del admin vive en frío y nunca en
 * el relayer (4.1 del plan del SOW 2). Un firmante de la cuenta admin que no
 * sea su maestra no se detecta: los firmantes de esa cuenta no se leen.
 *
 * El secreto nunca sale de este módulo como string: `loadConfig()` devuelve el
 * Keypair aparte del objeto `Config` (que sí puede loguearse). Lo mismo con
 * RECEIPT_SIGNING_SECRET, la clave que firma los recibos del pago diferido y
 * nada más: si es otra de las que conoce el relayer, no arranca.
 *
 * `OPERATOR_KEYS` trae solo claves PÚBLICAS: las de la llave emisora del
 * operador, con la que una persona firma las peticiones de invitaciones
 * (src/operator/keys.ts). No es la cuenta del operador de v2: son dos claves
 * distintas, con custodias distintas. Su secreto no entra nunca en el relayer.
 * Sin llaves, las invitaciones quedan apagadas; no hay ninguna variable que
 * vuelva a abrir la emisión anónima de credenciales.
 */
import { readFileSync } from "node:fs";
import { Asset, Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { type AppIdentity, RAIZ_APP, parseApp } from "./attest/policy.js";
import { type ClientIpConfig, parseClientIpConfig } from "./clientIp.js";
import { resolveDatabasePath } from "./db/path.js";
import { ErrorVectorsError, errorVectors } from "./errorVectors.js";
import type { ContractRole } from "./errors.js";
import { type OperatorKeyConfig, OperatorKeysError, parseOperatorKeys } from "./operator/keys.js";
import { readPocketContract } from "./pockets/deployment.js";
import { VERSION } from "./version.js";

const NETWORK_PASSPHRASES = {
  testnet: Networks.TESTNET,
} as const;

/** Margen entre el peor caso del submit (deadline + una llamada RPC colgada) y el timeout duro de la cola. */
const JOB_TIMEOUT_MARGIN_MS = 5_000;
/** El número de ledger más alto que cabe en un cursor del RPC (31 bits). */
export const MAX_LEDGER = 2_147_483_647;
/** El archivo de despliegue cuando `DEPLOYMENTS_FILE` no dice otro. Lo lee también `audit reconcile`. */
export const DEFAULT_DEPLOYMENTS_FILE = "config/deployments.testnet.json";

/** Aviso de arranque cuando RELAYER_APP_KEY sigue en el entorno (la variable se ignora; texto fijo, nunca su valor). */
export const APP_KEY_UNUSED_WARNING =
  "RELAYER_APP_KEY ya no se usa: el relayer es público con cupos; puedes borrar el secret";

/** Aviso de arranque cuando MINT_PER_IP_DAILY sigue en el entorno: desde la 0.4.0 no acota nada. */
export const MINT_PER_IP_UNUSED_WARNING =
  "MINT_PER_IP_DAILY ya no se usa: una credencial de residente solo se emite al canjear un código de invitación. Lo que acota el canje es RATE_MINT_DAILY (global) y REDEEM_FAILURES_PER_IP_PER_HOUR (fallos por IP); puedes borrar la variable";

/** Aviso de arranque cuando la clave llega solo por su nombre de la 0.4.0 (texto fijo, nunca su valor). */
export const SIGNER_SECRET_ALIAS_WARNING =
  "RELAYER_ADMIN_SECRET es el nombre que tenía la clave hasta la 0.4.0: se usa como RELAYER_SIGNER_SECRET. Renombra la variable; si están las dos con valores distintos, el relayer no arranca";

/**
 * Mínimo de TX_TIMEOUT_SECONDS. stellar-core no admite en su cola un sobre
 * cuyo `maxTime` quede antes de la hora del último cierre más un margen de
 * unos dos ledgers (`getUpperBoundCloseTimeOffset`: el tiempo de cierre
 * esperado por `EXPECTED_CLOSE_TIME_MULT` = 2, más lo que pasó desde el último
 * cierre): lo rechaza con txTooLate. Con ledgers de 5 s son 10 s.
 *
 * El `maxTime` se fija al construir el sobre (el `setTimeout` de su `build`),
 * que es antes de simularlo y de firmarlo (src/stellar/submit.ts). Así que el
 * margen corre desde que se construye el sobre hasta que llega al nodo, y en él
 * caben la simulación, la firma, el envío y el desfase de los relojes. Con 10 s
 * de timeout el sobre llega caducado en cuanto pasa un segundo entre
 * construirlo y que llegue al nodo, aunque los relojes estén en hora; con 20 s
 * quedan unos 10 s. Con el mínimo, una simulación lenta basta para un
 * txTooLate: una sola que agote RPC_REQUEST_TIMEOUT_MS (15 s por defecto) se
 * come esos 10 s. Es seguro por TM-DUR-05 (un txTooLate no se toma por rechazo
 * y no sale otro sobre mientras el primero pueda aplicarse), pero la petición
 * espera a que su sobre caduque y acaba sin aplicarse.
 */
export const TX_TIMEOUT_MIN_SECONDS = 20;

/** El valor de `schema` del archivo de despliegue de v2 (4.5 del plan del SOW 2). */
export const DEPLOYMENTS_SCHEMA_2 = "raiz-deployments/2";

const boolFromEnv = z
  .string()
  .optional()
  .transform((v) => (v === undefined ? undefined : /^(1|true|yes|on)$/i.test(v)));

/** El SDK de Stellar no admite http. */
const httpsUrl = z.url({ protocol: /^https$/, error: "debe ser una dirección https" });

const intFromEnv = (def: number, min = 0) =>
  z.coerce.number().int().min(min).default(def);

/** Una variable con una clave: si está, tiene que ser una seed válida (el mensaje no repite el valor). */
const secretFromEnv = (name: "RELAYER_SIGNER_SECRET" | "RELAYER_ADMIN_SECRET" | "RECEIPT_SIGNING_SECRET") =>
  z
    .string()
    .refine((s) => StrKey.isValidEd25519SecretSeed(s), {
      message: `${name} no es una seed ed25519 válida (S…).`,
    })
    .optional();

const envSchema = z.object({
  NETWORK: z.literal("testnet", {
    error: "NETWORK debe ser exactamente 'testnet' (este relayer no soporta mainnet).",
  }),
  // La clave con la que firma el relayer, y su nombre de la 0.4.0. Que esté al
  // menos una, y que no se contradigan, lo comprueba `signerSecretProblem`.
  RELAYER_SIGNER_SECRET: secretFromEnv("RELAYER_SIGNER_SECRET"),
  RELAYER_ADMIN_SECRET: secretFromEnv("RELAYER_ADMIN_SECRET"),
  RPC_URL: httpsUrl.default("https://soroban-testnet.stellar.org"),
  HORIZON_URL: httpsUrl.default("https://horizon-testnet.stellar.org"),
  PORT: intFromEnv(8080, 1),
  HOST: z.string().default("0.0.0.0"),
  FAUCET_AMOUNT_STROOPS: z
    .string()
    .regex(/^\d+$/, "FAUCET_AMOUNT_STROOPS debe ser un entero decimal en stroops.")
    .default("200000000"),
  RATE_FAUCET_PER_ADDRESS_MINUTES: intFromEnv(10, 1),
  RATE_FAUCET_DAILY: intFromEnv(50, 1),
  RATE_REGISTER_DAILY: intFromEnv(20, 1),
  RATE_MINT_DAILY: intFromEnv(20, 1),
  RATE_VAULT_DAILY: intFromEnv(20, 1),
  RATE_PER_IP_PER_MINUTE: intFromEnv(60, 1),
  // Cupos diarios POR IP de los endpoints de escritura (misma clave de IP que el limitador por minuto).
  FAUCET_PER_IP_DAILY: intFromEnv(10, 1),
  REGISTER_PER_IP_DAILY: intFromEnv(10, 1),
  VAULT_PER_IP_DAILY: intFromEnv(20, 1),
  // Canjes de invitación RECHAZADOS por IP y hora. Los que salen bien no cuentan.
  REDEEM_FAILURES_PER_IP_PER_HOUR: intFromEnv(10, 1),
  // Arreglo JSON de { id, publicKey, purpose, status }. Solo claves públicas.
  OPERATOR_KEYS: z.string().optional(),
  VAULT_ENDPOINTS_ENABLED: boolFromEnv,
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  DEPLOYMENTS_FILE: z.string().default(DEFAULT_DEPLOYMENTS_FILE),
  QUEUE_CAP: intFromEnv(20, 1),
  JOB_DEADLINE_MS: intFromEnv(70_000, 5_000),
  JOB_TIMEOUT_MS: intFromEnv(90_000, 5_000),
  RPC_REQUEST_TIMEOUT_MS: intFromEnv(15_000, 1_000),
  SUBMIT_ATTEMPTS: intFromEnv(5, 1),
  SUBMIT_BACKOFF_MS: intFromEnv(3_000, 0),
  TX_TIMEOUT_SECONDS: z.coerce
    .number()
    .int()
    .min(TX_TIMEOUT_MIN_SECONDS, {
      error:
        `TX_TIMEOUT_SECONDS debe ser >= ${TX_TIMEOUT_MIN_SECONDS}: stellar-core rechaza (txTooLate) un sobre cuyo maxTime ` +
        "quede a menos de unos dos ledgers (unos 10 s) de su hora, y con menos de 20 s apenas queda tiempo entre construir el sobre " +
        "(antes de simularlo) y que llegue al nodo.",
    })
    .default(30),
  // 24 horas. Con la llave en disco, el plazo tiene que ser más largo que
  // cualquier caída razonable: si no, un reintento tras media hora sin servicio
  // ejecutaría la operación dos veces.
  IDEMPOTENCY_TTL_MS: intFromEnv(86_400_000, 1_000),
  HEALTH_CACHE_MS: intFromEnv(10_000, 0),
  // Sin valor, o vacío, vale ./data/relayer.db (ver src/db/path.ts).
  DATABASE_PATH: z.string().optional().transform(resolveDatabasePath),
  MIGRATE_ON_START: boolFromEnv,
  // De dónde sale la IP del cliente (ver src/clientIp.ts). Por defecto, de la conexión.
  CLIENT_IP_SOURCE: z
    .enum(["socket", "header"], { error: "CLIENT_IP_SOURCE debe ser 'socket' o 'header'." })
    .default("socket"),
  CLIENT_IP_HEADER: z.string().optional(),
  TRUSTED_PROXY_CIDRS: z.string().optional(),
  // Índice de eventos (src/events): lee `getEvents` del RPC cada EVENT_INDEX_POLL_MS.
  // Encendido por defecto, así que vacío es "sin definir", no "apagado".
  EVENT_INDEX_ENABLED: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? undefined : /^(1|true|yes|on)$/i.test(v))),
  EVENT_INDEX_POLL_MS: intFromEnv(10_000, 1_000),
  // Ledger desde el que el índice dice estar completo. Vacío: lo más antiguo que conserve el RPC.
  // Solo dígitos: `1e3` o `0x10` también son números para JavaScript, y aquí serían un error de dedo.
  EVENT_INDEX_START_LEDGER: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? undefined : /^[1-9]\d{0,9}$/.test(v) ? Number(v) : Number.NaN))
    .refine((n) => n === undefined || n <= MAX_LEDGER, {
      message: `EVENT_INDEX_START_LEDGER debe ser un número de ledger: un entero entre 1 y ${MAX_LEDGER}.`,
    }),
  // Los consentimientos que acepta el registro de comercios con el esquema 2. Los lee `parseConsentHashes`.
  CONSENT_HASHES: z.string().optional(),
  // Pago diferido, con el esquema 2. Las lee `pocketConfig`.
  POCKET_DEPLOYMENT_FILE: z.string().optional(),
  POCKET_APP: z.string().optional(),
  RECEIPT_SIGNING_SECRET: secretFromEnv("RECEIPT_SIGNING_SECRET"),
});

/** Esquema 1: el archivo de v1, sin `schema`. Se lee exactamente como en la 0.4.0. */
const deploymentsV1Schema = z.object({
  network: z.literal("testnet"),
  admin: z.string().refine(StrKey.isValidEd25519PublicKey, "deployments.admin no es una G… válida"),
  usdc_sac: z.string().refine(StrKey.isValidContract, "deployments.usdc_sac no es un C… válido"),
  usdc_issuer: z.string().refine(StrKey.isValidEd25519PublicKey, "deployments.usdc_issuer no es una G… válida"),
  pool: z.string().refine(StrKey.isValidContract),
  governance: z.string().refine(StrKey.isValidContract),
  treasury: z.string().refine(StrKey.isValidContract),
  rewards: z.string().refine(StrKey.isValidContract),
  yield_adapter: z.string().refine(StrKey.isValidContract),
  blend_pool: z.string().refine(StrKey.isValidContract).optional(),
  deployed_at: z.string().optional(),
});

// ── Esquema 2 (4.5 del plan del SOW 2) ─────────────────────────────────────
// La forma exacta del ejemplo: todos los campos obligatorios y ninguno de más.
// El archivo lo escribe el workflow de despliegue; un campo de más es un error
// suyo, y se para aquí en vez de ignorarlo. Cada mensaje va detrás de la ruta
// del campo (`  - asset.contract: …`).

/** Mensaje de un valor del tipo equivocado, o de un campo que falta. */
const missingOr =
  (what: string) =>
  (issue: { input?: unknown }): string =>
    issue.input === undefined ? "falta: es obligatorio" : `debe ser ${what}`;

const v2Account = () =>
  z
    .string({ error: missingOr("una cuenta G… (un texto)") })
    .refine((s) => StrKey.isValidEd25519PublicKey(s), { error: "no es una cuenta G… válida" });

const v2Contract = () =>
  z
    .string({ error: missingOr("un contrato C… (un texto)") })
    .refine((s) => StrKey.isValidContract(s), { error: "no es un contrato C… válido" });

const v2Object = <T extends z.ZodRawShape>(shape: T) =>
  z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `campos que el esquema 2 no tiene: ${issue.keys.join(", ")}`
        : issue.input === undefined
          ? "falta: es obligatorio"
          : "debe ser un objeto",
  });

/** Hash del Wasm de un contrato: 64 caracteres hexadecimales en minúsculas. */
const WASM_HASH = /^[0-9a-f]{64}$/;
/** El tag del despliegue (D-49): `v` y una versión semver, con o sin prerrelease (`v0.5.0-alpha.1`, `v0.5.0`). */
const RELEASE_TAG = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;
/** Código de un activo de Stellar: de 1 a 12 letras o cifras. */
const ASSET_CODE = /^[A-Za-z0-9]{1,12}$/;

const v2ContractEntry = () =>
  v2Object({
    id: v2Contract(),
    wasmHash: z
      .string({ error: missingOr("un texto") })
      .regex(WASM_HASH, { error: "debe ser el hash del Wasm: 64 caracteres hexadecimales en minúsculas" }),
  });

/** Los campos del esquema 2 que nombran un contrato: los cinco de RAÍZ, el del activo y el pool de Blend. */
const V2_CONTRACT_FIELDS: ReadonlyArray<readonly string[]> = [
  ["contracts", "pool", "id"],
  ["contracts", "governance", "id"],
  ["contracts", "treasury", "id"],
  ["contracts", "rewards", "id"],
  ["contracts", "yield_adapter", "id"],
  ["asset", "contract"],
  ["blendPool"],
];

/** El valor en `path`, sin suponer que los objetos de por medio existen. */
const valueAt = (root: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>((node, key) => (typeof node === "object" && node !== null ? (node as Record<string, unknown>)[key] : undefined), root);

const deploymentsV2Schema = v2Object({
  schema: z.literal(DEPLOYMENTS_SCHEMA_2),
  network: z.literal("testnet", {
    error: (issue) =>
      issue.input === undefined ? "falta: es obligatorio" : 'debe ser exactamente "testnet" (este relayer no soporta otra red)',
  }),
  networkPassphrase: z.literal(NETWORK_PASSPHRASES.testnet, {
    error: (issue) =>
      issue.input === undefined
        ? "falta: es obligatorio"
        : `debe ser la passphrase de testnet, la del relayer ("${NETWORK_PASSPHRASES.testnet}")`,
  }),
  release: z
    .string({ error: missingOr("un texto") })
    .regex(RELEASE_TAG, { error: "debe ser el tag del despliegue: v y una versión semver (por ejemplo, v0.5.0-alpha.1)" }),
  admin: v2Account(),
  operator: v2Account(),
  asset: v2Object({
    contract: v2Contract(),
    code: z
      .string({ error: missingOr("un texto") })
      .regex(ASSET_CODE, { error: "debe ser el código de un activo de Stellar: de 1 a 12 letras o cifras" }),
    issuer: v2Account(),
  }),
  blendPool: v2Contract(),
  contracts: v2Object({
    pool: v2ContractEntry(),
    governance: v2ContractEntry(),
    treasury: v2ContractEntry(),
    rewards: v2ContractEntry(),
    yield_adapter: v2ContractEntry(),
  }),
}).superRefine((d, ctx) => {
  // Zod llega aquí aunque algún campo no haya pasado su formato: cada regla
  // mira antes que sus campos valen, para no añadir un error que no es.
  const account = (s: string): boolean => StrKey.isValidEd25519PublicKey(s);
  if (account(d.admin) && d.admin === d.operator) {
    ctx.addIssue({
      code: "custom",
      path: ["operator"],
      message: "es la misma cuenta que admin: en v2 son dos roles distintos (4.1 del plan del SOW 2)",
    });
  }
  // Cada campo que nombra un contrato nombra uno distinto. El relayer atribuye los errores de
  // contrato por la dirección (`rolesByAddress`): con dos campos en la misma, el error de uno se
  // atribuiría al otro. El mensaje va en el segundo campo y nombra el primero.
  const firstField = new Map<string, string>();
  for (const path of V2_CONTRACT_FIELDS) {
    const id = valueAt(d, path);
    if (typeof id !== "string" || !StrKey.isValidContract(id)) continue;
    const first = firstField.get(id);
    if (first === undefined) {
      firstField.set(id, path.join("."));
      continue;
    }
    ctx.addIssue({
      code: "custom",
      path: [...path],
      message: `es el mismo contrato que ${first}: cada campo del despliegue tiene que nombrar un contrato distinto`,
    });
  }
  // El faucet paga con `code:issuer` a una G… y con el contrato a una C…: tienen que ser el mismo activo.
  const asset: Partial<Record<"contract" | "code" | "issuer", unknown>> = typeof d.asset === "object" && d.asset !== null ? d.asset : {};
  const { contract, code, issuer } = asset;
  if (typeof contract !== "string" || typeof code !== "string" || typeof issuer !== "string") return;
  if (!StrKey.isValidContract(contract) || !ASSET_CODE.test(code) || !account(issuer)) return;
  const sac = new Asset(code, issuer).contractId(NETWORK_PASSPHRASES.testnet);
  if (contract !== sac) {
    ctx.addIssue({
      code: "custom",
      path: ["asset", "contract"],
      message: `no es el contrato del activo ${code}:${issuer} en esta red (ese es ${sac})`,
    });
  }
});

/** Los cinco contratos de RAÍZ, con el nombre que llevan en el archivo de despliegue. */
export const CONTRACT_NAMES = ["pool", "governance", "treasury", "rewards", "yield_adapter"] as const;
export type ContractName = (typeof CONTRACT_NAMES)[number];

/**
 * Contratos que el relayer puede INVOCAR (allowlist explícita; nunca
 * Object.values): los cinco y el del activo, el SAC, que el faucet invoca para
 * pagar a una C…. El rol del activo se sigue llamando `usdc_sac` con los dos
 * esquemas: es el nombre con el que la tabla de errores atribuye sus códigos.
 */
export const INVOKABLE_ROLES = ["pool", "governance", "treasury", "rewards", "yield_adapter", "usdc_sac"] as const;
export type InvokableRole = (typeof INVOKABLE_ROLES)[number];

/** El activo del faucet: su contrato (el SAC), su código y su emisor. */
export interface AssetConfig {
  contract: string;
  code: string;
  issuer: string;
}

interface DeploymentsCommon {
  /** La cuenta admin del despliegue. En v1 es también la cuenta firmante; en v2 solo se informa. */
  admin: string;
  contracts: Record<ContractName, string>;
  asset: AssetConfig;
  /** El pool de Blend al que va el rendimiento. Opcional en el archivo de v1. */
  blendPool: string | undefined;
}

/** Lo que el relayer usa del archivo de despliegue, con la misma forma para los dos esquemas. */
export type Deployments =
  | (DeploymentsCommon & { schema: 1 })
  | (DeploymentsCommon & {
      schema: 2;
      /** Tag del despliegue (`v0.5.0-alpha.1`). */
      release: string;
      /** La cuenta del operador: la cuenta firmante en v2. */
      operator: string;
    });

export interface RateConfig {
  faucetPerAddressWindowMs: number;
  faucetDaily: number;
  registerDaily: number;
  mintDaily: number;
  vaultDaily: number;
  perIpPerMinute: number;
  /** Cupos diarios por IP (día UTC): que una sola IP no agote el cupo global del día. La clave es el seudónimo de la IP. */
  faucetPerIpDaily: number;
  registerPerIpDaily: number;
  /** deposit + redeem juntos. */
  vaultPerIpDaily: number;
  /**
   * Canjes de invitación rechazados por IP y hora. Los canjes que salen bien no
   * lo gastan: ya los acota el número de códigos emitidos, y así una jornada de
   * inscripción detrás de una sola red no se bloquea.
   */
  redeemFailuresPerIpPerHour: number;
}

export interface Config {
  version: string;
  network: "testnet";
  networkPassphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  port: number;
  host: string;
  /** El esquema del archivo de despliegue: 1 (v1, sin `schema`) o 2 (`raiz-deployments/2`). */
  deploymentsSchema: 1 | 2;
  /** Tag del despliegue (`v0.5.0-alpha.1`). Solo con el esquema 2. */
  release: string | undefined;
  /**
   * La CUENTA firmante (D-19): origen de las transacciones y la cuenta por la
   * que firma el relayer. El admin en v1, el operador en v2.
   */
  signerAccount: string;
  /** La cuenta admin del despliegue. En v1 es la cuenta firmante; en v2 solo se informa. */
  adminAccount: string;
  /** La cuenta del operador de v2. Solo con el esquema 2. */
  operatorAccount: string | undefined;
  /** Clave pública que deriva del secreto: la que FIRMA (la maestra de la cuenta firmante o un firmante suyo). */
  signerPublicKey: string;
  faucetAmountStroops: bigint;
  /** El activo del faucet: contrato, código y emisor. En v1, el USDC de `usdc_sac` y `usdc_issuer`. */
  asset: AssetConfig;
  /** El pool de Blend del despliegue, si el archivo lo trae (en v2 siempre). */
  blendPool: string | undefined;
  rates: RateConfig;
  vaultEndpointsEnabled: boolean;
  logLevel: z.infer<typeof envSchema>["LOG_LEVEL"];
  /** address → rol, para atribuir errores de contrato (incluye blend_pool). */
  rolesByAddress: Record<string, ContractRole>;
  /** rol → address, solo los invocables: los cinco contratos, el del activo y, si está configurado, `pocket`. */
  contracts: Record<InvokableRole, string> & { pocket?: string };
  queueCap: number;
  /** Presupuesto de tiempo del pipeline de submit (por job). */
  jobDeadlineMs: number;
  /** Red de seguridad de la cola: debe cubrir deadline + una llamada RPC colgada + margen. */
  jobTimeoutMs: number;
  /** Timeout HTTP de cada petición al RPC y a Horizon. */
  rpcRequestTimeoutMs: number;
  submitAttempts: number;
  submitBackoffMs: number;
  txTimeoutSeconds: number;
  /** Cuánto tiempo responde una tarea terminada por su `idempotency-key`. */
  idempotencyTtlMs: number;
  healthCacheMs: number;
  /** Archivo de la base de datos (SQLite). Debe estar en un sistema de archivos local. */
  databasePath: string;
  /**
   * Si faltan migraciones al arrancar: `true` las aplica; `false` (por defecto)
   * se niega a arrancar y pide correr `raiz-relayer migrate`.
   */
  migrateOnStart: boolean;
  /** De dónde sale la IP del cliente: la conexión, o una cabecera que escribe un proxy de confianza. */
  clientIp: ClientIpConfig;
  /**
   * Llaves del operador tal como están en `OPERATOR_KEYS` (solo las públicas).
   * Al arrancar se reflejan en la base, y lo que vale desde entonces es la base.
   */
  operatorKeys: OperatorKeyConfig[];
  /** Índice de eventos de los contratos (src/events). */
  eventIndex: EventIndexConfig;
  /**
   * Los consentimientos que acepta el registro de comercios con el esquema 2
   * (`CONSENT_HASHES`): el SHA-256 de cada manifiesto de consentimiento que
   * muestra la app, en hex de 64 caracteres en minúsculas, sin repetir. Vacía,
   * esa ruta no registra nada y responde 404 (src/routes/registerMerchant.ts).
   * Con el esquema 1 no se usa.
   */
  consentHashes: readonly string[];
  /** El pago diferido. `undefined` sin `POCKET_DEPLOYMENT_FILE`: está apagado y sus rutas no existen. */
  pocket: PocketConfig | undefined;
}

export interface PocketConfig {
  /** El contrato `pocket` (`C…`). */
  contract: string;
  /** La app que tiene que haber creado las llaves de un bolsillo para que reciba recibos: RAÍZ, salvo que `POCKET_APP` diga otra. */
  app: AppIdentity;
  /** La clave pública con la que se firman los recibos (`G…`). `undefined` sin `RECEIPT_SIGNING_SECRET`: no se firma ninguno. */
  receiptKey: string | undefined;
}

export interface EventIndexConfig {
  /** `false`: no se lee del RPC. `GET /v1/events` sigue respondiendo con lo que ya hubiera. */
  enabled: boolean;
  /** Espera entre una pasada y la siguiente. */
  pollMs: number;
  /**
   * Ledger desde el que el índice dice estar completo, para las fuentes que aún
   * no existen en la base. Sin él, una fuente nueva empieza en lo más antiguo
   * que conserve el RPC.
   */
  startLedger: number | undefined;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function zodLines(err: z.ZodError): string[] {
  return err.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`);
}

function formatZodError(prefix: string, err: z.ZodError): string {
  return `${prefix}\n${zodLines(err).join("\n")}`;
}

/**
 * Qué clase de valor trae el `schema` del archivo, sin repetirlo: si alguien
 * pegó ahí una clave por error, el mensaje acaba en el log de arranque.
 */
function describeSchemaValue(value: unknown): string {
  if (value === null) return "es null";
  if (Array.isArray(value)) return "es un arreglo";
  switch (typeof value) {
    case "string":
      return `es un texto distinto de "${DEPLOYMENTS_SCHEMA_2}"`;
    case "number":
      return "es un número";
    case "boolean":
      return "es un booleano";
    default:
      return "es un objeto";
  }
}

/**
 * Lee el archivo de despliegue. Hay dos esquemas, y lo que sale tiene la misma
 * forma con los dos:
 *  - sin `schema`: el archivo de v1, validado exactamente como en la 0.4.0;
 *  - `"schema": "raiz-deployments/2"`: la forma exacta de 4.5 del plan del SOW 2.
 * Cualquier otro valor de `schema` no se lee: sería adivinar qué significa.
 */
export function loadDeployments(path: string): Deployments {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    throw new ConfigError(`No se pudo leer DEPLOYMENTS_FILE=${path}: ${(e as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new ConfigError(`DEPLOYMENTS_FILE=${path} no es JSON válido: ${(e as Error).message}`);
  }
  const prefix = `deployments inválido (${path}):`;
  if (typeof json === "object" && json !== null && !Array.isArray(json) && "schema" in json) {
    const schema: unknown = json.schema;
    if (schema !== DEPLOYMENTS_SCHEMA_2) {
      throw new ConfigError(
        `${prefix}\n  - schema: no es un esquema que este relayer conozca (${describeSchemaValue(schema)}; el valor no se repite aquí). ` +
          `Lee el archivo de v1 (sin "schema") y el de "${DEPLOYMENTS_SCHEMA_2}".`,
      );
    }
    const parsed = deploymentsV2Schema.safeParse(json);
    if (!parsed.success) throw new ConfigError(formatZodError(prefix, parsed.error));
    const d = parsed.data;
    return {
      schema: 2,
      release: d.release,
      admin: d.admin,
      operator: d.operator,
      contracts: {
        pool: d.contracts.pool.id,
        governance: d.contracts.governance.id,
        treasury: d.contracts.treasury.id,
        rewards: d.contracts.rewards.id,
        yield_adapter: d.contracts.yield_adapter.id,
      },
      asset: { contract: d.asset.contract, code: d.asset.code, issuer: d.asset.issuer },
      blendPool: d.blendPool,
    };
  }
  const parsed = deploymentsV1Schema.safeParse(json);
  if (!parsed.success) throw new ConfigError(formatZodError(prefix, parsed.error));
  const d = parsed.data;
  return {
    schema: 1,
    admin: d.admin,
    contracts: { pool: d.pool, governance: d.governance, treasury: d.treasury, rewards: d.rewards, yield_adapter: d.yield_adapter },
    // En v1 el archivo no dice el código: el activo del faucet es el USDC de Blend.
    asset: { contract: d.usdc_sac, code: "USDC", issuer: d.usdc_issuer },
    blendPool: d.blend_pool,
  };
}

const CONSENT_HASH_RE = /^[0-9a-fA-F]{64}$/;

/**
 * `CONSENT_HASHES`: hashes de 64 caracteres hexadecimales, separados por comas
 * o por espacios. Salen en minúsculas, sin repetir y en el orden en que llegan;
 * sin la variable, o sin ningún hash, la lista queda vacía. El hash a cero no
 * puede estar: es el que el Pool rechaza (`ConsentRequired`). Si una entrada
 * falla, el mensaje dice cuál, no su valor: si alguien pegó ahí una clave por
 * error, acabaría en el log de arranque.
 */
function parseConsentHashes(raw: string | undefined): string[] {
  const entries = (raw ?? "").split(/[\s,]+/).filter((entry) => entry !== "");
  const hashes: string[] = [];
  for (const [i, entry] of entries.entries()) {
    const which = `la ${i + 1}.ª entrada`;
    if (!CONSENT_HASH_RE.test(entry)) {
      throw new ConfigError(
        `Configuración inválida:\n  - CONSENT_HASHES: ${which} no es un hash. Cada una es el SHA-256 de un manifiesto de ` +
          "consentimiento, en 64 caracteres hexadecimales, y van separadas por comas o espacios (el valor no se repite aquí).",
      );
    }
    const hash = entry.toLowerCase();
    if (/^0+$/.test(hash)) {
      throw new ConfigError(
        `Configuración inválida:\n  - CONSENT_HASHES: ${which} es el hash a cero, el que el Pool rechaza (ConsentRequired): no puede estar en la lista.`,
      );
    }
    if (!hashes.includes(hash)) hashes.push(hash);
  }
  return hashes;
}

/** El pago diferido: el contrato, la app y la clave de los recibos, comprobados contra el resto de la configuración. */
function pocketConfig(
  e: Pick<z.infer<typeof envSchema>, "POCKET_DEPLOYMENT_FILE" | "POCKET_APP">,
  receiptKey: string | undefined,
  relayer: { deployments: Deployments; rolesByAddress: Readonly<Record<string, ContractRole>>; otherKeys: readonly string[] },
): PocketConfig | undefined {
  const invalid = (message: string): ConfigError => new ConfigError(`Configuración inválida:\n  - ${message}`);
  const { deployments, rolesByAddress, otherKeys } = relayer;
  if (!e.POCKET_DEPLOYMENT_FILE) {
    if (receiptKey !== undefined) throw invalid("RECEIPT_SIGNING_SECRET: falta POCKET_DEPLOYMENT_FILE, que dice de qué contrato son los recibos.");
    return undefined;
  }
  if (deployments.schema !== 2) throw invalid("POCKET_DEPLOYMENT_FILE: `pocket` paga a través del Pool de v2, y DEPLOYMENTS_FILE es de v1.");

  let contract: string;
  try {
    contract = readPocketContract(e.POCKET_DEPLOYMENT_FILE, {
      network: "testnet",
      networkPassphrase: NETWORK_PASSPHRASES.testnet,
      pool: deployments.contracts.pool,
      asset: deployments.asset,
    });
  } catch (err) {
    throw invalid((err as Error).message);
  }
  // Los errores de contrato se atribuyen por la dirección: una sola dirección no puede ser dos contratos.
  const role = rolesByAddress[contract];
  if (role !== undefined) throw invalid(`POCKET_DEPLOYMENT_FILE: id es el contrato ${role} de DEPLOYMENTS_FILE.`);

  const app = e.POCKET_APP ? parseApp(e.POCKET_APP) : RAIZ_APP;
  if (app === undefined) throw invalid("POCKET_APP: tiene la forma <paquete>:<SHA-256 del certificado de su firma, 64 caracteres hexadecimales>.");
  if (receiptKey !== undefined && otherKeys.includes(receiptKey)) {
    throw invalid("RECEIPT_SIGNING_SECRET: es una clave que ya tiene otro uso (firma transacciones, es la del admin o es una llave del operador). Los recibos se firman con una propia.");
  }
  return { contract, app, receiptKey };
}

/** Qué falla en el par de variables de la clave, sin mirar ni repetir sus valores; `undefined` si nada. */
function signerSecretProblem(env: NodeJS.ProcessEnv): string | undefined {
  const current = env.RELAYER_SIGNER_SECRET;
  const alias = env.RELAYER_ADMIN_SECRET;
  if (current === undefined && alias === undefined) {
    return (
      "Falta RELAYER_SIGNER_SECRET (clave S… con la que firma el relayer: la de la cuenta firmante —el admin en v1, " +
      "el operador en v2— o la de un firmante autorizado de ella). RELAYER_ADMIN_SECRET, su nombre hasta la 0.4.0, también vale."
    );
  }
  if (current !== undefined && alias !== undefined && current !== alias) {
    return "no coincide con RELAYER_ADMIN_SECRET, su nombre hasta la 0.4.0: con las dos definidas tienen que traer la misma clave. Deja solo RELAYER_SIGNER_SECRET.";
  }
  return undefined;
}

/**
 * Carga y valida la configuración. Lanza ConfigError con mensaje claro; el
 * bootstrap lo imprime y sale con código 1.
 *
 * `warnings`: avisos que no impiden arrancar. Los emite el bootstrap como
 * `warn` (aquí aún no hay logger: se crea con `config.logLevel`).
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): {
  config: Config;
  signerKeypair: Keypair;
  /** La que firma los recibos del pago diferido, si la hay. */
  receiptKeypair: Keypair | undefined;
  warnings: string[];
} {
  const parsed = envSchema.safeParse(env);
  const secretProblem = signerSecretProblem(env);
  if (!parsed.success || secretProblem !== undefined) {
    const lines = parsed.success ? [] : zodLines(parsed.error);
    if (secretProblem !== undefined) lines.push(`  - RELAYER_SIGNER_SECRET: ${secretProblem}`);
    throw new ConfigError(`Configuración inválida:\n${lines.join("\n")}`);
  }
  const e = parsed.data;

  const warnings: string[] = [];
  // La clave llega por RELAYER_SIGNER_SECRET o, en una configuración de la
  // 0.4.0, por su nombre de entonces: vale igual, y se avisa (sin el valor).
  const secretVariable = e.RELAYER_SIGNER_SECRET !== undefined ? "RELAYER_SIGNER_SECRET" : "RELAYER_ADMIN_SECRET";
  const secret = e.RELAYER_SIGNER_SECRET ?? e.RELAYER_ADMIN_SECRET;
  if (secret === undefined) throw new ConfigError("Configuración inválida:\n  - RELAYER_SIGNER_SECRET: falta.");
  if (secretVariable === "RELAYER_ADMIN_SECRET") warnings.push(SIGNER_SECRET_ALIAS_WARNING);

  // RELAYER_APP_KEY ya no forma parte del esquema: si sigue definida (el
  // secret de un despliegue anterior) no se lee su valor, solo se avisa.
  if (env.RELAYER_APP_KEY !== undefined) warnings.push(APP_KEY_UNUSED_WARNING);
  if (env.MINT_PER_IP_DAILY !== undefined) warnings.push(MINT_PER_IP_UNUSED_WARNING);

  let operatorKeys: OperatorKeyConfig[];
  try {
    operatorKeys = parseOperatorKeys(e.OPERATOR_KEYS);
  } catch (err) {
    if (err instanceof OperatorKeysError) throw new ConfigError(`Configuración inválida:\n  - ${err.message}`);
    throw err;
  }

  let clientIp: ClientIpConfig;
  try {
    const parsedIp = parseClientIpConfig({
      source: e.CLIENT_IP_SOURCE,
      header: e.CLIENT_IP_HEADER,
      trustedProxies: e.TRUSTED_PROXY_CIDRS,
    });
    clientIp = parsedIp.config;
    warnings.push(...parsedIp.warnings);
  } catch (err) {
    throw new ConfigError(`Configuración inválida:\n  - ${(err as Error).message}`);
  }

  const deployments = loadDeployments(e.DEPLOYMENTS_FILE);

  // Con el esquema 2 los errores de los contratos se traducen con la tabla de
  // sus vectores. Se lee ahora, y no con el primer error: sin ella, o con otra
  // que la de esta versión, el relayer no arranca.
  if (deployments.schema === 2) {
    try {
      errorVectors();
    } catch (err) {
      if (err instanceof ErrorVectorsError) throw new ConfigError(`Configuración inválida:\n  - ${err.message}`);
      throw err;
    }
  }

  // Los consentimientos del registro de comercios de v2. Con el esquema 1 no se
  // usan, pero se validan igual: un valor que no se entiende no se ignora.
  const consentHashes = parseConsentHashes(e.CONSENT_HASHES);

  // La clave que firma. NO tiene por qué derivar a la cuenta firmante (puede
  // ser un firmante de esa cuenta); su autoridad se verifica on-chain al arrancar.
  const signerKeypair = Keypair.fromSecret(secret);

  // La clave del admin nunca va en el relayer (4.1 del plan del SOW 2). Con el
  // esquema 1 no aplica: ahí el admin ES la cuenta firmante.
  if (deployments.schema === 2 && signerKeypair.publicKey() === deployments.admin) {
    throw new ConfigError(
      `Configuración inválida:\n  - ${secretVariable}: deriva a la cuenta admin del despliegue (${deployments.admin}), ` +
        `y la clave del admin nunca va en el relayer. Con el esquema 2 el relayer firma por la cuenta del operador ` +
        `(${deployments.operator}): pon aquí la clave de esa cuenta o la de un firmante suyo.`,
    );
  }

  const contracts: Record<InvokableRole, string> = { ...deployments.contracts, usdc_sac: deployments.asset.contract };
  const rolesByAddress: Record<string, ContractRole> = {};
  for (const role of INVOKABLE_ROLES) rolesByAddress[contracts[role]] = role;
  if (deployments.blendPool) rolesByAddress[deployments.blendPool] = "blend_pool";

  const receiptKeypair = e.RECEIPT_SIGNING_SECRET === undefined ? undefined : Keypair.fromSecret(e.RECEIPT_SIGNING_SECRET);
  const pocket = pocketConfig(e, receiptKeypair?.publicKey(), {
    deployments,
    rolesByAddress,
    otherKeys: [
      signerKeypair.publicKey(),
      deployments.admin,
      ...(deployments.schema === 2 ? [deployments.operator] : []),
      ...operatorKeys.map((key) => key.publicKey),
    ],
  });
  if (pocket !== undefined) rolesByAddress[pocket.contract] = "pocket";

  const config: Config = {
    version: VERSION,
    network: "testnet",
    networkPassphrase: NETWORK_PASSPHRASES.testnet,
    rpcUrl: e.RPC_URL,
    horizonUrl: e.HORIZON_URL,
    port: e.PORT,
    host: e.HOST,
    deploymentsSchema: deployments.schema,
    release: deployments.schema === 2 ? deployments.release : undefined,
    signerAccount: deployments.schema === 2 ? deployments.operator : deployments.admin,
    adminAccount: deployments.admin,
    operatorAccount: deployments.schema === 2 ? deployments.operator : undefined,
    signerPublicKey: signerKeypair.publicKey(),
    faucetAmountStroops: BigInt(e.FAUCET_AMOUNT_STROOPS),
    asset: deployments.asset,
    blendPool: deployments.blendPool,
    rates: {
      faucetPerAddressWindowMs: e.RATE_FAUCET_PER_ADDRESS_MINUTES * 60_000,
      faucetDaily: e.RATE_FAUCET_DAILY,
      registerDaily: e.RATE_REGISTER_DAILY,
      mintDaily: e.RATE_MINT_DAILY,
      vaultDaily: e.RATE_VAULT_DAILY,
      perIpPerMinute: e.RATE_PER_IP_PER_MINUTE,
      faucetPerIpDaily: e.FAUCET_PER_IP_DAILY,
      registerPerIpDaily: e.REGISTER_PER_IP_DAILY,
      vaultPerIpDaily: e.VAULT_PER_IP_DAILY,
      redeemFailuresPerIpPerHour: e.REDEEM_FAILURES_PER_IP_PER_HOUR,
    },
    // Apagados por defecto desde la 0.5.0 (D-47): `/v1/vault/*` hay que encenderlo.
    vaultEndpointsEnabled: e.VAULT_ENDPOINTS_ENABLED ?? false,
    logLevel: e.LOG_LEVEL,
    rolesByAddress,
    contracts: pocket === undefined ? contracts : { ...contracts, pocket: pocket.contract },
    queueCap: e.QUEUE_CAP,
    jobDeadlineMs: e.JOB_DEADLINE_MS,
    jobTimeoutMs: e.JOB_TIMEOUT_MS,
    rpcRequestTimeoutMs: e.RPC_REQUEST_TIMEOUT_MS,
    submitAttempts: e.SUBMIT_ATTEMPTS,
    submitBackoffMs: e.SUBMIT_BACKOFF_MS,
    txTimeoutSeconds: e.TX_TIMEOUT_SECONDS,
    idempotencyTtlMs: e.IDEMPOTENCY_TTL_MS,
    healthCacheMs: e.HEALTH_CACHE_MS,
    databasePath: e.DATABASE_PATH,
    migrateOnStart: e.MIGRATE_ON_START ?? false,
    clientIp,
    operatorKeys,
    eventIndex: {
      enabled: e.EVENT_INDEX_ENABLED ?? true,
      pollMs: e.EVENT_INDEX_POLL_MS,
      startLedger: e.EVENT_INDEX_START_LEDGER,
    },
    consentHashes,
    pocket,
  };
  if (config.faucetAmountStroops <= 0n) throw new ConfigError("FAUCET_AMOUNT_STROOPS debe ser > 0.");
  // submit.ts solo inicia una llamada RPC si quedan > rpcRequestTimeoutMs de
  // deadline, y cada llamada está acotada por ese timeout HTTP: el job termina
  // como muy tarde en deadline + timeout. El timeout de la cola debe cubrir
  // eso con margen; si no, la cola respondería TX_TIMEOUT (txHash null)
  // mientras el submit sigue vivo y podría incluso enviar un envelope nuevo.
  const minJobTimeoutMs = config.jobDeadlineMs + config.rpcRequestTimeoutMs + JOB_TIMEOUT_MARGIN_MS;
  if (config.jobTimeoutMs < minJobTimeoutMs) {
    throw new ConfigError(
      `JOB_TIMEOUT_MS (${config.jobTimeoutMs}) debe ser >= JOB_DEADLINE_MS + RPC_REQUEST_TIMEOUT_MS + ${JOB_TIMEOUT_MARGIN_MS} ` +
        `(= ${config.jobDeadlineMs} + ${config.rpcRequestTimeoutMs} + ${JOB_TIMEOUT_MARGIN_MS} = ${minJobTimeoutMs}).`,
    );
  }
  return { config, signerKeypair, receiptKeypair, warnings };
}

/** Versión segura para logs (URLs reducidas al origen por si llevan credenciales o tokens en el path). */
export function redactConfig(c: Config): Record<string, unknown> {
  const { rolesByAddress: _r, ...rest } = c;
  // rpcUrl/horizonUrl ya pasaron z.url(), así que `new URL` no lanza.
  return {
    ...rest,
    rpcUrl: new URL(c.rpcUrl).origin,
    horizonUrl: new URL(c.horizonUrl).origin,
    faucetAmountStroops: c.faucetAmountStroops.toString(),
  };
}
