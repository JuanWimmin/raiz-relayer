/**
 * Llaves del operador: quién puede firmar las peticiones del operador (emitir y
 * revocar códigos de invitación, registrar territorios…).
 *
 * El relayer guarda SOLO claves públicas. La configuración es `OPERATOR_KEYS`,
 * un arreglo JSON de `{ id, publicKey, purpose, status }`, y al arrancar se
 * refleja en la tabla `operator_keys` (`sync`). Las reglas, que son las del
 * procedimiento de compromiso:
 *
 *  - una llave nueva se añade;
 *  - una llave que estaba activa y pasa a `retired`, o que desaparece de la
 *    configuración, queda retirada. Desde ese instante no autentica nada y los
 *    códigos que emitió ya no canjean;
 *  - una llave retirada NO vuelve a activarse: si la configuración lo pide, el
 *    relayer no arranca. Una llave nueva lleva un id nuevo;
 *  - un id no cambia de clave pública ni de propósito, y una clave pública no
 *    cambia de id.
 *
 * Una fila no se borra nunca: las invitaciones que emitió esa llave siguen
 * apuntando a ella, y así se sabe con qué llave se emitió cada una.
 *
 * `purpose` separa usos: cada grupo de rutas firmadas acepta las llaves de un
 * solo propósito, y una llave de otro no sirve en él (src/routes/signed.ts).
 *  - `invites`: emitir, consultar y revocar invitaciones (src/routes/operator.ts).
 *  - `registry`: el registro del Pool de v2: dar de alta territorios
 *    (src/routes/territories.ts) y, más adelante, dar de baja comercios.
 *  - `credentials`: revocar credenciales de residente de v2. Ninguna ruta lo
 *    usa todavía.
 * Una llave con un propósito que ninguna ruta usa se guarda, pero no sirve
 * para nada. Como un id no cambia de propósito y una clave pública no cambia
 * de id, cada propósito lleva su propio par de claves.
 *
 * Aquí viven también los nonces de las peticiones ya autenticadas (tabla
 * `operator_nonces`): es lo que impide repetir una petición firmada. Quién
 * decide si una petición vale es src/operator/auth.ts.
 */
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import type { AuditLog } from "../audit/log.js";
import type { Db, Statement } from "../db/open.js";
import { transaction } from "../db/tx.js";

/** Propósito de las llaves que emiten y revocan invitaciones. */
export const OPERATOR_PURPOSE_INVITES = "invites";
/** Propósito de las llaves del registro del Pool de v2: territorios (y la baja de comercios). */
export const OPERATOR_PURPOSE_REGISTRY = "registry";
/** Propósito de las llaves que revocan credenciales de residente de v2. */
export const OPERATOR_PURPOSE_CREDENTIALS = "credentials";
/** Tope de llaves en `OPERATOR_KEYS`. */
export const OPERATOR_KEYS_MAX = 32;

export const OPERATOR_KEY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PURPOSE_RE = /^[a-z][a-z0-9_-]{0,31}$/;
/**
 * La forma de una clave secreta de Stellar, tenga o no bien su suma de control.
 * El id de una llave sale en los logs, en la auditoría y en las respuestas al
 * operador: una clave secreta pegada en el campo equivocado no puede acabar ahí.
 */
const SECRET_SHAPED_RE = /^S[A-Z2-7]{55}$/;

/** ¿Tiene la forma de una clave secreta de Stellar? No dice si es válida: basta con que lo parezca. */
export function looksLikeSecretKey(s: string): boolean {
  return SECRET_SHAPED_RE.test(s);
}

export type OperatorKeyStatus = "active" | "retired";

export interface OperatorKeyConfig {
  id: string;
  publicKey: string;
  purpose: string;
  status: OperatorKeyStatus;
}

export interface OperatorKey extends OperatorKeyConfig {
  firstSeenAt: number;
  retiredAt: number | null;
}

/** La configuración de llaves no es válida, o contradice lo que ya consta en la base. El relayer no arranca. */
export class OperatorKeysError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperatorKeysError";
  }
}

const keySchema = z.strictObject({
  id: z
    .string()
    .regex(OPERATOR_KEY_ID_RE, "id inválido: letras, dígitos, punto, guion y guion bajo; hasta 64 caracteres")
    .refine((s) => !looksLikeSecretKey(s), "id no puede tener la forma de una clave secreta (S…): es un nombre, y es público"),
  publicKey: z.string().refine((s) => StrKey.isValidEd25519PublicKey(s), "publicKey debe ser una clave pública de Stellar (G…)"),
  purpose: z.string().regex(PURPOSE_RE, "purpose inválido: minúsculas, dígitos, guion y guion bajo; hasta 32 caracteres"),
  status: z.enum(["active", "retired"], { error: "status debe ser 'active' o 'retired'" }),
});

/**
 * Lee `OPERATOR_KEYS`. Sin valor, o vacío, no hay llaves: las invitaciones
 * quedan apagadas. Lanza `OperatorKeysError` con un mensaje que no repite el
 * contenido de la variable.
 */
export function parseOperatorKeys(raw: string | undefined): OperatorKeyConfig[] {
  if (raw === undefined || raw.trim() === "") return [];
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new OperatorKeysError("OPERATOR_KEYS no es JSON válido: se espera un arreglo de { id, publicKey, purpose, status }.");
  }
  const parsed = z.array(keySchema).max(OPERATOR_KEYS_MAX, `como máximo ${OPERATOR_KEYS_MAX} llaves`).safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(raíz)"}: ${i.message}`);
    throw new OperatorKeysError(`OPERATOR_KEYS inválido: ${issues.join("; ")}`);
  }
  const ids = new Set<string>();
  const publicKeys = new Set<string>();
  for (const key of parsed.data) {
    if (ids.has(key.id)) throw new OperatorKeysError(`OPERATOR_KEYS repite el id "${key.id}".`);
    if (publicKeys.has(key.publicKey)) {
      throw new OperatorKeysError(`OPERATOR_KEYS repite una clave pública (en "${key.id}"): cada llave lleva la suya.`);
    }
    ids.add(key.id);
    publicKeys.add(key.publicKey);
  }
  return parsed.data;
}

interface KeyRow {
  key_id: string;
  public_key: string;
  purpose: string;
  status: OperatorKeyStatus;
  first_seen_at: number;
  retired_at: number | null;
}

function toKey(row: KeyRow): OperatorKey {
  return {
    id: row.key_id,
    publicKey: row.public_key,
    purpose: row.purpose,
    status: row.status,
    firstSeenAt: row.first_seen_at,
    retiredAt: row.retired_at,
  };
}

export interface KeySyncReport {
  added: string[];
  retired: string[];
}

export class OperatorKeys {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly audit: AuditLog;
  private readonly qAll: Statement<KeyRow>;
  private readonly qById: Statement<KeyRow>;
  private readonly qByPublicKey: Statement<KeyRow>;
  private readonly qInsert: Statement;
  private readonly qRetire: Statement;
  private readonly qActiveCount: Statement<{ n: number }>;
  private readonly qPurposeCount: Statement<{ n: number }>;
  private readonly qInsertNonce: Statement;
  private readonly qPurgeNonces: Statement;

  constructor(db: Db, opts: { audit: AuditLog; now?: (() => number) | undefined }) {
    this.db = db;
    this.audit = opts.audit;
    this.now = opts.now ?? Date.now;
    this.qAll = db.prepare<KeyRow>("SELECT * FROM operator_keys ORDER BY key_id");
    this.qById = db.prepare<KeyRow>("SELECT * FROM operator_keys WHERE key_id = ?");
    this.qByPublicKey = db.prepare<KeyRow>("SELECT * FROM operator_keys WHERE public_key = ?");
    this.qInsert = db.prepare(
      "INSERT INTO operator_keys (key_id, public_key, purpose, status, first_seen_at, retired_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    this.qRetire = db.prepare("UPDATE operator_keys SET status = 'retired', retired_at = ? WHERE key_id = ? AND status = 'active'");
    this.qActiveCount = db.prepare<{ n: number }>("SELECT count(*) AS n FROM operator_keys WHERE status = 'active' AND purpose = ?");
    this.qPurposeCount = db.prepare<{ n: number }>("SELECT count(*) AS n FROM operator_keys WHERE purpose = ?");
    this.qInsertNonce = db.prepare("INSERT INTO operator_nonces (key_id, nonce, seen_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
    this.qPurgeNonces = db.prepare("DELETE FROM operator_nonces WHERE seen_at <= ?");
  }

  get(id: string): OperatorKey | undefined {
    const row = this.qById.get([id]);
    return row === undefined ? undefined : toKey(row);
  }

  list(): OperatorKey[] {
    return this.qAll.all().map(toKey);
  }

  /** ¿Hay alguna llave activa con ese propósito? Sin ninguna, lo que depende de ellas está apagado. */
  hasActive(purpose: string): boolean {
    return (this.qActiveCount.get([purpose])?.n ?? 0) > 0;
  }

  /** ¿Consta alguna llave con ese propósito, activa o retirada? Si no, ese uso no se configuró nunca aquí. */
  hasAny(purpose: string): boolean {
    return (this.qPurposeCount.get([purpose])?.n ?? 0) > 0;
  }

  /**
   * Anota el nonce de una petición ya autenticada. `false` si esa llave ya lo
   * había usado: la petición es una repetición. Comprobar y anotar es una sola
   * sentencia.
   */
  rememberNonce(keyId: string, nonce: string, now: number): boolean {
    return this.qInsertNonce.run([keyId, nonce, now]).changes === 1;
  }

  /** Borra los nonces vistos hasta `before` (milisegundos Unix). Devuelve cuántos. */
  purgeNonces(before: number): number {
    return this.qPurgeNonces.run([before]).changes;
  }

  /**
   * Deja la tabla como dice la configuración. Todo o nada: si una sola llave
   * contradice lo que consta, lanza `OperatorKeysError` y no cambia nada.
   */
  sync(configured: readonly OperatorKeyConfig[]): KeySyncReport {
    const apply = (): KeySyncReport => {
      const now = this.now();
      const report: KeySyncReport = { added: [], retired: [] };
      const seen = new Set<string>();
      const retire = (id: string, reason: "config" | "absent"): void => {
        this.qRetire.run([now, id]);
        this.audit.append({ kind: "operator_key.retired", actor: "relayer", subject: `key:${id}`, detail: { reason } });
        report.retired.push(id);
      };

      for (const key of configured) {
        seen.add(key.id);
        const known = this.qById.get([key.id]);
        if (known === undefined) {
          const other = this.qByPublicKey.get([key.publicKey]);
          if (other !== undefined) {
            throw new OperatorKeysError(
              `La clave pública de la llave "${key.id}" ya consta con el id "${other.key_id}". Una clave pública no cambia de id.`,
            );
          }
          this.qInsert.run([key.id, key.publicKey, key.purpose, key.status, now, key.status === "retired" ? now : null]);
          this.audit.append({
            kind: "operator_key.added",
            actor: "relayer",
            subject: `key:${key.id}`,
            detail: { publicKey: key.publicKey, purpose: key.purpose, status: key.status },
          });
          report.added.push(key.id);
          continue;
        }
        if (known.public_key !== key.publicKey) {
          throw new OperatorKeysError(
            `La llave "${key.id}" ya consta con otra clave pública. Un id no cambia de clave: la llave nueva necesita un id nuevo.`,
          );
        }
        if (known.purpose !== key.purpose) {
          throw new OperatorKeysError(
            `La llave "${key.id}" ya consta con el propósito "${known.purpose}". Un id no cambia de propósito: usa una llave nueva.`,
          );
        }
        if (known.status === "retired" && key.status === "active") {
          throw new OperatorKeysError(
            `La llave "${key.id}" está retirada y no puede volver a activarse. Déjala como "retired" y añade una llave nueva con otro id.`,
          );
        }
        if (known.status === "active" && key.status === "retired") retire(key.id, "config");
      }

      // Lo que estaba activo y ya no aparece en la configuración queda retirado.
      for (const row of this.qAll.all()) {
        if (!seen.has(row.key_id) && row.status === "active") retire(row.key_id, "absent");
      }
      return report;
    };
    return this.db.inTransaction ? apply() : transaction(this.db, apply);
  }
}
