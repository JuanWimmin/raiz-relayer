/**
 * La lectura previa del canje de una invitación, por el camino de producción:
 * el mismo método del servicio que usa `POST /v1/invites/redeem` en la 0.5.0
 * —`mintResident` con un despliegue de esquema 1, `issueCredential` con uno de
 * esquema 2—, parado en `afterPreflight`, el punto en que la ruta reserva el
 * código y la operación pasaría a la cola.
 *
 * La sonda no firma ni envía nada. Además de pararse ahí, su servicio lleva una
 * clave desechable, una cola que no acepta tareas y un RPC sin
 * `sendTransaction`: si un cambio del servicio moviera el punto de parada, la
 * sonda fallaría en lugar de enviar.
 */
import { Keypair } from "@stellar/stellar-sdk";
import type { Config } from "../../src/config.js";
import { RelayerError } from "../../src/errors.js";
import type { Logger } from "../../src/logger.js";
import { SerialQueue } from "../../src/queue.js";
import type { Clients } from "../../src/stellar/client.js";
import { createStellarService } from "../../src/stellar/service.js";
import type { StellarService } from "../../src/types.js";

export const NO_SEND = "la sonda no firma ni envía transacciones";

/** Una cola que no acepta tareas: lo que llegue a ella se rechaza sin construir ni firmar nada. */
class NoSendQueue extends SerialQueue {
  override enqueue<T>(_fn: () => Promise<T>, label = "job"): Promise<T> {
    return Promise.reject(new Error(`${NO_SEND}: la cola de la sonda no acepta tareas (${label})`));
  }
}

/** El RPC tal cual, salvo `sendTransaction`, que no llega a la red. */
export function withoutSend(rpc: Clients["rpc"]): Clients["rpc"] {
  return new Proxy(rpc, {
    get(target, prop) {
      if (prop === "sendTransaction") return () => Promise.reject(new Error(`${NO_SEND}: sendTransaction está cortado`));
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** El servicio de producción, con la clave, la cola y el RPC de la sonda: lee de la red y no envía nada. */
export function readOnlyService(config: Config, clients: Clients, logger: Logger): StellarService {
  return createStellarService({
    config,
    signerKeypair: Keypair.random(),
    logger,
    clients: { ...clients, rpc: withoutSend(clients.rpc) },
    queue: new NoSendQueue({ cap: 1, jobTimeoutMs: 1_000 }),
  });
}

/** Lo que responde la lectura previa: `ok`, o el código del relayer con el que rechaza el canje y, si lo hay, su motivo. */
export interface PreflightAnswer {
  code: string;
  reason?: string;
}

/** La lectura previa pasó: el canje seguiría a la cola. */
class PreflightPassed extends Error {}

/**
 * La lectura previa del canje de `address` en el territorio `territoryId`. Un
 * rechazo del contrato es una respuesta; lo que es de la red (RPC_UNREACHABLE u
 * otro error) se lanza, para que quien llama lo reintente.
 */
export async function canjePreflight(
  service: StellarService,
  config: Pick<Config, "deploymentsSchema">,
  address: string,
  territoryId: string,
): Promise<PreflightAnswer> {
  const stop = {
    afterPreflight: (): never => {
      throw new PreflightPassed("la lectura previa pasó");
    },
  };
  try {
    if (config.deploymentsSchema === 1) await service.mintResident({ address, barrioId: territoryId }, stop);
    else await service.issueCredential({ address, territoryId }, stop);
  } catch (e) {
    if (e instanceof PreflightPassed) return { code: "ok" };
    if (e instanceof RelayerError && e.code !== "RPC_UNREACHABLE") {
      const reason = e.details?.["reason"];
      return typeof reason === "string" ? { code: e.code, reason } : { code: e.code };
    }
    throw e;
  }
  throw new Error(`${NO_SEND}: el canje terminó sin pasar por afterPreflight`);
}
