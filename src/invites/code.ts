/**
 * Formato `raiz-invite-v1` del código de invitación.
 *
 *  - Alfabeto Crockford base32: sin I, L, O ni U, que se confunden al leer o
 *    al dictar.
 *  - 20 símbolos: 19 de datos (95 bits de un generador criptográfico) y uno de
 *    control (Luhn mod 32). Se muestra en cuatro grupos de cinco.
 *  - Antes de validar se normaliza lo que la persona tecleó: mayúsculas, sin
 *    guiones ni espacios, `I` y `L` pasan a `1`, `O` pasa a `0`. Solo se acepta
 *    ASCII: con cualquier otro carácter el código está mal formado.
 *  - Lo que se guarda es `SHA-256("raiz-invite-v1\0" || código normalizado)`.
 *    El código en claro no se guarda en ninguna parte.
 *
 * Con 95 bits de azar, invertir el hash no es viable aunque se filtre la base,
 * y por eso no hace falta un secreto más en el servidor. El símbolo de control
 * no protege de nadie: detecta el error de tecleo antes de gastar un intento.
 * Detecta toda sustitución de un símbolo y casi todas las transposiciones de
 * dos símbolos vecinos, no todas.
 *
 * Los vectores de referencia están en docs/vectors/raiz-invite-v1.json. La app
 * usa los mismos.
 */
import { createHash, randomBytes } from "node:crypto";

export const INVITE_FORMAT = "raiz-invite-v1";
export const INVITE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Símbolos de datos (5 bits cada uno: 95 bits). */
export const INVITE_DATA_SYMBOLS = 19;
/** Largo del código normalizado: los datos más el símbolo de control. */
export const INVITE_CODE_LENGTH = INVITE_DATA_SYMBOLS + 1;
/** Bytes de azar de los que sale un código: se usan sus 95 bits altos. */
export const INVITE_ENTROPY_BYTES = 12;
/** Largo máximo de lo que se acepta tecleado (el código con sus guiones y bastante margen de espacios). */
export const INVITE_TYPED_MAX_CHARS = 64;

const BASE = INVITE_ALPHABET.length;
const VALUE_OF = new Map<string, number>([...INVITE_ALPHABET].map((symbol, value) => [symbol, value]));
const NORMALIZED_RE = new RegExp(`^[${INVITE_ALPHABET}]{${INVITE_CODE_LENGTH}}$`);
/**
 * Lo único que puede traer lo tecleado: letras y dígitos ASCII, y lo que se
 * quita al normalizar (`SEPARATORS_RE`).
 */
const TYPED_RE = /^[0-9A-Za-z \t\n\r-]*$/;
/** Lo que se quita al normalizar: el guion y el espacio en blanco ASCII (espacio, tabulador, salto de línea y retorno de carro). */
const SEPARATORS_RE = /[ \t\n\r-]/g;
const HASH_DOMAIN = Buffer.from(`${INVITE_FORMAT}\0`, "ascii");

/**
 * Símbolo de control (Luhn mod 32) de los símbolos de datos. `data` ya viene
 * en el alfabeto.
 */
export function inviteCheckSymbol(data: string): string {
  let factor = 2;
  let sum = 0;
  for (let i = data.length - 1; i >= 0; i -= 1) {
    const addend = factor * (VALUE_OF.get(data.charAt(i)) ?? 0);
    factor = factor === 2 ? 1 : 2;
    sum += Math.floor(addend / BASE) + (addend % BASE);
  }
  return INVITE_ALPHABET.charAt((BASE - (sum % BASE)) % BASE);
}

/** El código (normalizado) que sale de 12 bytes de azar: sus 95 bits altos, de cinco en cinco, más el control. */
export function inviteCodeFromEntropy(entropy: Uint8Array): string {
  if (entropy.length !== INVITE_ENTROPY_BYTES) {
    throw new RangeError(`Un código de invitación sale de ${INVITE_ENTROPY_BYTES} bytes de azar.`);
  }
  let bits = 0n;
  for (const byte of entropy) bits = (bits << 8n) | BigInt(byte);
  // 96 bits: se descarta el más bajo.
  bits >>= 1n;
  let data = "";
  for (let i = INVITE_DATA_SYMBOLS - 1; i >= 0; i -= 1) {
    data += INVITE_ALPHABET.charAt(Number((bits >> BigInt(5 * i)) & 31n));
  }
  return data + inviteCheckSymbol(data);
}

/** Un código nuevo, normalizado. `random` es inyectable para los tests. */
export function generateInviteCode(random: (size: number) => Uint8Array = randomBytes): string {
  return inviteCodeFromEntropy(random(INVITE_ENTROPY_BYTES));
}

/** Cómo se le muestra el código a una persona: cuatro grupos de cinco. */
export function formatInviteCode(normalized: string): string {
  return normalized.replace(/(.{5})(?=.)/g, "$1-");
}

/**
 * Lo que la persona tecleó, normalizado; o `undefined` si no tiene la forma de
 * un código o su símbolo de control no cuadra. No consulta nada: un código mal
 * formado se rechaza sin tocar la base.
 *
 * Solo ASCII, y se comprueba ANTES de pasar a mayúsculas: `toUpperCase`
 * convierte letras de otros alfabetos en letras ASCII ("ß" → "SS", "ı" → "I",
 * "ſ" → "S"), y `\s` cuenta como espacio caracteres que una persona no ve
 * (U+00A0, U+FEFF, U+2028). Sin esta comprobación, lo tecleado con ellos
 * acabaría siendo un código válido.
 */
export function normalizeInviteCode(typed: string): string | undefined {
  if (typed.length > INVITE_TYPED_MAX_CHARS) return undefined;
  if (!TYPED_RE.test(typed)) return undefined;
  const normalized = typed
    .toUpperCase()
    .replace(SEPARATORS_RE, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  if (!NORMALIZED_RE.test(normalized)) return undefined;
  const data = normalized.slice(0, INVITE_DATA_SYMBOLS);
  return inviteCheckSymbol(data) === normalized.charAt(INVITE_DATA_SYMBOLS) ? normalized : undefined;
}

/** El hash con el que se guarda y se busca un código: 32 bytes. `normalized` es lo que devuelve `normalizeInviteCode`. */
export function hashInviteCode(normalized: string): Buffer {
  return createHash("sha256").update(HASH_DOMAIN).update(normalized, "ascii").digest();
}
