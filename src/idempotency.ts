/**
 * Idempotencia de los POST: lo que solo tiene sentido dentro de un proceso.
 *
 * La app manda `idempotency-key` para poder reintentar un POST sin miedo a
 * duplicar una transacción (un faucet que hizo timeout HTTP pero sí se aplicó
 * on-chain, por ejemplo). Desde la 0.4.0 la llave, el cuerpo y el resultado se
 * guardan en el diario de tareas (tabla `jobs`, src/journal/store.ts): un
 * reintento encuentra la misma tarea aunque el relayer se haya reiniciado en
 * medio. Las reglas completas están en `relay` (src/app.ts).
 *
 * Aquí queda:
 *  - `InFlightRequests`: dos peticiones simultáneas con la misma llave y el
 *    mismo cuerpo comparten LA MISMA promesa, así que el servicio se invoca una
 *    sola vez. La entrada vive mientras la petición está en curso; cuando
 *    termina, quien responde por esa llave es el diario.
 *  - `hashBody` y `canonicalJson`: la forma canónica con la que se compara un
 *    cuerpo y se guarda una tarea.
 */
import { createHash } from "node:crypto";
import { RelayerError } from "./errors.js";

/** Misma llave con otro cuerpo: nunca se responde con el resultado de otra petición. */
export function idempotencyMismatch(key: string): RelayerError {
  return new RelayerError(
    "IDEMPOTENCY_MISMATCH",
    "La cabecera idempotency-key ya se usó con un body distinto. Usa una key nueva para una request nueva.",
    { idempotencyKey: key },
  );
}

interface Entry {
  bodyHash: string;
  promise: Promise<unknown>;
}

export class InFlightRequests {
  private readonly entries = new Map<string, Entry>();

  /**
   * Corre `fn` salvo que ya haya una petición en curso con esa (scope, key):
   * con el mismo cuerpo devuelve su promesa; con otro, IDEMPOTENCY_MISMATCH.
   *
   * `fn` se invoca de forma SÍNCRONA: entre mirar si hay una petición en curso
   * y registrar la nueva no corre nada más, así que dos llamadas en el mismo
   * tick no pueden ejecutar las dos. Un throw síncrono cuenta como rechazo.
   */
  run<T>(scope: string, key: string, bodyHash: string, fn: () => Promise<T>): Promise<T> {
    const id = `${scope}\0${key}`;
    const existing = this.entries.get(id);
    if (existing !== undefined) {
      if (existing.bodyHash !== bodyHash) return Promise.reject(idempotencyMismatch(key));
      return existing.promise as Promise<T>;
    }

    let promise: Promise<T>;
    try {
      promise = fn();
    } catch (e) {
      promise = Promise.reject(e);
    }
    const entry: Entry = { bodyHash, promise };
    this.entries.set(id, entry);
    const forget = (): void => {
      if (this.entries.get(id) === entry) this.entries.delete(id);
    };
    promise.then(forget, forget);
    return promise;
  }

  /** Peticiones en curso (para tests). */
  size(): number {
    return this.entries.size;
  }
}

/** Claves ordenadas recursivamente, para que `{a,b}` y `{b,a}` den lo mismo. Un bigint va como texto decimal. */
function canonical(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src).sort()) out[k] = canonical(src[k]);
    return out;
  }
  return value;
}

/** JSON canónico de `value` (claves ordenadas). Lo que no tiene forma en JSON sale como `null`. */
export function canonicalJson(value: unknown): string {
  const json: string | undefined = JSON.stringify(canonical(value));
  return json ?? "null";
}

/** sha256 hex del body en JSON canónico (claves ordenadas). */
export function hashBody(body: unknown): string {
  const json: string | undefined = JSON.stringify(canonical(body));
  return createHash("sha256")
    .update(json ?? "undefined", "utf8")
    .digest("hex");
}
