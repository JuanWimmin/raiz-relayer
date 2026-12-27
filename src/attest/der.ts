/**
 * Lector de DER (X.690), lo justo para la atestación de Android: las extensiones
 * de un certificado, que Node no da, y lo que lleva dentro la de la atestación
 * (src/attest/keyDescription.ts).
 *
 * Es estricto: cada cosa se escribe de una sola forma. Etiquetas y largos en su
 * forma más corta, sin largo indefinido, sin bytes detrás y sin salirse del
 * elemento que los contiene. Lo que no cumple lanza `DerError`: no se adivina.
 *
 * Hay una excepción, `boolean`, y ahí se dice por qué.
 */

/** Los bytes no son DER, o no son lo que se esperaba leer. */
export class DerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DerError";
  }
}

/** Un elemento: su etiqueta y su contenido. */
export interface DerElement {
  readonly class: "universal" | "application" | "context" | "private";
  /** Si el contenido son otros elementos. */
  readonly constructed: boolean;
  readonly tag: number;
  readonly content: Buffer;
}

const CLASSES = ["universal", "application", "context", "private"] as const;
/** Las etiquetas de Android llegan a 724. Este tope solo evita leer un número sin fin. */
const MAX_TAG = 0xffff;

function fail(what: string): never {
  throw new DerError(what);
}

function readAt(bytes: Buffer, start: number): { element: DerElement; end: number } {
  let at = start;
  const next = (): number => bytes[at++] ?? fail("un elemento está cortado");

  const first = next();
  let tag = first & 0x1f;
  if (tag === 0x1f) {
    tag = 0;
    let byte = next();
    if (byte === 0x80) fail("una etiqueta empieza por ceros");
    for (;;) {
      tag = tag * 128 + (byte & 0x7f);
      if (tag > MAX_TAG) fail("una etiqueta es demasiado grande");
      if ((byte & 0x80) === 0) break;
      byte = next();
    }
    if (tag < 0x1f) fail(`la etiqueta ${tag} no está en su forma más corta`);
  }

  let length = next();
  if (length >= 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + next();
    // Con `count` a cero sería un largo indefinido, que tampoco vale: `length` se queda en 0.
    if (length < 0x80 || length < 256 ** (count - 1)) fail("un largo no está en su forma más corta");
  }
  if (length > bytes.length - at) fail("un elemento se sale del que lo contiene");

  const element: DerElement = {
    class: CLASSES[(first >> 6) as 0 | 1 | 2 | 3],
    constructed: (first & 0x20) !== 0,
    tag,
    content: bytes.subarray(at, at + length),
  };
  return { element, end: at + length };
}

/** Los elementos que hay en `bytes`, uno detrás de otro y sin nada que sobre. */
export function readAll(bytes: Buffer): DerElement[] {
  const elements: DerElement[] = [];
  for (let at = 0; at < bytes.length; ) {
    const { element, end } = readAt(bytes, at);
    elements.push(element);
    at = end;
  }
  return elements;
}

/** El único elemento que hay en `bytes`. */
export function readOne(bytes: Buffer): DerElement {
  const { element, end } = readAt(bytes, 0);
  if (end !== bytes.length) fail(`sobran ${bytes.length - end} bytes detrás de un elemento`);
  return element;
}

const TYPES = {
  boolean: { tag: 1, constructed: false },
  integer: { tag: 2, constructed: false },
  "octet string": { tag: 4, constructed: false },
  oid: { tag: 6, constructed: false },
  enumerated: { tag: 10, constructed: false },
  sequence: { tag: 16, constructed: true },
  set: { tag: 17, constructed: true },
} as const;

/** Si es un elemento universal de ese tipo. */
export function is(element: DerElement, type: keyof typeof TYPES): boolean {
  const expected = TYPES[type];
  return element.class === "universal" && element.tag === expected.tag && element.constructed === expected.constructed;
}

function contentOf(element: DerElement, type: keyof typeof TYPES): Buffer {
  if (!is(element, type)) fail(`se esperaba ${type} y llegó la etiqueta ${element.tag} (${element.class})`);
  return element.content;
}

export function sequence(element: DerElement): DerElement[] {
  return readAll(contentOf(element, "sequence"));
}

export function setOf(element: DerElement): DerElement[] {
  return readAll(contentOf(element, "set"));
}

export function octetString(element: DerElement): Buffer {
  return contentOf(element, "octet string");
}

/** Un entero sin signo que cabe en un `number`. Aquí no se espera ningún otro. */
function unsigned(content: Buffer): number {
  const [first, second] = content;
  if (first === undefined) fail("un entero está vacío");
  if (first === 0 && second !== undefined && second < 0x80) fail("un entero no está en su forma más corta");
  if (first >= 0x80) fail("un entero es negativo");
  const value = content.reduce((sum, byte) => sum * 256 + byte, 0);
  if (value > Number.MAX_SAFE_INTEGER) fail("un entero es demasiado grande");
  return value;
}

export function integer(element: DerElement): number {
  return unsigned(contentOf(element, "integer"));
}

export function enumerated(element: DerElement): number {
  return unsigned(contentOf(element, "enumerated"));
}

/**
 * DER escribe `TRUE` solo como `ff`. Aquí vale cualquier byte que no sea cero,
 * como en BER: hay teléfonos que escriben otro en `deviceLocked`, y el
 * verificador de Google lo acepta (`toBoolean` en su Extension.kt).
 */
export function boolean(element: DerElement): boolean {
  const content = contentOf(element, "boolean");
  if (content.length !== 1) fail(`un booleano mide ${content.length} bytes`);
  return content[0] !== 0;
}

/** Un OID en su forma de siempre: `1.3.6.1.4.1.11129.2.1.17`. */
export function oid(element: DerElement): string {
  const content = contentOf(element, "oid");
  const arcs: number[] = [];
  let arc = 0;
  let open = false;
  for (const byte of content) {
    if (!open && byte === 0x80) fail("un OID no está en su forma más corta");
    arc = arc * 128 + (byte & 0x7f);
    if (arc > Number.MAX_SAFE_INTEGER / 128) fail("un OID es demasiado grande");
    open = (byte & 0x80) !== 0;
    if (open) continue;
    arcs.push(arc);
    arc = 0;
  }
  const [head, ...rest] = arcs;
  if (open || head === undefined) fail("un OID está cortado");
  // El primer número lleva los dos primeros: 40 · a + b, con a de 0 a 2.
  const a = Math.min(Math.floor(head / 40), 2);
  return [a, head - 40 * a, ...rest].join(".");
}

/** Lo que hay dentro de una etiqueta de contexto EXPLICIT: un elemento y nada más. */
export function explicit(element: DerElement): DerElement {
  if (element.class !== "context" || !element.constructed) {
    fail(`se esperaba una etiqueta de contexto y llegó la ${element.tag} (${element.class})`);
  }
  return readOne(element.content);
}
