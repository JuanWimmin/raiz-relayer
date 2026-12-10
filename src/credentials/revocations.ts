/**
 * Revocaciones de credenciales de residente de v2: lo que queda de cada una en
 * la base, para quien opera y para `audit reconcile`.
 *
 * Una revocación es una tarea del diario de tipo `revoke-credential`
 * (src/routes/credentials.ts), y el diario borra sus tareas pasado
 * IDEMPOTENCY_TTL_MS. Lo que se queda es la auditoría, que nunca se borra:
 *  - `credential.revocation_accepted`, al aceptarla: lo escribe la ruta en la
 *    misma transacción que registra la tarea (la llave que firmó, la petición,
 *    el residente, el territorio y la tarea);
 *  - `credential.revoked`, al aplicarse: lo escribe este almacén, suscrito al
 *    diario, en la misma transacción en que la tarea termina bien (el
 *    residente, el territorio, cuándo se emitió la credencial revocada, la
 *    tarea, la transacción, con su hash y su ledger, y el Governance que
 *    guardó la ruta en la tarea). Da igual quién cierre la tarea: la propia
 *    petición, la recuperación tras un corte o quien opera con `jobs settle`.
 * Una revocación que no se aplicó no escribe nada más: en la cadena no pasó
 * nada, y su tarea consta como fallida mientras el diario la recuerde.
 *
 * `listApplied` es el listado estable de las revocaciones aplicadas: los
 * eventos `credential.revoked` en orden, por páginas, con el id del evento en
 * la auditoría como cursor. Los canjes aplicados se listan de la tabla de
 * invitaciones (`InviteStore.list({ status: "redeemed" })`: dirección,
 * territorio, hash y ledger).
 */
import type { AuditEvent, AuditLog } from "../audit/log.js";
import type { Job } from "../journal/store.js";
import type { ResidentCredential } from "../types.js";

/** Tipo de la tarea de una revocación en el diario, y ámbito de su idempotencia. */
export const REVOKE_CREDENTIAL_JOB_KIND = "revoke-credential";

/** Revocaciones por página de `listApplied`, como mucho. */
export const REVOCATION_LIST_MAX = 500;

/** El sujeto de los eventos de auditoría de una credencial: su dirección. */
export const credentialSubject = (resident: string): string => `credential:${resident}`;

/**
 * La llave de la tarea: la credencial misma (residente, territorio y emisión).
 * Dos peticiones por la misma credencial comparten la tarea; la de otra
 * credencial emitida después a la misma dirección es otra revocación.
 */
export const revocationKey = (credential: ResidentCredential): string =>
  `${credential.resident}:${credential.territoryId}:${credential.issuedAt}`;

/** Una revocación aplicada, como la lista `listApplied`. */
export interface AppliedRevocation {
  /** El id del evento `credential.revoked` en la auditoría: el cursor (`after`) de la página siguiente. */
  auditId: number;
  /** Cuándo supo el relayer que se aplicó (milisegundos Unix). */
  at: number;
  jobId: number | null;
  resident: string | null;
  /** hex de 64 caracteres. */
  territoryId: string | null;
  /** Cuándo se emitió la credencial revocada (segundos Unix, la hora del ledger). */
  issuedAt: number | null;
  txHash: string | null;
  ledger: number | null;
  /**
   * El Governance contra el que se revocó, tal como lo guardó la ruta en la
   * tarea al aceptarla. `null` en las anteriores a que la ruta lo guardara.
   */
  contract: string | null;
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const integer = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) ? value : null);
const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});

function toRevocation(event: AuditEvent): AppliedRevocation {
  const d = event.detail;
  return {
    auditId: event.id,
    at: event.at,
    jobId: integer(d["jobId"]),
    resident: text(d["resident"]),
    territoryId: text(d["territoryId"]),
    issuedAt: integer(d["issuedAt"]),
    txHash: text(d["txHash"]),
    ledger: integer(d["ledger"]),
    contract: text(d["contract"]),
  };
}

export class CredentialRevocations {
  private readonly audit: AuditLog;

  constructor(opts: { audit: AuditLog }) {
    this.audit = opts.audit;
  }

  /**
   * Suscrito al diario (src/state.ts): corre dentro de la transacción en que
   * una tarea cambia de estado. De las revocaciones solo anota las aplicadas.
   */
  onJobClosed(job: Job): void {
    if (job.kind !== REVOKE_CREDENTIAL_JOB_KIND || job.state !== "succeeded") return;
    // La tarea guarda la credencial que se revocó y el Governance (`{ input }`), y su resultado
    // (`{ txHash, ledger }`). El Governance sale de la tarea, nunca de la configuración de ahora.
    const input = record(record(JSON.parse(job.payload) as unknown)["input"]);
    const result = record(JSON.parse(job.result ?? "{}") as unknown);
    const resident = text(input["resident"]);
    this.audit.append({
      kind: "credential.revoked",
      actor: "relayer",
      subject: resident === null ? undefined : credentialSubject(resident),
      detail: {
        jobId: job.id,
        resident,
        territoryId: text(input["territoryId"]),
        issuedAt: integer(input["issuedAt"]),
        txHash: text(result["txHash"]),
        ledger: integer(result["ledger"]),
        contract: text(input["contract"]),
      },
    });
  }

  /** Las revocaciones aplicadas, de la más antigua a la más reciente, después del evento `after` (por defecto, desde la primera). */
  listApplied(page: { after?: number; limit?: number } = {}): AppliedRevocation[] {
    const limit = Math.min(Math.max(page.limit ?? REVOCATION_LIST_MAX, 1), REVOCATION_LIST_MAX);
    return this.audit.ofKind("credential.revoked", { after: page.after ?? 0, limit }).map(toRevocation);
  }
}
