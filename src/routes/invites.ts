/**
 * POST /v1/invites/redeem → una credencial de residente a cambio de un código
 * de invitación. Cuerpo: `{ code, address }`. El territorio sale de la
 * invitación, no de la petición.
 *
 * El código es al portador: quien lo tiene elige la dirección que recibe la
 * credencial. Aquí no se comprueba que quien llama controle esa dirección.
 *
 * Pasos, en este orden:
 *  1. Forma y símbolo de control. Si falla, 400 `INVITE_MALFORMED` sin tocar la
 *     base: un error de tecleo no gasta nada.
 *  2. Límite de canjes rechazados por IP y hora. Los que salen bien no cuentan.
 *  3. Se busca por su hash. Según cómo esté: 404 `INVITE_NOT_FOUND`, 410
 *     `INVITE_REVOKED`, 410 `INVITE_EXPIRED`, 410 `INVITE_ISSUER_RETIRED`, 409
 *     `INVITE_ALREADY_REDEEMED` (lo canjeó otra dirección) o 409
 *     `INVITE_IN_USE` (otra dirección lo está canjeando; reintentable).
 *  4. El mismo código con la misma dirección de un canje en curso o terminado
 *     recibe el resultado de ese canje: el par (código, dirección) es su propia
 *     llave de idempotencia, y la cabecera `idempotency-key` no se lee.
 *  5. Lecturas previas (en el servicio), que rechazan sin gastar el código ni
 *     el cupo. Con el esquema 1: si la dirección ya es residente, 409
 *     `ALREADY_RESIDENT`. Con el esquema 2: si el territorio de la invitación
 *     no existe en el Pool, 404 `TERRITORY_NOT_FOUND`; si el relayer no es la
 *     autoridad que emite en ese territorio (tiene admin propio, o el operador
 *     de Governance ya no es la cuenta del relayer), 403
 *     `NOT_ISSUING_AUTHORITY`; y si la dirección ya tiene credencial, 409
 *     `ALREADY_RESIDENT` (src/stellar/reads.ts).
 *  6. En una sola transacción: cupo global del día, reserva del código con una
 *     sentencia condicional y registro de la tarea. Después, por la cola, la
 *     emisión: `mint_resident` con el esquema 1 e `issue_credential(cuenta del
 *     operador, dirección, territorio)` con el esquema 2.
 *  7. Cuando al canje le llega su turno y firma su sobre, antes de dejar
 *     constancia de él y de enviarlo, se relee la invitación: si la revocaron
 *     mientras esperaba (o se retiró la llave que la emitió), responde 410, el
 *     sobre se descarta y no sale nada a la red. Es el último momento en que
 *     se puede: desde ahí el sobre consta como firmado y puede estar en la
 *     red. Una vez firmado el sobre, el canje no se puede cortar.
 *  8. Si se aplica, el código queda canjeado con su transacción. Si falla de
 *     forma definitiva, vuelve a quedar libre (o revocado, si lo revocaron
 *     entretanto). Si no se pudo saber, sigue reservado hasta que quien opera
 *     cierre la tarea. Lo anota el almacén de invitaciones, suscrito al diario
 *     (src/invites/store.ts).
 *
 * Qué cuenta como canje rechazado (paso 2): todo rechazo de los pasos 3 y 7, es
 * decir, todo lo que se rechaza por el estado del CÓDIGO. No cuentan un código
 * mal formado (no dice nada de ningún código real), `ALREADY_RESIDENT` (el
 * problema es la dirección), `TERRITORY_NOT_FOUND` ni `NOT_ISSUING_AUTHORITY`
 * (el problema es el territorio o el relayer), ni un fallo de la red o de un
 * cupo. Si el canje no
 * se aplicó y la respuesta iba a ser «reintenta», pero entretanto revocaron el
 * código o se retiró su llave, lo que se responde, y se cuenta, es ese rechazo.
 *
 * El canje que se detiene en el paso 7 ya había consumido su unidad del cupo
 * del día al aceptarse (paso 6), y no se devuelve: como la de cualquier tarea
 * aceptada que termina sin aplicarse.
 *
 * El código no se guarda, no se escribe en ningún log y no sale de este
 * archivo: de aquí en adelante solo viaja su hash, y de la tarea se guardan el
 * id de la invitación y la dirección.
 *
 * Si este relayer no ha tenido nunca una llave de operador para invitaciones,
 * la ruta responde 404, como si no existiera. Eso se mira una vez, al montar la
 * ruta: las llaves solo cambian al arrancar.
 */
import type { FastifyInstance } from "fastify";
import { type RouteContext, rateLimited } from "../app.js";
import { RelayerError, isRelayerError } from "../errors.js";
import { hashInviteCode, normalizeInviteCode } from "../invites/code.js";
import { InviteRejected, REDEEM_JOB_KIND } from "../invites/store.js";
import { OPERATOR_PURPOSE_INVITES } from "../operator/keys.js";
import { parseBody, redeemInviteBody } from "../schemas.js";
import type { AttemptJournal, TaskDetails } from "../types.js";

export const INVITE_MALFORMED_MESSAGE =
  "El código de invitación no tiene la forma esperada: son 20 letras y números, en cuatro grupos de cinco. Revisa que esté completo y bien escrito.";

export function registerInviteRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { state, limits, service } = ctx;
  const invites = state.invites;
  /* Con v2 la credencial se emite con `issue_credential`; el esquema no cambia sin reiniciar. */
  const issuesV2Credential = ctx.config.deploymentsSchema === 2;
  /* ¿Consta alguna llave de operador para invitaciones, activa o retirada? Las
   * llaves solo cambian al arrancar (`OperatorKeys.sync`, antes de montar las
   * rutas), así que se pregunta aquí, una vez, y ninguna petición toca la base
   * para saberlo: un código mal formado se rechaza sin consultarla. */
  const everConfigured = state.operatorKeys.hasAny(OPERATOR_PURPOSE_INVITES);

  app.post("/v1/invites/redeem", async (req) => {
    if (!everConfigured) {
      throw new RelayerError("NOT_FOUND", "Ruta no encontrada.", { method: req.method });
    }
    const input = parseBody(redeemInviteBody, req.body);
    const { address } = input;

    const code = normalizeInviteCode(input.code);
    if (code === undefined) {
      invites.unaudited.malformed += 1;
      throw new RelayerError("INVITE_MALFORMED", INVITE_MALFORMED_MESSAGE);
    }

    const failures = limits.redeemFailuresPerIp(req.clientKey);
    const budget = failures.check();
    if (!budget.allowed) throw rateLimited(failures, budget.retryAfterMs);

    /* La invitación de ese código, desde que se encuentra, y la tarea de este
     * canje, desde que `relay` la registra (`onAccepted`, antes de entregar el
     * diario de sus intentos). */
    let inviteId: number | undefined;
    let jobId: number | undefined;

    /**
     * El diario de intentos del canje, con una comprobación más en `signed`,
     * la escritura anticipada: corre con el sobre recién firmado y antes de su
     * primer envío, y si lanza, el sobre no sale a la red. Ahí se relee la
     * invitación: si la revocaron mientras el canje esperaba su turno (o se
     * retiró su llave), el canje se rechaza sin registrar ni enviar nada. La
     * lectura y la escritura van en una sola unidad: una revocación entra
     * antes, y entonces no hay sobre, o después, y lo encuentra registrado.
     */
    const guarded = (attempts: AttemptJournal): AttemptJournal => ({
      signed: (a) =>
        state.atomic(() => {
          if (jobId === undefined) {
            throw new RelayerError("INTERNAL", "El canje no quedó registrado en el diario de tareas: no se firma.");
          }
          const halted = invites.haltReason(jobId);
          if (halted !== undefined) {
            /* El envío ya dejó dicho en el log que firmó ese sobre: que conste
             * también que no llegó a salir. */
            req.log.warn(
              { jobId, inviteId: halted.inviteId, txHash: a.hash, code: halted.code },
              "canje detenido antes de dejar constancia de su sobre: el sobre recién firmado se descarta y no se envía",
            );
            throw halted;
          }
          attempts.signed(a);
        }),
      settled: (hash, o) => attempts.settled(hash, o),
    });

    /**
     * El canje no se aplicó y la respuesta iba a ser «reintenta». Si entretanto
     * revocaron el código o se retiró la llave que lo emitió, reintentar no
     * lleva a nada: se responde lo que recibiría ese reintento. Mientras la
     * invitación siga reservada para esta dirección no se concluye nada (su
     * sobre todavía puede aplicarse), y cualquier otro cambio del código lo
     * dirá el reintento.
     */
    const staleRejection = (e: unknown): InviteRejected | undefined => {
      if (inviteId === undefined || !isRelayerError(e) || !e.retryable) return undefined;
      const current = invites.get(inviteId);
      const why = current === undefined ? undefined : invites.rejection(current, address);
      return why?.code === "INVITE_REVOKED" || why?.code === "INVITE_ISSUER_RETIRED" ? why : undefined;
    };

    try {
      const invite = invites.findByHash(hashInviteCode(code));
      if (invite === undefined) throw new InviteRejected("INVITE_NOT_FOUND", null);
      inviteId = invite.id;
      const why = invites.rejection(invite, address);
      if (why !== undefined) throw why;

      /* Ya la canjeó esta misma dirección: la invitación guarda el resultado, y
       * responde por él aunque su tarea ya se haya borrado del diario. */
      if (invite.status === "redeemed") {
        return { ok: true, txHash: invite.txHash, ledger: invite.ledger, territoryId: invite.territoryId };
      }

      /* Libre, o reservada por esta misma dirección. En el segundo caso `relay`
       * encuentra la tarea por su llave y responde por ella sin ejecutar nada.
       * La carga lleva el Governance al que va la emisión: el canje lo anota al
       * aplicarse, y `audit reconcile` solo cuenta los de su Governance. */
      const result = await ctx.relay(req, {
        scope: REDEEM_JOB_KIND,
        idempotencyKey: `${invite.id}:${address}`,
        payload: { inviteId: invite.id, address, contract: ctx.config.contracts.governance },
        limits: [limits.mintDaily()],
        onAccepted: (accepted) => {
          invites.reserve(invite.id, accepted, address, req.id);
          jobId = accepted;
        },
        run: (hooks) => {
          const guardedHooks = {
            afterPreflight: (task?: TaskDetails) => {
              const attempts = hooks.afterPreflight?.(task);
              return typeof attempts === "object" ? guarded(attempts) : attempts;
            },
          };
          return issuesV2Credential
            ? service.issueCredential({ address, territoryId: invite.territoryId }, guardedHooks)
            : service.mintResident({ address, barrioId: invite.territoryId }, guardedHooks);
        },
      });
      return { ok: true, txHash: result.txHash, ledger: result.ledger, territoryId: invite.territoryId };
    } catch (e) {
      const rejected = e instanceof InviteRejected ? e : staleRejection(e);
      if (rejected === undefined) throw e;
      /* Fuera de la unidad que se deshizo al rechazar: esto sí queda. */
      state.atomic(() => {
        failures.consume();
        invites.noteRejection(rejected, req.id);
      });
      throw rejected;
    }
  });
}
