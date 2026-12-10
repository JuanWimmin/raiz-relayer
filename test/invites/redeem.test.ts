/**
 * POST /v1/invites/redeem de punta a punta: la app y el servicio REALES sobre
 * una base en disco y una red de mentira que recuerda a quién le emitió su
 * credencial (helpers/chain.ts). Así "hubo una sola emisión" se le pregunta a
 * la red, no al relayer.
 *
 * El operador no aparece aquí: los códigos se emiten directamente en el almacén
 * (helpers/operator.ts). Sus rutas se prueban en test/invites/operatorRoutes.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LightMyRequestResponse } from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { createBackup } from "../../src/db/backup.js";
import { INVITE_ALPHABET, formatInviteCode, generateInviteCode, hashInviteCode } from "../../src/invites/code.js";
import type { Logger } from "../../src/logger.js";
import { INVITE_MALFORMED_MESSAGE } from "../../src/routes/invites.js";
import { INVITE_REQUIRED_MESSAGE } from "../../src/routes/mintResident.js";
import { BARRIO, captureLogs, freshAddr, fromIp, testConfig } from "../helpers/app.js";
import type { FakeChain } from "../helpers/chain.js";
import { KEY_ID, OPERATOR_ENV, issueCodes, operatorKey } from "../helpers/operator.js";
import { CLIENT, type ErrorBody, type Relayer, advance, bootRelayer, drive, fakeNetwork, flush, redeem } from "../helpers/relayer.js";
import { tmpDir } from "../helpers/tmp.js";

const OTHER_BARRIO = "22".repeat(32);
const HOUR = 3_600_000;
const IP_B = fromIp("203.0.113.11");

interface Scene {
  chain: FakeChain;
  config: Config;
  dir: string;
  file: string;
  relayer: Relayer;
}

/** Una red nueva y un relayer con la llave de prueba del operador activa. */
async function scene(env: Record<string, string> = {}, logger?: Logger): Promise<Scene> {
  const chain = fakeNetwork();
  const dir = tmpDir();
  const file = join(dir, "relayer.db");
  const config = testConfig({ ...OPERATOR_ENV, ...env });
  const relayer = await bootRelayer(file, chain, logger === undefined ? { config } : { config, logger });
  return { chain, config, dir, file, relayer };
}

const errorOf = (res: LightMyRequestResponse): ErrorBody["error"] => (res.json() as ErrorBody).error;
/** Canjes rechazados que lleva contados la IP (todas las IP juntas). */
const failuresCounted = (relayer: Relayer): number =>
  relayer.db.prepare<{ used: number | null }>("SELECT sum(count) AS used FROM quota_windows WHERE bucket = 'redeem:ip-fail'").get()?.used ?? 0;
const mintQuotaUsed = (relayer: Relayer): number =>
  relayer.db.prepare<{ used: number | null }>("SELECT sum(count) AS used FROM quota_windows WHERE bucket = 'mint:day'").get()?.used ?? 0;
const auditKinds = (relayer: Relayer): string[] => relayer.state.audit.tail(1_000).map((event) => event.kind);
const health = async (relayer: Relayer): Promise<Record<string, unknown>> =>
  (await relayer.app.inject({ method: "GET", url: "/v1/health" })).json() as Record<string, unknown>;
/** El mismo código con el último símbolo cambiado: bien formado salvo por el control. */
const withWrongCheck = (code: string): string => {
  const next = INVITE_ALPHABET.charAt((INVITE_ALPHABET.indexOf(code.charAt(code.length - 1)) + 1) % INVITE_ALPHABET.length);
  return `${code.slice(0, -1)}${next}`;
};

describe("canje de una invitación", () => {
  it("[TM-INV-01] un canje emite la credencial en el territorio de la invitación; quien repite recibe lo mismo, otra dirección es rechazada, y hubo una sola emisión", async () => {
    const { chain, config, relayer } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1, { territoryId: OTHER_BARRIO });
    const address = freshAddr();

    // La persona lo teclea como lo ve en su papel: en grupos, y en minúsculas.
    const res = await drive(redeem(relayer, formatInviteCode(code).toLowerCase(), address));
    expect(res.statusCode).toBe(200);
    // El territorio lo pone la invitación: la petición no lo trae.
    expect(chain.minted).toEqual([{ address, territoryId: OTHER_BARRIO, hash: expect.any(String) as string }]);
    const hash = chain.minted[0]?.hash ?? "";
    const ledger = chain.get(hash)?.ledger;
    expect(res.json()).toEqual({ ok: true, txHash: hash, ledger, territoryId: OTHER_BARRIO });
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "redeemed", residentAddress: address, txHash: hash, ledger });

    // La tarea del diario guarda la invitación, la dirección y el Governance al que va la emisión
    // (con el esquema 1, el de v1). Nada más.
    expect(relayer.jobs()).toMatchObject([
      {
        kind: "redeem-invite",
        scope: "redeem-invite",
        state: "succeeded",
        idempotencyKey: `${id}:${address}`,
        payload: JSON.stringify({ input: { address, contract: config.contracts.governance, inviteId: id } }),
      },
    ]);

    // La misma dirección repite (se le perdió la respuesta): recibe lo mismo, sin tocar la red.
    const networkCalls = [chain.simulations, chain.sendAttempts.length, chain.accountReads];
    const again = await drive(redeem(relayer, code, address));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(res.json());
    expect([chain.simulations, chain.sendAttempts.length, chain.accountReads]).toEqual(networkCalls);

    // Otra dirección con el mismo código.
    const other = await drive(redeem(relayer, code, freshAddr()));
    expect(other.statusCode).toBe(409);
    expect(other.json()).toEqual({
      ok: false,
      error: {
        code: "INVITE_ALREADY_REDEEMED",
        message: "Este código de invitación ya fue canjeado por otra dirección.",
        retryable: false,
      },
    });

    expect(chain.minted).toHaveLength(1);
    expect(chain.violations).toEqual([]);
    expect(relayer.jobs()).toHaveLength(1);
    expect(mintQuotaUsed(relayer)).toBe(1);
    expect(auditKinds(relayer)).toEqual(["operator_key.added", "invites.issued", "invite.reserved", "invite.redeemed", "invite.rejected"]);
    expect(relayer.state.audit.verify()).toMatchObject({ ok: true, count: 5 });
  });

  it("[TM-INV-02] un código revocado se rechaza: 410 INVITE_REVOKED, y no se emite nada", async () => {
    const { chain, relayer } = await scene();
    const { codes, ids } = issueCodes(relayer.state, 2);
    relayer.state.invites.revoke({ ids: [ids[0] as number] }, { keyId: KEY_ID });

    const res = await drive(redeem(relayer, codes[0] as string, freshAddr()));
    expect(res.statusCode).toBe(410);
    expect(res.json()).toEqual({
      ok: false,
      error: {
        code: "INVITE_REVOKED",
        message: "Este código de invitación fue revocado. Pide uno nuevo a quien te lo dio.",
        retryable: false,
      },
    });
    expect(chain.simulations).toBe(0);
    expect(relayer.jobs()).toEqual([]);
    expect(auditKinds(relayer).at(-1)).toBe("invite.rejected");
    // El otro código del lote sigue valiendo.
    expect((await drive(redeem(relayer, codes[1] as string, freshAddr()))).statusCode).toBe(200);
    expect(chain.minted).toHaveLength(1);
  });

  it("[TM-INV-03] un código vencido se rechaza: 410 INVITE_EXPIRED, justo desde su vencimiento", async () => {
    const { chain, relayer } = await scene();
    const {
      codes: [code],
    } = issueCodes(relayer.state, 1, { expiresInMs: 10 * 60_000 });
    const expiresAt = Date.now() + 10 * 60_000;

    vi.setSystemTime(expiresAt);
    const res = await drive(redeem(relayer, code, freshAddr()));
    expect(res.statusCode).toBe(410);
    expect(errorOf(res)).toEqual({
      code: "INVITE_EXPIRED",
      message: "Este código de invitación venció. Pide uno nuevo a quien te lo dio.",
      retryable: false,
    });
    expect(chain.simulations).toBe(0);
    expect(chain.minted).toEqual([]);
    expect(relayer.jobs()).toEqual([]);
  });

  it("[TM-INV-04] un código mal formado se rechaza con 400 sin buscarlo en la base: no gasta intentos ni deja rastro", async () => {
    const { chain, relayer } = await scene();
    const {
      codes: [code, spare],
    } = issueCodes(relayer.state, 2);
    const lookup = vi.spyOn(relayer.state.invites, "findByHash");
    const eventsBefore = relayer.state.audit.head();

    const malformed = [
      code.slice(0, -1), // le falta un símbolo
      `${code}0`, // le sobra uno
      withWrongCheck(code), // el símbolo de control no cuadra: un error de tecleo
      `U${code.slice(1)}`, // la U no está en el alfabeto
      `${code.slice(0, 10)}!${code.slice(11)}`,
      "",
      "     ",
      "0".repeat(65),
      `${formatInviteCode(code)}${" ".repeat(60)}`, // bien escrito, pero más largo de lo que se acepta tecleado
    ];
    for (const typed of malformed) {
      const res = await drive(redeem(relayer, typed, freshAddr()));
      expect(res.statusCode, JSON.stringify(typed)).toBe(400);
      expect(res.json()).toEqual({ ok: false, error: { code: "INVITE_MALFORMED", message: INVITE_MALFORMED_MESSAGE, retryable: false } });
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(failuresCounted(relayer)).toBe(0);
    expect(relayer.state.audit.head()).toEqual(eventsBefore);
    expect(chain.simulations).toBe(0);
    expect(relayer.jobs()).toEqual([]);
    expect((await health(relayer))["invites"]).toMatchObject({ rejected: { malformed: malformed.length, unknown: 0 } });

    // Un cuerpo que no tiene la forma pedida es un 400 de validación, y tampoco llega a la base.
    for (const body of [{ code: 123, address: freshAddr() }, { code }, { address: freshAddr() }, { code, address: "hola" }, {}]) {
      const res = await relayer.app.inject({ method: "POST", url: "/v1/invites/redeem", headers: CLIENT, payload: body });
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(errorOf(res).code).toBe("VALIDATION_ERROR");
    }
    expect(lookup).not.toHaveBeenCalled();

    // Equivocarse al teclear más veces que el límite de canjes rechazados no bloquea: el código bueno entra.
    expect(malformed.length + 5).toBeGreaterThanOrEqual(10);
    for (let i = 0; i < 5; i += 1) expect((await drive(redeem(relayer, withWrongCheck(spare), freshAddr()))).statusCode).toBe(400);
    expect((await drive(redeem(relayer, code, freshAddr()))).statusCode).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("[TM-INV-05] un código bien formado que nadie emitió se rechaza: 404 INVITE_NOT_FOUND. Cuenta como intento, y no deja evento", async () => {
    const { chain, relayer } = await scene();
    issueCodes(relayer.state, 1);
    const eventsBefore = relayer.state.audit.head();

    const res = await drive(redeem(relayer, generateInviteCode(), freshAddr()));
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      ok: false,
      error: { code: "INVITE_NOT_FOUND", message: "Ese código de invitación no existe. Revisa que esté bien escrito.", retryable: false },
    });
    expect(failuresCounted(relayer)).toBe(1);
    // Desde fuera no se puede inflar la auditoría probando códigos: solo se cuentan.
    expect(relayer.state.audit.head()).toEqual(eventsBefore);
    expect((await health(relayer))["invites"]).toMatchObject({ rejected: { malformed: 0, unknown: 1 } });
    expect(chain.simulations).toBe(0);
    expect(relayer.jobs()).toEqual([]);
  });

  it("[TM-INV-06] dos direcciones canjean a la vez el mismo código: exactamente una emisión, y la otra recibe un 409 reintentable", async () => {
    const { chain, relayer } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1);
    const a = freshAddr();
    const b = freshAddr();

    const [first, second] = await drive(Promise.all([redeem(relayer, code, a), redeem(relayer, code, b)]));
    const [won, lost] = first.statusCode === 200 ? [first, second] : [second, first];
    expect([won.statusCode, lost.statusCode]).toEqual([200, 409]);
    expect(errorOf(lost)).toMatchObject({ code: "INVITE_IN_USE", retryable: true });

    expect(chain.minted).toHaveLength(1);
    const winner = chain.minted[0]?.address;
    expect([a, b]).toContain(winner);
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "redeemed", residentAddress: winner });
    // De la que perdió no quedó ni tarea ni cupo: su unidad se deshizo entera.
    expect(relayer.jobs()).toMatchObject([{ state: "succeeded" }]);
    expect(mintQuotaUsed(relayer)).toBe(1);
    expect(failuresCounted(relayer)).toBe(1);
    expect(chain.violations).toEqual([]);

    // Cuando reintenta, el código ya es de otra dirección.
    const loser = winner === a ? b : a;
    const retry = await drive(redeem(relayer, code, loser));
    expect(retry.statusCode).toBe(409);
    expect(errorOf(retry).code).toBe("INVITE_ALREADY_REDEEMED");
    expect(chain.minted).toHaveLength(1);
  });

  it("[TM-INV-06] la carrera de verdad: las dos direcciones ven el código libre antes de que ninguna lo reserve, y aun así se emite una sola credencial", async () => {
    // En los otros tests la segunda petición ya encuentra el código reservado cuando lo mira. Aquí no:
    // las dos pasan esa comprobación, y lo único que separa a la segunda de una doble emisión es la reserva.
    const { chain, relayer } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1);
    const slow = freshAddr();
    const fast = freshAddr();

    // La primera ve el código libre y su lectura previa se queda esperando al RPC.
    chain.freezeAt = "getAccount";
    const slowRes = redeem(relayer, code, slow);
    await flush();
    expect(chain.frozen).toBe(true);
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "issued", residentAddress: null });

    // La segunda también lo ve libre, lo reserva y firma; su sobre se queda sin salir.
    chain.freezeAt = "send:before";
    const fastRes = redeem(relayer, code, fast);
    await flush();
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "reserved", residentAddress: fast });
    expect(relayer.jobs()).toHaveLength(1);

    // El RPC contesta a las dos. La primera sigue donde estaba: después de haber visto el código libre.
    chain.release();
    const [late, won] = await drive(Promise.all([slowRes, fastRes]));
    expect(won.statusCode).toBe(200);
    expect(late.statusCode).toBe(409);
    expect(errorOf(late)).toMatchObject({ code: "INVITE_IN_USE", retryable: true });

    expect(chain.minted.map((mint) => mint.address)).toEqual([fast]);
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "redeemed", residentAddress: fast });
    // De la que llegó tarde no quedó tarea ni cupo de credenciales: su unidad se deshizo entera.
    expect(relayer.jobs()).toMatchObject([{ state: "succeeded" }]);
    expect(mintQuotaUsed(relayer)).toBe(1);
    expect(failuresCounted(relayer)).toBe(1);
    expect(chain.violations).toEqual([]);
  });

  it("[TM-INV-06] diez peticiones a la vez con el mismo código, de cinco direcciones: una emisión", async () => {
    const { chain, relayer } = await scene({ REDEEM_FAILURES_PER_IP_PER_HOUR: "100" });
    const {
      codes: [code],
    } = issueCodes(relayer.state, 1);
    const addresses = Array.from({ length: 5 }, () => freshAddr());

    const responses = await drive(Promise.all([...addresses, ...addresses].map((address) => redeem(relayer, code, address))));
    const ok = responses.filter((res) => res.statusCode === 200);
    // La dirección que ganó mandó dos peticiones, y las dos reciben el mismo resultado.
    expect(ok).toHaveLength(2);
    expect(ok[0]?.json()).toEqual(ok[1]?.json());
    for (const res of responses.filter((r) => r.statusCode !== 200)) {
      expect(res.statusCode).toBe(409);
      expect(errorOf(res).code).toBe("INVITE_IN_USE");
    }
    expect(chain.minted).toHaveLength(1);
    expect(chain.applied()).toHaveLength(1);
    expect(relayer.jobs()).toMatchObject([{ state: "succeeded" }]);
    expect(mintQuotaUsed(relayer)).toBe(1);
    expect(chain.violations).toEqual([]);
  });

  it("[TM-INV-06] la misma dirección canjea dos códigos a la vez: recibe una sola credencial y el otro código queda libre", async () => {
    const { chain, relayer } = await scene();
    const { codes, ids } = issueCodes(relayer.state, 2);
    const address = freshAddr();

    const responses = await drive(Promise.all(codes.map((code) => redeem(relayer, code, address))));
    expect(responses.map((res) => res.statusCode).sort()).toEqual([200, 409]);
    const failed = responses.find((res) => res.statusCode === 409);
    expect(failed && errorOf(failed).code).toBe("ALREADY_RESIDENT");

    expect(chain.minted).toHaveLength(1);
    expect(ids.map((id) => relayer.state.invites.get(id)?.status).sort()).toEqual(["issued", "redeemed"]);
    // El código que no se gastó sirve para otra persona.
    const unused = codes[ids.findIndex((id) => relayer.state.invites.get(id)?.status === "issued")] as string;
    expect((await drive(redeem(relayer, unused, freshAddr()))).statusCode).toBe(200);
    expect(chain.minted).toHaveLength(2);
    expect(auditKinds(relayer)).toContain("invite.released");
  });

  it("[TM-INV-07] tras N canjes rechazados desde una IP responde 429 con Retry-After; los canjes que salen bien no gastan ese cupo", async () => {
    const { chain, relayer } = await scene({ REDEEM_FAILURES_PER_IP_PER_HOUR: "3" });
    const { codes, ids } = issueCodes(relayer.state, 6);
    const use = (i: number, headers = CLIENT): Promise<LightMyRequestResponse> => drive(redeem(relayer, codes[i] as string, freshAddr(), headers));

    // Una jornada de inscripción detrás de una sola red: más canjes buenos que el límite, y ninguno cuenta.
    for (let i = 0; i < 4; i += 1) expect((await use(i)).statusCode).toBe(200);
    expect(failuresCounted(relayer)).toBe(0);

    // Tres rechazos: un código que no existe, uno ya canjeado por otra dirección y otro que no existe.
    expect((await drive(redeem(relayer, generateInviteCode(), freshAddr()))).statusCode).toBe(404);
    expect((await use(0)).statusCode).toBe(409);
    expect((await drive(redeem(relayer, generateInviteCode(), freshAddr()))).statusCode).toBe(404);
    expect(failuresCounted(relayer)).toBe(3);

    // El cuarto intento ya no se mira, ni siquiera con un código bueno.
    const lookup = vi.spyOn(relayer.state.invites, "findByHash");
    const blocked = await use(4);
    expect(blocked.statusCode).toBe(429);
    const error = errorOf(blocked);
    expect(error).toMatchObject({ code: "RATE_LIMITED", retryable: true, details: { limit: "canjes rechazados desde esta red/IP" } });
    const retryAfter = Number(error.details?.["retryAfterSeconds"]);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(3_600);
    expect(blocked.headers["retry-after"]).toBe(String(retryAfter));
    expect(error.message).toBe(`Cupo agotado (canjes rechazados desde esta red/IP). Reintenta en ${retryAfter} s.`);
    expect((await drive(redeem(relayer, generateInviteCode(), freshAddr()))).statusCode).toBe(429);
    expect(lookup).not.toHaveBeenCalled();
    // Los 429 no suman: el cupo no pasa de su tope, y el código bueno sigue libre.
    expect(failuresCounted(relayer)).toBe(3);
    expect(relayer.state.invites.get(ids[4] as number)?.status).toBe("issued");

    // Otra red no nota nada.
    expect((await use(4, IP_B)).statusCode).toBe(200);
    // Y la primera vuelve a poder una hora después de su primer rechazo, que es lo que anunció Retry-After.
    const window = relayer.db
      .prepare<{ window_start: number; window_end: number }>("SELECT window_start, window_end FROM quota_windows WHERE bucket = 'redeem:ip-fail'")
      .get();
    expect((window?.window_end ?? 0) - (window?.window_start ?? 0)).toBe(HOUR);
    vi.setSystemTime((window?.window_end ?? 0) - 10_000);
    expect((await use(5)).statusCode).toBe(429);
    vi.setSystemTime(window?.window_end ?? 0);
    expect((await use(5)).statusCode).toBe(200);
    expect(chain.minted).toHaveLength(6);
  });

  it("[TM-INV-07] qué cuenta como canje rechazado: todo rechazo por el estado del código, y nada más", async () => {
    const { chain, relayer } = await scene({ REDEEM_FAILURES_PER_IP_PER_HOUR: "50", RATE_MINT_DAILY: "2" });
    const { codes, ids } = issueCodes(relayer.state, 4);
    const {
      codes: [expired],
    } = issueCodes(relayer.state, 1, { expiresInMs: 10 * 60_000 });
    const {
      codes: [retiredCode],
    } = (() => {
      relayer.state.operatorKeys.sync([operatorKey(), operatorKey({ id: "op-vieja", publicKey: freshAddr() })]);
      return issueCodes(relayer.state, 1, { issuerKeyId: "op-vieja" });
    })();
    const resident = freshAddr();
    const counted: Array<[string, number]> = [];
    const attempt = async (what: string, code: string, address: string, status: number, errorCode: string): Promise<void> => {
      const res = await drive(redeem(relayer, code, address));
      expect(res.statusCode, what).toBe(status);
      if (status !== 200) expect(errorOf(res).code, what).toBe(errorCode);
      counted.push([what, failuresCounted(relayer)]);
    };

    await attempt("canje bueno", codes[0] as string, resident, 200, "");
    await attempt("la dirección ya es residente", codes[1] as string, resident, 409, "ALREADY_RESIDENT");
    await attempt("mal formado", withWrongCheck(codes[1] as string), freshAddr(), 400, "INVITE_MALFORMED");
    await attempt("no existe", generateInviteCode(), freshAddr(), 404, "INVITE_NOT_FOUND");
    await attempt("ya canjeado por otra dirección", codes[0] as string, freshAddr(), 409, "INVITE_ALREADY_REDEEMED");
    relayer.state.invites.revoke({ ids: [ids[2] as number] }, { keyId: KEY_ID });
    await attempt("revocado", codes[2] as string, freshAddr(), 410, "INVITE_REVOKED");
    relayer.state.operatorKeys.sync([operatorKey(), operatorKey({ id: "op-vieja", publicKey: relayer.state.operatorKeys.get("op-vieja")?.publicKey ?? "", status: "retired" })]);
    await attempt("de una llave retirada", retiredCode, freshAddr(), 410, "INVITE_ISSUER_RETIRED");
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await attempt("vencido", expired, freshAddr(), 410, "INVITE_EXPIRED");
    await attempt("canje bueno (el segundo del día)", codes[1] as string, freshAddr(), 200, "");
    await attempt("cupo del día agotado", codes[3] as string, freshAddr(), 429, "RATE_LIMITED");

    expect(counted).toEqual([
      ["canje bueno", 0],
      ["la dirección ya es residente", 0],
      ["mal formado", 0],
      ["no existe", 1],
      ["ya canjeado por otra dirección", 2],
      ["revocado", 3],
      ["de una llave retirada", 4],
      ["vencido", 5],
      ["canje bueno (el segundo del día)", 5],
      ["cupo del día agotado", 5],
    ]);
    expect(chain.minted).toHaveLength(2);
    // El código que topó con el cupo del día no se gastó.
    expect(relayer.state.invites.get(ids[3] as number)?.status).toBe("issued");
  });

  it("[TM-INV-08] cada paso de un canje deja su evento en la cadena de auditoría: reserva, canje, liberación y rechazo", async () => {
    const { chain, config, relayer } = await scene();
    const { codes, ids, batchId } = issueCodes(relayer.state, 2);
    const first = freshAddr();
    const second = freshAddr();

    expect((await drive(redeem(relayer, codes[0], first))).statusCode).toBe(200);
    expect((await drive(redeem(relayer, codes[0], second))).statusCode).toBe(409);
    // Un canje que pasa la lectura previa y ya no pasa en el envío: reserva y liberación.
    chain.onSimulate = (n) => {
      if (n === chain.simulations && chain.simulations % 2 === 0) chain.residents.add(second);
    };
    expect((await drive(redeem(relayer, codes[1], second))).statusCode).toBe(409);
    chain.onSimulate = undefined;

    const hash = chain.minted[0]?.hash ?? "";
    const events = relayer.state.audit.tail(100).map(({ kind, actor, subject, detail }) => ({ kind, actor, subject, detail }));
    expect(events).toEqual([
      { kind: "operator_key.added", actor: "relayer", subject: `key:${KEY_ID}`, detail: expect.any(Object) as object },
      {
        kind: "invites.issued",
        actor: `operator:${KEY_ID}`,
        subject: `batch:${batchId}`,
        detail: { count: 2, territoryId: BARRIO, expiresAt: expect.any(Number) as number, firstId: ids[0], lastId: ids[1] },
      },
      { kind: "invite.reserved", actor: "client", subject: `invite:${ids[0]}`, detail: { jobId: 1 } },
      {
        kind: "invite.redeemed",
        actor: "relayer",
        subject: `invite:${ids[0]}`,
        detail: { jobId: 1, address: first, txHash: hash, ledger: chain.get(hash)?.ledger, contract: config.contracts.governance },
      },
      // El rechazo no guarda la dirección que lo intentó.
      { kind: "invite.rejected", actor: "client", subject: `invite:${ids[0]}`, detail: { reason: "INVITE_ALREADY_REDEEMED" } },
      { kind: "invite.reserved", actor: "client", subject: `invite:${ids[1]}`, detail: { jobId: 2 } },
      { kind: "invite.released", actor: "relayer", subject: `invite:${ids[1]}`, detail: { jobId: 2, reason: "ALREADY_RESIDENT", to: "issued" } },
    ]);
    // Los eventos de una petición llevan su id, para cruzarlos con los logs.
    const withRequest = relayer.state.audit.tail(100).filter((event) => event.actor === "client");
    for (const event of withRequest) expect(event.requestId).toMatch(/\S/);

    const verification = relayer.state.audit.verify();
    expect(verification).toEqual({ ok: true, count: 7, head: relayer.state.audit.head().head });
    expect((await health(relayer))["audit"]).toEqual({ count: 7, head: relayer.state.audit.head().head });
  });

  it("[TM-INV-10] los códigos emitidos con una llave retirada se rechazan: 410 INVITE_ISSUER_RETIRED; lo ya canjeado sigue respondiendo", async () => {
    const { chain, relayer } = await scene();
    const { codes } = issueCodes(relayer.state, 2);
    const holder = freshAddr();
    const before = await drive(redeem(relayer, codes[0], holder));
    expect(before.statusCode).toBe(200);

    // Quien opera retira la llave en la configuración y reinicia: aquí, el mismo paso que da el arranque.
    expect(relayer.state.operatorKeys.sync([operatorKey({ status: "retired" })])).toMatchObject({ retired: [KEY_ID] });
    expect((await health(relayer))["invites"]).toMatchObject({ enabled: false });

    const res = await drive(redeem(relayer, codes[1], freshAddr()));
    expect(res.statusCode).toBe(410);
    expect(res.json()).toEqual({
      ok: false,
      error: {
        code: "INVITE_ISSUER_RETIRED",
        message: "Este código de invitación ya no es válido: se retiró la llave con la que se emitió. Pide uno nuevo a quien te lo dio.",
        retryable: false,
      },
    });
    expect(chain.minted).toHaveLength(1);
    // Quien ya canjeó sigue recibiendo su resultado, y otra dirección, su 409.
    expect((await drive(redeem(relayer, codes[0], holder))).json()).toEqual(before.json());
    expect(errorOf(await drive(redeem(relayer, codes[0], freshAddr()))).code).toBe("INVITE_ALREADY_REDEEMED");
  });

  it("[TM-INV-11] el endpoint anónimo ya no emite credenciales, con llaves de operador o sin ellas; y sin llaves el canje responde 404", async () => {
    const chain = fakeNetwork();
    const dir = tmpDir();
    const address = freshAddr();
    const mint = (relayer: Relayer): Promise<LightMyRequestResponse> =>
      relayer.app.inject({ method: "POST", url: "/v1/mint-resident", headers: CLIENT, payload: { address, barrioId: BARRIO } });
    const closed = { ok: false, error: { code: "INVITE_REQUIRED", message: INVITE_REQUIRED_MESSAGE, retryable: false } };

    // Sin llaves: como la 0.3.1 recién actualizada, antes de configurar nada.
    const bare = await bootRelayer(join(dir, "sin-llaves.db"), chain, { config: testConfig() });
    const res = await mint(bare);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual(closed);
    // El canje no existe: responde lo mismo que cualquier ruta que no existe.
    const redeemed = await drive(redeem(bare, generateInviteCode(), address));
    const unknownRoute = await bare.app.inject({ method: "POST", url: "/v1/no-existe", headers: CLIENT, payload: {} });
    expect(redeemed.statusCode).toBe(404);
    expect(redeemed.json()).toEqual(unknownRoute.json());
    expect(redeemed.json()).toEqual({ ok: false, error: { code: "NOT_FOUND", message: "Ruta no encontrada.", retryable: false, details: { method: "POST" } } });
    expect(await health(bare)).toMatchObject({ invites: { enabled: false, rejected: { malformed: 0, unknown: 0 } } });

    // No hay configuración que reabra la acuñación anónima.
    for (const env of [{ OPERATOR_KEYS: "[]" }, { MINT_PER_IP_DAILY: "50" }, { RATE_MINT_DAILY: "1000" }, OPERATOR_ENV]) {
      const relayer = await bootRelayer(join(dir, `variante-${Object.keys(env).join("-")}.db`), chain, { config: testConfig(env) });
      const again = await mint(relayer);
      expect(again.statusCode, JSON.stringify(env)).toBe(403);
      expect(again.json()).toEqual(closed);
    }

    // Con la llave retirada tampoco.
    const retired = await bootRelayer(join(dir, "retirada.db"), chain, { config: testConfig(OPERATOR_ENV) });
    retired.state.operatorKeys.sync([operatorKey({ status: "retired" })]);
    expect((await mint(retired)).statusCode).toBe(403);

    // En ningún caso llegó nada a la red ni quedó tarea ni cupo gastado.
    await flush();
    expect(chain.simulations).toBe(0);
    expect(chain.seen()).toEqual([]);
    expect(chain.minted).toEqual([]);
    expect(bare.jobs()).toEqual([]);
    expect(mintQuotaUsed(bare)).toBe(0);
  });

  it("la dirección ya es residente: 409 ALREADY_RESIDENT antes de reservar nada. El código no se gasta ni cuenta como canje rechazado", async () => {
    const { chain, relayer } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1);
    const resident = freshAddr();
    chain.residents.add(resident);

    const res = await drive(redeem(relayer, code, resident));
    expect(res.statusCode).toBe(409);
    expect(errorOf(res)).toMatchObject({ code: "ALREADY_RESIDENT", retryable: false, details: { contract: "governance", contractCode: 5 } });
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "issued", jobId: null, residentAddress: null });
    expect(relayer.jobs()).toEqual([]);
    expect(mintQuotaUsed(relayer)).toBe(0);
    expect(failuresCounted(relayer)).toBe(0);
    expect(chain.seen()).toEqual([]);
    expect(auditKinds(relayer)).toEqual(["operator_key.added", "invites.issued"]);

    // El mismo código sirve para quien todavía no tiene credencial.
    expect((await drive(redeem(relayer, code, freshAddr()))).statusCode).toBe(200);
  });

  it("la lectura previa pasa y el envío ya no (la dirección obtuvo su credencial entre medias): no se emite nada y el código queda libre", async () => {
    const { chain, relayer } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1);
    const address = freshAddr();
    // La primera simulación es la lectura previa; la segunda, la del envío.
    chain.onSimulate = (n) => {
      if (n === 2) chain.residents.add(address);
    };

    const res = await drive(redeem(relayer, code, address));
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).code).toBe("ALREADY_RESIDENT");
    expect(chain.simulations).toBe(2);
    expect(chain.seen()).toEqual([]);
    expect(relayer.jobs()).toMatchObject([{ kind: "redeem-invite", state: "failed", idempotencyKey: null }]);
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "issued", jobId: null, residentAddress: null });
    // No fue un rechazo del código.
    expect(failuresCounted(relayer)).toBe(0);

    const other = freshAddr();
    expect((await drive(redeem(relayer, code, other))).statusCode).toBe(200);
    expect(chain.minted).toMatchObject([{ address: other }]);
  });

  it("el cupo es el global del día (RATE_MINT_DAILY), sin cupo diario por IP: agotado responde 429 y el código no se gasta", async () => {
    const { chain, relayer } = await scene({ RATE_MINT_DAILY: "2" });
    const { codes, ids } = issueCodes(relayer.state, 3, { expiresInMs: 3 * 24 * HOUR });

    // Los dos primeros desde la misma red.
    expect((await drive(redeem(relayer, codes[0], freshAddr()))).statusCode).toBe(200);
    expect((await drive(redeem(relayer, codes[1], freshAddr()))).statusCode).toBe(200);
    const blocked = await drive(redeem(relayer, codes[2], freshAddr(), IP_B));
    expect(blocked.statusCode).toBe(429);
    expect(errorOf(blocked)).toMatchObject({ code: "RATE_LIMITED", details: { limit: "credenciales de residente diarias globales" } });
    expect(blocked.headers["retry-after"]).toBeDefined();
    expect(relayer.state.invites.get(ids[2])?.status).toBe("issued");
    expect(chain.minted).toHaveLength(2);
    expect(failuresCounted(relayer)).toBe(0);
    // Ningún cupo diario por IP del canje: lo único por IP es la cuenta de rechazos.
    const buckets = relayer.db.prepare<{ bucket: string }>("SELECT DISTINCT bucket FROM quota_windows ORDER BY bucket").all();
    expect(buckets.map((row) => row.bucket).filter((bucket) => bucket.startsWith("mint") || bucket.startsWith("redeem"))).toEqual(["mint:day"]);

    // Al día siguiente (UTC) vuelve a haber cupo.
    vi.setSystemTime(Date.now() + 24 * HOUR);
    expect((await drive(redeem(relayer, codes[2], freshAddr()))).statusCode).toBe(200);
  });

  it("la cabecera idempotency-key no se lee: la llave de un canje es el par (código, dirección)", async () => {
    const { chain, relayer } = await scene();
    const { codes } = issueCodes(relayer.state, 2);
    const a = freshAddr();
    const b = freshAddr();

    // La misma cabecera en dos canjes distintos no los confunde…
    const first = await drive(redeem(relayer, codes[0], a, { ...CLIENT, "idempotency-key": "k-1" }));
    const second = await drive(redeem(relayer, codes[1], b, { ...CLIENT, "idempotency-key": "k-1" }));
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(first.json()).not.toEqual(second.json());
    // …otra distinta en el mismo canje no lo repite…
    const again = await drive(redeem(relayer, codes[0], a, { ...CLIENT, "idempotency-key": "k-2" }));
    expect(again.json()).toEqual(first.json());
    // …y una que sería inválida en otra ruta aquí da igual.
    const long = await drive(redeem(relayer, codes[1], b, { ...CLIENT, "idempotency-key": "x".repeat(65) }));
    expect(long.json()).toEqual(second.json());
    expect(chain.minted).toHaveLength(2);
    expect(relayer.jobs().map((job) => job.idempotencyKey)).toEqual([`1:${a}`, `2:${b}`]);
  });

  it("el canje se queda en vuelo (la red no contesta a tiempo): 503 con el hash; el código sigue reservado para esa dirección, y su reintento recibe el resultado", async () => {
    const { chain, relayer } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1);
    const address = freshAddr();

    // La red recibe el sobre y lo aplica, pero al relayer no le vuelve la respuesta de su consulta.
    chain.freezeAt = "poll";
    const first = await drive(redeem(relayer, code, address));
    expect(first.statusCode).toBe(503);
    expect(errorOf(first)).toMatchObject({ code: "TX_TIMEOUT", retryable: true });
    const hash = String(errorOf(first).details?.["txHash"]);
    expect(chain.get(hash)?.state).toBe("applied_ok");

    // Si para entonces el relayer todavía no se enteró, el código está reservado y nadie más puede tomarlo.
    const invite = relayer.state.invites.get(id);
    expect(["reserved", "redeemed"]).toContain(invite?.status);
    expect(invite?.residentAddress).toBe(address);
    const other = await drive(redeem(relayer, code, freshAddr()));
    expect(other.statusCode).toBe(409);
    expect(["INVITE_IN_USE", "INVITE_ALREADY_REDEEMED"]).toContain(errorOf(other).code);

    chain.release();
    const retry = await drive(redeem(relayer, code, address));
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual({ ok: true, txHash: hash, ledger: chain.get(hash)?.ledger, territoryId: BARRIO });
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "redeemed", residentAddress: address, txHash: hash });
    expect(chain.minted).toHaveLength(1);
    expect(chain.violations).toEqual([]);
  });

  it("si la red no llega a aplicar el sobre, el canje falla sin emitir y el código vuelve a quedar libre", async () => {
    const { chain, relayer } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(relayer.state, 1);
    const address = freshAddr();

    chain.behavior = "expire";
    const first = await drive(redeem(relayer, code, address));
    expect(first.statusCode).toBe(503);
    expect(["TX_TIMEOUT", "TX_EXPIRED"]).toContain(errorOf(first).code);
    expect(errorOf(first).retryable).toBe(true);
    // Hasta que el sobre caduca no se sabe; después, el relayer lo da por no aplicado.
    for (let i = 0; i < 180 && relayer.state.invites.get(id)?.status === "reserved"; i += 1) await advance(1_000);
    expect(relayer.state.invites.get(id)).toMatchObject({ status: "issued", jobId: null, residentAddress: null });
    expect(chain.minted).toEqual([]);
    expect(auditKinds(relayer).at(-1)).toBe("invite.released");

    chain.behavior = "ok";
    const retry = await drive(redeem(relayer, code, address));
    expect(retry.statusCode).toBe(200);
    expect(chain.minted).toMatchObject([{ address }]);
    expect(chain.violations).toEqual([]);
  });
});

describe("las invitaciones y un reinicio", () => {
  it("[TM-DUR-02] lo emitido, lo canjeado y lo revocado siguen igual después de un reinicio", async () => {
    const { chain, file, relayer: first } = await scene();
    const { codes, ids } = issueCodes(first.state, 3);
    const holder = freshAddr();
    const before = await drive(redeem(first, codes[0], holder));
    expect(before.statusCode).toBe(200);
    first.state.invites.revoke({ ids: [ids[1]] }, { keyId: KEY_ID });
    const head = first.state.audit.head();
    first.kill();

    const second = await bootRelayer(file, chain, { config: testConfig(OPERATOR_ENV) });
    expect(second.recovery).toMatchObject({ aborted: 0, completed: 0 });
    // La llave ya constaba: arrancar otra vez no la da de alta de nuevo ni añade eventos.
    expect(second.state.audit.head()).toEqual(head);
    expect(second.state.audit.verify(head)).toMatchObject({ ok: true });
    expect(second.state.invites.counts()).toEqual({ issued: 1, reserved: 0, redeemed: 1, revoked: 1, expired: 0 });

    expect((await drive(redeem(second, codes[0], holder))).json()).toEqual(before.json());
    expect(errorOf(await drive(redeem(second, codes[0], freshAddr()))).code).toBe("INVITE_ALREADY_REDEEMED");
    expect(errorOf(await drive(redeem(second, codes[1], freshAddr()))).code).toBe("INVITE_REVOKED");
    expect((await drive(redeem(second, codes[2], freshAddr()))).statusCode).toBe(200);
    expect(chain.minted).toHaveLength(2);
  });

  it("[TM-DUR-02] el relayer muere con el canje aceptado y nada firmado: el siguiente libera el código, y el reintento emite una sola credencial", async () => {
    const { chain, file, relayer: first } = await scene();
    const {
      codes: [code],
      ids: [id],
    } = issueCodes(first.state, 1);
    const address = freshAddr();

    // Pasa la lectura previa, queda la tarea aceptada y el código reservado, y se cuelga al pedir la secuencia para firmar.
    chain.onSimulate = (n) => {
      if (n === 1) chain.freezeAt = "getAccount";
    };
    redeem(first, code, address).catch(() => undefined);
    await flush();
    expect(first.jobs()).toMatchObject([{ state: "accepted" }]);
    expect(first.state.invites.get(id)).toMatchObject({ status: "reserved", residentAddress: address });
    first.kill();
    chain.onSimulate = undefined;
    chain.freezeAt = undefined;

    const second = await bootRelayer(file, chain, { config: testConfig(OPERATOR_ENV) });
    expect(second.recovery).toMatchObject({ aborted: 1, completed: 0 });
    expect(second.state.invites.get(id)).toMatchObject({ status: "issued", jobId: null, residentAddress: null });
    expect(second.state.audit.tail(1)[0]).toMatchObject({ kind: "invite.released", detail: { reason: "RELAYER_RESTARTED", to: "issued" } });

    const retry = await drive(redeem(second, code, address));
    expect(retry.statusCode).toBe(200);
    expect(chain.minted).toMatchObject([{ address }]);
    expect(chain.applied()).toHaveLength(1);
    expect(chain.violations).toEqual([]);
    expect(second.state.audit.verify()).toMatchObject({ ok: true });
  });

  it.each([
    ["con el sobre firmado y sin salir", "send:before"],
    ["con el sobre ya en la red", "send:after"],
  ] as const)(
    "[TM-DUR-02] el relayer muere %s: el siguiente termina ESE canje, el código queda canjeado y la dirección recibe su resultado",
    async (_name, point) => {
      const { chain, file, relayer: first } = await scene();
      const {
        codes: [code],
        ids: [id],
      } = issueCodes(first.state, 1);
      const address = freshAddr();

      chain.freezeAt = point;
      redeem(first, code, address).catch(() => undefined);
      await flush();
      const pending = first.journal.pendingAttempt();
      expect(pending).toBeDefined();
      expect(first.state.invites.get(id)?.status).toBe("reserved");
      first.kill();
      chain.freezeAt = undefined;

      const second = await bootRelayer(file, chain, { config: testConfig(OPERATOR_ENV) });
      expect(second.recovery.pending?.txHash).toBe(pending?.txHash);
      // Otra dirección, mientras tanto o después, no puede quedarse con el código.
      const other = await drive(redeem(second, code, freshAddr()));
      expect(other.statusCode).toBe(409);

      const retry = await drive(redeem(second, code, address));
      expect(retry.statusCode).toBe(200);
      expect(retry.json()).toEqual({ ok: true, txHash: pending?.txHash, ledger: chain.get(pending?.txHash ?? "")?.ledger, territoryId: BARRIO });
      expect(second.state.invites.get(id)).toMatchObject({ status: "redeemed", residentAddress: address, txHash: pending?.txHash });
      // Un solo sobre en toda la historia, y una sola credencial.
      expect(chain.seen().map((tx) => tx.hash)).toEqual([pending?.txHash]);
      expect(chain.minted).toHaveLength(1);
      expect(chain.violations).toEqual([]);
      expect(second.state.audit.verify()).toMatchObject({ ok: true });
    },
  );
});

describe("el código no queda escrito en ninguna parte", () => {
  it("[TM-INV-09][TM-LOG-01] ni en la base, ni en su WAL, ni en un respaldo, ni en los logs: solo su hash, y solo en la base", async () => {
    const logs = captureLogs();
    const { chain, dir, file, relayer } = await scene({}, logs.logger);
    const {
      codes: [used, revoked, raced, untouched],
      ids,
    } = issueCodes(relayer.state, 4);
    const unknown = generateInviteCode();
    const typo = withWrongCheck(untouched);
    const address = freshAddr();

    // Todo lo que le puede pasar a un código, con la persona tecleándolo de varias formas.
    expect((await drive(redeem(relayer, formatInviteCode(used), address))).statusCode).toBe(200);
    expect((await drive(redeem(relayer, used.toLowerCase(), address))).statusCode).toBe(200);
    expect((await drive(redeem(relayer, ` ${formatInviteCode(used).toLowerCase()} `, freshAddr()))).statusCode).toBe(409);
    relayer.state.invites.revoke({ ids: [ids[1] as number] }, { keyId: KEY_ID });
    expect((await drive(redeem(relayer, revoked, freshAddr()))).statusCode).toBe(410);
    expect((await drive(redeem(relayer, unknown, freshAddr()))).statusCode).toBe(404);
    expect((await drive(redeem(relayer, typo, freshAddr()))).statusCode).toBe(400);
    expect((await drive(redeem(relayer, formatInviteCode(typo), freshAddr()))).statusCode).toBe(400);
    const racer = freshAddr();
    chain.onSimulate = () => {
      if (chain.simulations % 2 === 0) chain.residents.add(racer);
    };
    expect((await drive(redeem(relayer, raced, racer))).statusCode).toBe(409);
    chain.onSimulate = undefined;
    // Un cuerpo inválido que además trae un código: tampoco se copia a ninguna parte.
    const invalid = await relayer.app.inject({ method: "POST", url: "/v1/invites/redeem", headers: CLIENT, payload: { code: untouched, address: "hola" } });
    expect(invalid.statusCode).toBe(400);

    const snapshot = join(dir, "copia.snapshot");
    createBackup(relayer.db, snapshot);
    const disk = Buffer.concat([readFileSync(file), readFileSync(`${file}-wal`), readFileSync(snapshot)]);
    const diskText = disk.toString("latin1");
    const logText = logs.text();

    // Control: el escaneo encuentra lo que sí se guarda, y los logs sí registraron las peticiones.
    expect(diskText).toContain(address);
    for (const code of [used, revoked, raced, untouched]) expect(disk.includes(hashInviteCode(code))).toBe(true);
    expect(disk.includes(hashInviteCode(unknown))).toBe(false);
    expect(logs.lines().filter((line) => line["msg"] === "request completed").length).toBeGreaterThanOrEqual(9);
    expect(logText).toContain("/v1/invites/redeem");

    for (const code of [used, revoked, raced, untouched, unknown, typo]) {
      const formatted = formatInviteCode(code);
      const forms = [code, formatted, code.toLowerCase(), formatted.toLowerCase(), code.slice(0, 10), formatted.slice(0, 11), code.slice(10), formatted.slice(12)];
      for (const form of forms) {
        expect(diskText.includes(form), `la base contiene ${form.length} símbolos de un código`).toBe(false);
        expect(logText.includes(form), `los logs contienen ${form.length} símbolos de un código`).toBe(false);
      }
      // En los logs no aparece ni el hash.
      const hash = hashInviteCode(code);
      for (const form of [hash.toString("hex"), hash.toString("base64"), hash.toString("base64url")]) expect(logText).not.toContain(form);
    }
    // Tampoco la dirección en los logs: es lo que la persona mandó en el cuerpo.
    expect(logText).not.toContain(address);
    expect(logText).not.toContain(racer);
  });
});
