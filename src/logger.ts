/**
 * Logger estructurado (pino).
 *
 * Qué se escribe de una petición, y qué no. Los logs del relayer llevan
 * identificadores y resultados; nunca datos de quien llama:
 *
 *  - De la petición (`req`): el método, la ruta REGISTRADA que la atendió (el
 *    patrón, `/v1/faucet`; `null` en un 404) y el seudónimo del día del cliente
 *    (src/pseudonym.ts). Nunca la IP, el puerto, las cabeceras, el cuerpo ni la
 *    URL que escribió el cliente: en la URL cabe cualquier cosa, y un parámetro
 *    de ruta puede ser un dato. El serializador de Fastify escribía la URL,
 *    `host`, `remoteAddress` y `remotePort`; el de aquí lo sustituye.
 *  - De un error (`err`): tipo, mensaje, pila, código y causa. Nunca sus demás
 *    propiedades: un error de un cliente HTTP suele llevar colgada la petición
 *    entera, cuerpo incluido.
 *  - De una simulación fallida (`simError`): solo el error del host con el que
 *    empieza el texto (`HostError: Error(Contract, #5)`). Lo que sigue es el
 *    registro de eventos, y con él los argumentos de la llamada: el nombre y las
 *    coordenadas de un comercio, por ejemplo.
 *
 * Lo que esto no cubre: el MENSAJE de un error inesperado sí se escribe. Si una
 * librería mete en su mensaje un dato de la petición, ese dato sale en el log.
 *
 * Además redacta cabeceras de autenticación y cualquier campo que huela a
 * secreto. La clave firmante nunca llega aquí (config.ts la devuelve como
 * Keypair separado), pero el redact es cinturón y tirantes.
 *
 * `x-raiz-app-key` / `RELAYER_APP_KEY` siguen en la lista aunque el relayer ya
 * no use API key (0.3.0): los APK antiguos aún envían la cabecera y el secret
 * puede seguir definido en el entorno; ninguno de los dos debe acabar en un log.
 */
import pino, { type DestinationStream, type Logger } from "pino";

export type { Logger };

const MAX_MESSAGE_CHARS = 2_000;
const MAX_CAUSE_DEPTH = 3;
/**
 * Error del host de Soroban al principio del texto: `HostError: Error(Contract, #5)`,
 * `HostError: Error(Budget, ExceededLimit)`. Anclado al inicio: más adentro, lo
 * que parezca un error puede ser un argumento que escribió el cliente.
 */
const HOST_ERROR_RE = /^(?:HostError: )?Error\(\w{1,32}, #?\w{1,40}\)/;

/**
 * Lo único que se escribe de una petición. `routeOptions.url` es el patrón de la
 * ruta de Fastify (no la URL recibida) y `clientKey` lo pone la app (ver app.ts).
 * No lanza: un log no puede tumbar una petición.
 */
export function serializeRequest(req: unknown): Record<string, unknown> {
  const r = (req ?? {}) as { method?: unknown; routeOptions?: { url?: unknown } | undefined; clientKey?: unknown };
  let route: unknown;
  let client: unknown;
  try {
    route = r.routeOptions?.url;
    // Calcular el seudónimo puede leer la base (la sal del día).
    client = r.clientKey;
  } catch {
    // Sin seudónimo en esta línea. Si la base falla, la petición lo dirá por su cuenta.
  }
  return {
    method: typeof r.method === "string" ? r.method : undefined,
    route: typeof route === "string" ? route : null,
    client: typeof client === "string" ? client : undefined,
  };
}

function isErrorLike(value: unknown): value is { message: string; name?: unknown; stack?: unknown; code?: unknown; cause?: unknown } {
  return typeof value === "object" && value !== null && typeof (value as { message?: unknown }).message === "string";
}

/** Tipo, mensaje, pila, código y causa. Ninguna otra propiedad del error. */
export function serializeError(err: unknown, depth = 0): unknown {
  // Los mensajes que el propio relayer ya redujo a texto pasan tal cual.
  if (typeof err === "string") return err.slice(0, MAX_MESSAGE_CHARS);
  if (!isErrorLike(err)) return { type: typeof err, message: "(no es un Error: no se escribe su contenido)" };
  const ctor = (err as { constructor?: { name?: unknown } }).constructor;
  const type = typeof ctor?.name === "string" && ctor.name !== "Object" ? ctor.name : String(err.name ?? "Error");
  return {
    type,
    message: err.message.slice(0, MAX_MESSAGE_CHARS),
    ...(typeof err.stack === "string" ? { stack: err.stack.slice(0, 4 * MAX_MESSAGE_CHARS) } : {}),
    ...(typeof err.code === "string" || typeof err.code === "number" ? { code: err.code } : {}),
    ...(isErrorLike(err.cause) && depth < MAX_CAUSE_DEPTH ? { cause: serializeError(err.cause, depth + 1) } : {}),
  };
}

/** De una simulación fallida, solo el error del host con el que empieza y cuánto texto se dejó fuera. */
export function serializeSimulationError(text: unknown): Record<string, unknown> {
  if (typeof text !== "string") return { hostError: null, omittedChars: 0 };
  const hostError = HOST_ERROR_RE.exec(text)?.[0] ?? null;
  return { hostError, omittedChars: text.length - (hostError?.length ?? 0) };
}

/**
 * `destination` es para los tests, que capturan lo que se escribe. En el
 * servidor no se pasa y los logs van a la salida estándar.
 */
export function createLogger(level: string, pretty = false, destination?: DestinationStream): Logger {
  const options: pino.LoggerOptions = {
    level,
    redact: {
      paths: [
        'req.headers["x-raiz-app-key"]',
        "req.headers.authorization",
        "req.headers.cookie",
        "*.secret",
        "*.adminSecret",
        "*.RELAYER_SIGNER_SECRET",
        "*.RELAYER_ADMIN_SECRET",
        "*.RELAYER_APP_KEY",
        "*.RECEIPT_SIGNING_SECRET",
        "*._secretKey",
        "*._secretSeed",
      ],
      censor: "[redactado]",
    },
    serializers: {
      req: serializeRequest,
      err: serializeError,
      simError: serializeSimulationError,
    },
    base: { service: "raiz-relayer" },
    ...(pretty ? { transport: { target: "pino-pretty", options: { colorize: true } } } : {}),
  };
  return destination === undefined ? pino(options) : pino(options, destination);
}
