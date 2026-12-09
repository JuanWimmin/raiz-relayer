/**
 * Configuración del relayer: variables de entorno + deployments.json.
 *
 * Reglas duras (el proceso NO arranca si fallan):
 *  - RELAYER_ADMIN_SECRET presente y válido (S…).
 *  - NETWORK === "testnet". Este servicio no está pensado para mainnet.
 *
 * No hay API key de aplicación: se eliminó en la 0.3.0 (viajaba en el APK y
 * era extraíble; el relayer es un servicio público acotado por cupos). Si
 * RELAYER_APP_KEY sigue definida en el entorno se IGNORA —ni se valida ni se
 * guarda su valor— y `loadConfig()` devuelve un aviso para el arranque.
 *
 * Cuenta admin ≠ clave que firma. Son dos claves públicas con dos papeles:
 *  - `adminPublicKey`  = `admin` de deployments.json: la CUENTA. Es el origen
 *    de las transacciones, lo que se consulta en Horizon/RPC y el admin que
 *    guardan los contratos. No cambia aunque se rote la clave.
 *  - `signerPublicKey` = la que deriva de RELAYER_ADMIN_SECRET: QUIÉN firma.
 *    Puede ser la maestra de la cuenta admin o un firmante autorizado de ella
 *    (tras una rotación la maestra queda con peso 0 y firma un firmante).
 * Por eso aquí ya no se exige que el secret derive a `deployments.admin`. Que
 * la clave PUEDE firmar por la cuenta no se deduce del secret: está en el
 * ledger, y se comprueba al arrancar (src/stellar/signer.ts, desde index.ts).
 *
 * El secret nunca sale de este módulo como string: `loadConfig()` devuelve el
 * Keypair aparte del objeto `Config` (que sí puede loguearse).
 *
 * `OPERATOR_KEYS` trae solo claves PÚBLICAS: las del operador que emite y
 * revoca invitaciones (src/operator/keys.ts). Su secreto no entra nunca en el
 * relayer. Sin llaves, las invitaciones quedan apagadas; no hay ninguna
 * variable que vuelva a abrir la emisión anónima de credenciales.
 */
import { readFileSync } from "node:fs";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { type ClientIpConfig, parseClientIpConfig } from "./clientIp.js";
import { resolveDatabasePath } from "./db/path.js";
import type { ContractRole } from "./errors.js";
import { type OperatorKeyConfig, OperatorKeysError, parseOperatorKeys } from "./operator/keys.js";
import { VERSION } from "./version.js";

const NETWORK_PASSPHRASES = {
  testnet: Networks.TESTNET,
} as const;

/** Margen entre el peor caso del submit (deadline + una llamada RPC colgada) y el timeout duro de la cola. */
const JOB_TIMEOUT_MARGIN_MS = 5_000;
/** El número de ledger más alto que cabe en un cursor del RPC (31 bits). */
const MAX_LEDGER = 2_147_483_647;

/** Aviso de arranque cuando RELAYER_APP_KEY sigue en el entorno (la variable se ignora; texto fijo, nunca su valor). */
export const APP_KEY_UNUSED_WARNING =
  "RELAYER_APP_KEY ya no se usa: el relayer es público con cupos; puedes borrar el secret";

/** Aviso de arranque cuando MINT_PER_IP_DAILY sigue en el entorno: desde la 0.4.0 no acota nada. */
export const MINT_PER_IP_UNUSED_WARNING =
  "MINT_PER_IP_DAILY ya no se usa: una credencial de residente solo se emite al canjear un código de invitación. Lo que acota el canje es RATE_MINT_DAILY (global) y REDEEM_FAILURES_PER_IP_PER_HOUR (fallos por IP); puedes borrar la variable";

const boolFromEnv = z
  .string()
  .optional()
  .transform((v) => (v === undefined ? undefined : /^(1|true|yes|on)$/i.test(v)));

const intFromEnv = (def: number, min = 0) =>
  z.coerce.number().int().min(min).default(def);

const envSchema = z.object({
  NETWORK: z.literal("testnet", {
    error: "NETWORK debe ser exactamente 'testnet' (este relayer no soporta mainnet).",
  }),
  RELAYER_ADMIN_SECRET: z
    .string({
      error:
        "Falta RELAYER_ADMIN_SECRET (clave S… con la que firma el relayer: la maestra de la cuenta admin o un firmante autorizado de ella).",
    })
    .refine((s) => StrKey.isValidEd25519SecretSeed(s), {
      message: "RELAYER_ADMIN_SECRET no es una seed ed25519 válida (S…).",
    }),
  RPC_URL: z.url().default("https://soroban-testnet.stellar.org"),
  HORIZON_URL: z.url().default("https://horizon-testnet.stellar.org"),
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
  DEPLOYMENTS_FILE: z.string().default("config/deployments.testnet.json"),
  QUEUE_CAP: intFromEnv(20, 1),
  JOB_DEADLINE_MS: intFromEnv(70_000, 5_000),
  JOB_TIMEOUT_MS: intFromEnv(90_000, 5_000),
  RPC_REQUEST_TIMEOUT_MS: intFromEnv(15_000, 1_000),
  SUBMIT_ATTEMPTS: intFromEnv(5, 1),
  SUBMIT_BACKOFF_MS: intFromEnv(3_000, 0),
  TX_TIMEOUT_SECONDS: intFromEnv(30, 10),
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
});

const deploymentsSchema = z.object({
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
export type Deployments = z.infer<typeof deploymentsSchema>;

/** Contratos que el relayer puede INVOCAR (allowlist explícita; nunca Object.values). */
export const INVOKABLE_ROLES = ["pool", "governance", "treasury", "rewards", "yield_adapter", "usdc_sac"] as const;
export type InvokableRole = (typeof INVOKABLE_ROLES)[number];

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
  /** La CUENTA admin (= deployments.admin): origen de las transacciones y admin de los contratos. */
  adminPublicKey: string;
  /** Clave pública que deriva de RELAYER_ADMIN_SECRET: la que FIRMA (la maestra de la cuenta admin o un firmante suyo). */
  signerPublicKey: string;
  faucetAmountStroops: bigint;
  usdcIssuer: string;
  rates: RateConfig;
  vaultEndpointsEnabled: boolean;
  logLevel: z.infer<typeof envSchema>["LOG_LEVEL"];
  deployments: Deployments;
  /** address → rol, para atribuir errores de contrato (incluye blend_pool). */
  rolesByAddress: Record<string, ContractRole>;
  /** rol → address, solo los invocables. */
  contracts: Record<InvokableRole, string>;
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

function formatZodError(prefix: string, err: z.ZodError): string {
  const lines = err.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`);
  return `${prefix}\n${lines.join("\n")}`;
}

export function loadDeployments(path: string): Deployments {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    throw new ConfigError(`No se pudo leer DEPLOYMENTS_FILE=${path}: ${(e as Error).message}`);
  }
  const parsed = deploymentsSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new ConfigError(formatZodError(`deployments inválido (${path}):`, parsed.error));
  return parsed.data;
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
  warnings: string[];
} {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) throw new ConfigError(formatZodError("Configuración inválida:", parsed.error));
  const e = parsed.data;

  // RELAYER_APP_KEY ya no forma parte del esquema: si sigue definida (el
  // secret de un despliegue anterior) no se lee su valor, solo se avisa.
  const warnings: string[] = [];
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

  // La clave que firma. NO tiene por qué derivar a deployments.admin (puede ser
  // un firmante de esa cuenta); su autoridad se verifica on-chain al arrancar.
  const signerKeypair = Keypair.fromSecret(e.RELAYER_ADMIN_SECRET);

  const contracts: Record<InvokableRole, string> = {
    pool: deployments.pool,
    governance: deployments.governance,
    treasury: deployments.treasury,
    rewards: deployments.rewards,
    yield_adapter: deployments.yield_adapter,
    usdc_sac: deployments.usdc_sac,
  };
  const rolesByAddress: Record<string, ContractRole> = {};
  for (const role of INVOKABLE_ROLES) rolesByAddress[contracts[role]] = role;
  if (deployments.blend_pool) rolesByAddress[deployments.blend_pool] = "blend_pool";

  const config: Config = {
    version: VERSION,
    network: "testnet",
    networkPassphrase: NETWORK_PASSPHRASES.testnet,
    rpcUrl: e.RPC_URL,
    horizonUrl: e.HORIZON_URL,
    port: e.PORT,
    host: e.HOST,
    adminPublicKey: deployments.admin,
    signerPublicKey: signerKeypair.publicKey(),
    faucetAmountStroops: BigInt(e.FAUCET_AMOUNT_STROOPS),
    usdcIssuer: deployments.usdc_issuer,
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
    vaultEndpointsEnabled: e.VAULT_ENDPOINTS_ENABLED ?? true,
    logLevel: e.LOG_LEVEL,
    deployments,
    rolesByAddress,
    contracts,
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
  return { config, signerKeypair, warnings };
}

/** Versión segura para logs (URLs reducidas al origen por si llevan credenciales o tokens en el path). */
export function redactConfig(c: Config): Record<string, unknown> {
  const { deployments: _d, rolesByAddress: _r, ...rest } = c;
  // rpcUrl/horizonUrl ya pasaron z.url(), así que `new URL` no lanza.
  return {
    ...rest,
    rpcUrl: new URL(c.rpcUrl).origin,
    horizonUrl: new URL(c.horizonUrl).origin,
    faucetAmountStroops: c.faucetAmountStroops.toString(),
  };
}
