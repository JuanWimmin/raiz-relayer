/**
 * Validación de bodies (zod v4). Espejo de plan §2: nombres de campos y
 * rangos son contrato con la app (sesión B).
 *
 * Los montos i128 viajan como string decimal (JSON no tiene enteros de 128
 * bits) y se convierten a bigint aquí; la capa Stellar nunca ve floats.
 */
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { RelayerError } from "./errors.js";
import { isEventId } from "./events/cursor.js";
import { EVENT_KINDS } from "./events/sources.js";
import { EVENT_LIST_MAX } from "./events/store.js";
import { INVITE_BATCH_MAX, INVITE_LIST_MAX } from "./invites/store.js";
import { OPERATOR_KEY_ID_RE } from "./operator/keys.js";
import { MERCHANT_CATEGORIES } from "./types.js";

/* Mensajes por defecto de zod en español (los custom ya lo están). Es un
 * ajuste global del proceso; config.ts también se beneficia. */
z.config(z.locales.es());

/** G… (cuenta) o C… (contrato): lo que devuelve `currentAccountId()` en la app. */
export const strkey = z
  .string()
  .refine((s) => StrKey.isValidEd25519PublicKey(s) || StrKey.isValidContract(s), "address debe ser G… o C…");

/** BytesN<32> en hex (barrio_id). */
export const hex64 = z.string().regex(/^[0-9a-fA-F]{64}$/, "debe ser hex de 64 caracteres");

export const category = z.enum(MERCHANT_CATEGORIES);

/** 2..40 chars tras trim, sin caracteres de control (categoría Unicode Cc). */
export const name = z
  .string()
  .trim()
  .min(2, "debe tener al menos 2 caracteres")
  .max(40, "debe tener como máximo 40 caracteres")
  .refine((s) => !/[\p{Cc}]/u.test(s), "no puede contener caracteres de control");

export const latE6 = z.number().int().min(-90_000_000).max(90_000_000);
export const lngE6 = z.number().int().min(-180_000_000).max(180_000_000);

/** i128 positivo como string decimal (≤ 39 dígitos) → bigint. */
const i128Positive = z
  .string()
  .regex(/^[1-9]\d{0,38}$/, "debe ser un entero positivo en stroops, como string decimal sin ceros a la izquierda")
  .transform((s) => BigInt(s));

export const amountStroops = i128Positive;
export const shares = i128Positive;

export const registerMerchantBody = z.object({
  address: strkey,
  name,
  barrioId: hex64,
  latE6,
  lngE6,
  category,
});
export type RegisterMerchantBody = z.infer<typeof registerMerchantBody>;

/**
 * Canje de una invitación. `code` es lo que tecleó la persona, tal cual: su
 * forma la valida src/invites/code.ts, que responde INVITE_MALFORMED y no un
 * error de validación.
 */
export const redeemInviteBody = z.object({
  code: z.string(),
  address: strkey,
});
export type RedeemInviteBody = z.infer<typeof redeemInviteBody>;

// ─── Rutas del operador ───────────────────────────────────────────────────────
// Los cuerpos son ESTRICTOS: un campo que no esté aquí se rechaza. En la
// emisión eso deja a la API sin ningún sitio donde quepa un código en claro.

const batchId = z.string().regex(/^[0-9a-f]{16}$/, "debe ser un id de lote (16 caracteres hex)");
const operatorKeyId = z.string().regex(OPERATOR_KEY_ID_RE, "debe ser el id de una llave del operador");
const inviteId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const issueInvitesBody = z.strictObject({
  /** Territorio para el que valen los códigos (en v1, el id del barrio). */
  territoryId: hex64.transform((s) => s.toLowerCase()),
  /** Vencimiento en segundos Unix. El rango (de 5 minutos a 90 días) lo comprueba el almacén, que tiene el reloj. */
  expiresAt: z.number().int().min(1).max(99_999_999_999),
  /** SHA-256 con prefijo de dominio de cada código, en hex. Nunca el código. */
  codeHashes: z
    .array(hex64.transform((s) => s.toLowerCase()))
    .min(1)
    .max(INVITE_BATCH_MAX),
});
export type IssueInvitesBody = z.infer<typeof issueInvitesBody>;

export const revokeInvitesBody = z.union(
  [
    z.strictObject({ ids: z.array(inviteId).min(1).max(INVITE_BATCH_MAX) }),
    z.strictObject({ batchId }),
    z.strictObject({ issuerKeyId: operatorKeyId }),
    z.strictObject({ all: z.literal(true) }),
  ],
  { error: "indica exactamente uno de: ids, batchId, issuerKeyId o all (true)" },
);
export type RevokeInvitesBody = z.infer<typeof revokeInvitesBody>;

/**
 * El nombre de un territorio, con las reglas de `register_territory` en el
 * Pool de v2: obligatorio y de 2 a 40 caracteres, contados como puntos de
 * código y no como bytes (cuarenta puntos de código caben siempre en los 160
 * bytes que admite el contrato). Como el contrato, no recorta espacios ni
 * prohíbe ningún carácter: el nombre llega a la cadena tal cual se firmó.
 *
 * Lo único que añade el relayer: tiene que ser texto Unicode bien formado. Un
 * sustituto suelto (`\ud800` en el JSON) no es un carácter; al pasarlo a UTF-8
 * se cambiaría por U+FFFD y en la cadena quedaría otro nombre que el firmado.
 */
export const TERRITORY_NAME_MIN_CHARS = 2;
export const TERRITORY_NAME_MAX_CHARS = 40;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const territoryName = z
  .string()
  .refine((s) => !LONE_SURROGATE_RE.test(s), "no es texto Unicode bien formado (lleva un sustituto suelto)")
  .refine((s) => {
    const chars = [...s].length;
    return chars >= TERRITORY_NAME_MIN_CHARS && chars <= TERRITORY_NAME_MAX_CHARS;
  }, `debe tener de ${TERRITORY_NAME_MIN_CHARS} a ${TERRITORY_NAME_MAX_CHARS} caracteres`);

/** El id de un territorio: `SHA-256("raiz/territory/<slug>")`, en hex de 64 caracteres en minúsculas. */
export const territoryId = z.string().regex(/^[0-9a-f]{64}$/, "debe ser hex de 64 caracteres en minúsculas");

/** `POST /v1/operator/territories`. Estricto, como todos los del operador. */
export const registerTerritoryBody = z.strictObject({
  territoryId,
  name: territoryName,
});
export type RegisterTerritoryBody = z.infer<typeof registerTerritoryBody>;

export const listInvitesQuery = z.strictObject({
  batchId: batchId.optional(),
  issuerKeyId: operatorKeyId.optional(),
  status: z.enum(["issued", "reserved", "redeemed", "revoked"]).optional(),
  after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.coerce.number().int().min(1).max(INVITE_LIST_MAX).optional(),
});
export type ListInvitesQuery = z.infer<typeof listInvitesQuery>;

/** `GET /v1/events`. Estricto: un parámetro que no esté aquí se rechaza. */
export const listEventsQuery = z.strictObject({
  kind: z.enum(EVENT_KINDS).optional(),
  territoryId: hex64.transform((s) => s.toLowerCase()).optional(),
  /** El `id` del último evento que ya se tiene: devuelve los posteriores. */
  after: z.string().refine(isEventId, "debe ser el id de un evento").optional(),
  limit: z.coerce.number().int().min(1).max(EVENT_LIST_MAX).optional(),
});
export type ListEventsQuery = z.infer<typeof listEventsQuery>;

export const faucetBody = z.object({
  address: strkey,
});
export type FaucetBody = z.infer<typeof faucetBody>;

export const vaultDepositBody = z.object({
  barrioId: hex64,
  amountStroops,
});
export type VaultDepositBody = z.infer<typeof vaultDepositBody>;

export const vaultRedeemBody = z.object({
  barrioId: hex64,
  shares,
});
export type VaultRedeemBody = z.infer<typeof vaultRedeemBody>;

/**
 * Parsea el body o lanza VALIDATION_ERROR (400) con todos los problemas
 * concatenados ("campo: mensaje; campo2: mensaje").
 */
export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  return parseInput(schema, body, "Body inválido", "(body)");
}

/** Lo mismo para los parámetros de la URL. */
export function parseQuery<T>(schema: z.ZodType<T>, query: unknown): T {
  return parseInput(schema, query, "Parámetros inválidos", "(query)");
}

function parseInput<T>(schema: z.ZodType<T>, input: unknown, what: string, root: string): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.map(String).join(".") : root;
    return `${path}: ${issue.message}`;
  });
  const joined = issues.join("; ");
  throw new RelayerError("VALIDATION_ERROR", `${what}: ${joined}`, { issues: joined });
}
