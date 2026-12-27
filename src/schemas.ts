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
import { visible } from "./text.js";
import { MERCHANT_CATEGORIES } from "./types.js";

/* Mensajes por defecto de zod en español (los custom ya lo están). Es un
 * ajuste global del proceso; config.ts también se beneficia. */
z.config(z.locales.es());

const isAccountOrContract = (s: string): boolean => StrKey.isValidEd25519PublicKey(s) || StrKey.isValidContract(s);

/** G… (cuenta) o C… (contrato): lo que devuelve `currentAccountId()` en la app. */
export const strkey = z.string().refine(isAccountOrContract, "address debe ser G… o C…");
/** Lo mismo en un campo que no se llama `address`. */
const accountOrContract = z.string().refine(isAccountOrContract, "debe ser una cuenta G… o un contrato C…");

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
  .transform((s) => BigInt(s))
  .refine((v) => v < 1n << 127n, "no cabe en un i128");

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

// ─── Comercios con el esquema 2 (R3) ──────────────────────────────────────────
// El registro (`POST /v1/register-merchant`, público) y la baja que pide el
// operador (`POST /v1/operator/merchants/deregister`, firmada). Los dos
// cuerpos son estrictos, con las reglas de `register_merchant` del Pool de v2.

/**
 * El nombre de un comercio: opcional y, si viene, vacío o de 2 a 40
 * caracteres, contados como puntos de código, que es como los cuenta el
 * contrato (los bytes de UTF-8 que empiezan un carácter). Como el de un
 * territorio, no se recorta ni se prohíbe ningún carácter, y tiene que ser
 * texto Unicode bien formado.
 */
export const MERCHANT_NAME_MIN_CHARS = 2;
export const MERCHANT_NAME_MAX_CHARS = 40;
export const merchantNameV2 = z
  .string()
  .refine((s) => !LONE_SURROGATE_RE.test(s), "no es texto Unicode bien formado (lleva un sustituto suelto)")
  .refine((s) => {
    const chars = [...s].length;
    return chars === 0 || (chars >= MERCHANT_NAME_MIN_CHARS && chars <= MERCHANT_NAME_MAX_CHARS);
  }, `puede ir vacío o tener de ${MERCHANT_NAME_MIN_CHARS} a ${MERCHANT_NAME_MAX_CHARS} caracteres`);

/**
 * La categoría: un `Symbol` de Soroban, de 1 a 32 caracteres [A-Za-z0-9_]. El
 * contrato no tiene lista de categorías, y el relayer tampoco; solo exige que
 * no vaya vacía.
 */
export const merchantCategoryV2 = z
  .string()
  .regex(/^[A-Za-z0-9_]{1,32}$/, "debe ser un Symbol de Soroban: de 1 a 32 letras sin tilde, cifras o guiones bajos");

/**
 * Coordenadas en milésimas de grado (D-45): enteros de [−90 000, 90 000] y de
 * [−180 000, 180 000]. Un decimal, que llevaría más precisión, es un error.
 */
export const MERCHANT_LAT_E3_MAX = 90_000;
export const MERCHANT_LNG_E3_MAX = 180_000;
export const latE3 = z.number().int().min(-MERCHANT_LAT_E3_MAX).max(MERCHANT_LAT_E3_MAX);
export const lngE3 = z.number().int().min(-MERCHANT_LNG_E3_MAX).max(MERCHANT_LNG_E3_MAX);

/** El consentimiento: el SHA-256 del manifiesto que aceptó el comercio, en hex (sale en minúsculas). Nunca 32 bytes a cero. */
export const consentHash = hex64
  .refine((s) => !/^0{64}$/.test(s), "no puede ser 32 bytes a cero: el Pool lo rechaza (ConsentRequired)")
  .transform((s) => s.toLowerCase());

/** Las coordenadas de v1, en millonésimas de grado: con el esquema 2 no se reciben (TM-V2-01). */
const V1_COORDINATE_FIELDS: readonly string[] = ["latE6", "lngE6"];

/** El mensaje de los campos que el cuerpo de v2 no tiene; las coordenadas de v1, con nombre propio. */
function unknownMerchantFields(keys: readonly string[]): string {
  const v1 = keys.filter((key) => V1_COORDINATE_FIELDS.includes(key));
  const others = keys.filter((key) => !V1_COORDINATE_FIELDS.includes(key));
  const parts: string[] = [];
  if (v1.length > 0) {
    const what = v1.length === 1 ? "no se admite: es una coordenada" : "no se admiten: son coordenadas";
    parts.push(`${v1.join(" y ")} ${what} de v1, en millonésimas de grado; con el esquema 2 van latE3 y lngE3, en milésimas`);
  }
  if (others.length > 0) parts.push(`campos que este cuerpo no tiene: ${others.join(", ")}`);
  return parts.join("; ");
}

/** `POST /v1/register-merchant` con el esquema 2. Un `latE6` o un `lngE6` es un campo de más, con su propio mensaje. */
export const registerMerchantV2Body = z.strictObject(
  {
    address: strkey,
    territoryId: hex64.transform((s) => s.toLowerCase()),
    name: merchantNameV2.optional(),
    category: merchantCategoryV2,
    latE3,
    lngE3,
    consent: consentHash,
  },
  { error: (issue) => (issue.code === "unrecognized_keys" ? unknownMerchantFields(issue.keys) : undefined) },
);
export type RegisterMerchantV2Body = z.infer<typeof registerMerchantV2Body>;

/** `POST /v1/operator/merchants/deregister`. Estricto, como todos los del operador. */
export const deregisterMerchantBody = z.strictObject({
  merchant: strkey,
});
export type DeregisterMerchantBody = z.infer<typeof deregisterMerchantBody>;

/** `POST /v1/operator/credentials/revoke`: la dirección que tiene la credencial, una cuenta G… o un contrato C…. Estricto. */
export const revokeCredentialBody = z.strictObject({
  resident: accountOrContract,
});
export type RevokeCredentialBody = z.infer<typeof revokeCredentialBody>;

// ─── Pago diferido ────────────────────────────────────────────────────────────

/** Los parámetros de una ruta de un bolsillo: su identificador. */
export const pocketParams = z.object({ id: hex64.transform((s) => s.toLowerCase()) });

/** El paquete de atestación de las llaves del bolsillo (src/attest/bundle.ts), en base64. */
export const receiptsBody = z.strictObject({ bundle: z.base64().min(1) });

/** `POST /v1/envelopes`: los campos de un sobre firmado. Estricto: aquí no cabe una transacción armada por el cliente. */
export const envelopeBody = z.strictObject({
  /** El contrato `pocket` del que es el sobre: lo que se firma lo nombra. */
  contract: z.string().refine((s) => StrKey.isValidContract(s), "debe ser un contrato C…"),
  pocketId: hex64.transform((s) => s.toLowerCase()),
  keyIndex: z.number().int().min(0).max(0xffff_ffff),
  merchant: accountOrContract,
  amount: i128Positive,
  contribute: z.boolean(),
  /** r ‖ s. */
  signature: z.string().regex(/^[0-9a-fA-F]{128}$/, "debe ser hex de 128 caracteres"),
});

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

/** Los parámetros que van dentro de la ruta. */
export function parseParams<T>(schema: z.ZodType<T>, params: unknown): T {
  return parseInput(schema, params, "Ruta inválida", "(ruta)");
}

function parseInput<T>(schema: z.ZodType<T>, input: unknown, what: string, root: string): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.map(String).join(".") : root;
    return `${path}: ${issue.message}`;
  });
  // Cita el nombre de las llaves que no conoce, y ese texto es de quien manda el body.
  const joined = visible(issues.join("; "));
  throw new RelayerError("VALIDATION_ERROR", `${what}: ${joined}`, { issues: joined });
}
