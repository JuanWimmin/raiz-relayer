/**
 * `raiz-relayer invites …`: el cliente del operador contra la app de verdad.
 *
 * El CLI habla por HTTP; aquí su `fetch` entrega cada petición a la app con
 * `inject`, así que la firma que arma el CLI es la que verifica el relayer.
 * Lo que se comprueba es lo que ve quien opera y lo que viaja por la red: los
 * códigos nacen en su máquina, suben solo sus hashes y se muestran una vez.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { ISSUE_RETRY_DELAYS_MS } from "../../src/cli/invites.js";
import { type CliIo, USAGE, runCli, runCliAsync } from "../../src/cli/run.js";
import { formatInviteCode, hashInviteCode, normalizeInviteCode } from "../../src/invites/code.js";
import { REDEEM_JOB_KIND } from "../../src/invites/store.js";
import { encodePayload } from "../../src/journal/store.js";
import { OPERATOR_HEADERS, operatorAudience } from "../../src/operator/auth.js";
import { sqliteState } from "../../src/state.js";
import { VERSION } from "../../src/version.js";
import { BARRIO, TX, fakeService, freshAddr, makeApp, post, testConfig } from "../helpers/app.js";
import { freshDatabase } from "../helpers/db.js";
import { KEY_ID, OPERATOR_ENV, VECTOR_KEYPAIR, issueCodes, operatorKey } from "../helpers/operator.js";
import { tmpDir } from "../helpers/tmp.js";

const ORIGIN = "https://relayer.test";
const SECRET = VECTOR_KEYPAIR.secret();
const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/;

interface Call {
  method: string;
  origin: string;
  path: string;
  headers: Record<string, string>;
  body: string | undefined;
  redirect: string | undefined;
}

/** Qué le pasa a una petición por el camino. */
type Fate = "deliver" | "lost-before" | "lost-after" | Response;

async function scene(env: Record<string, string> = {}) {
  const db = freshDatabase();
  const state = sqliteState(db);
  const config = testConfig({ ...OPERATOR_ENV, ...env });
  state.operatorKeys.sync(config.operatorKeys);
  const service = fakeService();
  const app: FastifyInstance = await makeApp({ config, state, service });
  const audience = operatorAudience(config.network, config.adminPublicKey);

  const calls: Call[] = [];
  const waits: number[] = [];
  let fate: (call: Call, n: number) => Fate = () => "deliver";
  const doFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const call: Call = {
      method: init?.method ?? "GET",
      origin: url.origin,
      path: url.pathname + url.search,
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: typeof init?.body === "string" ? init.body : undefined,
      redirect: init?.redirect,
    };
    calls.push(call);
    const what = fate(call, calls.length);
    if (what === "lost-before") throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
    const res = await app.inject({ method: call.method as "GET" | "POST", url: call.path, headers: call.headers, ...(call.body === undefined ? {} : { payload: call.body }) });
    if (what === "lost-after") throw new TypeError("fetch failed", { cause: new Error("socket hang up") });
    if (what instanceof Response) return what;
    return new Response(res.body, {
      status: res.statusCode,
      headers: { "content-type": String(res.headers["content-type"] ?? "application/json"), date: new Date().toUTCString() },
    });
  };

  const connection = { RAIZ_RELAYER_URL: ORIGIN, RAIZ_OPERATOR_KEY_ID: KEY_ID, RAIZ_OPERATOR_AUDIENCE: audience, RAIZ_OPERATOR_SECRET: SECRET };
  const cli = async (args: string[], cliEnv: NodeJS.ProcessEnv = connection, now?: () => number) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = {
      env: cliEnv,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      now,
      fetch: doFetch,
      sleep: async (ms) => {
        waits.push(ms);
      },
    };
    const code = await runCliAsync(args, io);
    // Pase lo que pase, la clave secreta no sale por ninguna de las dos salidas.
    expect([...out, ...err].join("\n")).not.toContain(SECRET);
    return { code, out, err };
  };
  const signedCalls = (): Call[] => calls.filter((call) => call.path.startsWith("/v1/operator/"));

  return {
    db,
    state,
    app,
    service,
    audience,
    calls,
    waits,
    connection,
    cli,
    signedCalls,
    onRequest: (f: (call: Call, n: number) => Fate) => {
      fate = f;
    },
  };
}

const ISSUE = ["invites", "issue", "--territory", BARRIO, "--count", "3", "--expires-in", "7d"];

describe("raiz-relayer invites issue", () => {
  it("[TM-INV-12] genera los códigos en la máquina del operador, sube solo sus hashes y los muestra una vez, cuando el relayer ya confirmó", async () => {
    const { cli, state, db, app, service, audience, calls } = await scene();
    const before = Date.now();

    const r = await cli(ISSUE);
    expect(r.code).toBe(0);
    // Salida estándar: los códigos, uno por línea, y nada más.
    expect(r.out).toHaveLength(3);
    for (const line of r.out) expect(line).toMatch(CODE_RE);
    expect(new Set(r.out).size).toBe(3);
    const codes = r.out.map((line) => normalizeInviteCode(line) ?? "");
    expect(codes.every((code) => code.length === 20)).toBe(true);

    // Lo que viajó: una sola petición, firmada, con los hashes de esos códigos y ningún código.
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call).toMatchObject({ method: "POST", origin: ORIGIN, path: "/v1/operator/invites", redirect: "error" });
    expect(Object.keys(call?.headers ?? {}).sort()).toEqual(
      ["content-type", OPERATOR_HEADERS.keyId, OPERATOR_HEADERS.nonce, OPERATOR_HEADERS.signature, OPERATOR_HEADERS.timestamp].sort(),
    );
    expect(call?.headers[OPERATOR_HEADERS.keyId]).toBe(KEY_ID);
    const sent = JSON.parse(call?.body ?? "{}") as { territoryId: string; expiresAt: number; codeHashes: string[] };
    expect(Object.keys(sent).sort()).toEqual(["codeHashes", "expiresAt", "territoryId"]);
    expect(sent.territoryId).toBe(BARRIO);
    expect(sent.codeHashes).toEqual(codes.map((code) => hashInviteCode(code).toString("hex")));
    expect(sent.expiresAt).toBeGreaterThanOrEqual(Math.floor(before / 1000) + 7 * 86_400);
    expect(sent.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 7 * 86_400);
    const wire = JSON.stringify(call);
    for (const code of codes) {
      expect(wire).not.toContain(code);
      expect(wire).not.toContain(formatInviteCode(code));
    }

    // Lo que quedó en el relayer: esos hashes, y la emisión auditada a nombre de la llave.
    const stored = db.prepare<{ code_hash: Uint8Array }>("SELECT code_hash FROM invites ORDER BY id").all();
    expect(stored.map((row) => Buffer.from(row.code_hash).toString("hex"))).toEqual(sent.codeHashes);
    const [batch] = state.audit.tail(1);
    expect(batch).toMatchObject({ kind: "invites.issued", actor: `operator:${KEY_ID}`, detail: { count: 3, territoryId: BARRIO, expiresAt: sent.expiresAt * 1000 } });

    // El resumen va por la salida de error: quien redirige la estándar a un archivo se queda solo con los códigos.
    expect(r.err).toHaveLength(2);
    expect(r.err[0]).toBe(
      `Lote ${String(batch?.subject).replace("batch:", "")}: 3 códigos emitidos para el territorio ${BARRIO}. Vencen el ${new Date(sent.expiresAt * 1000).toISOString()}.`,
    );
    expect(r.err[1]).toContain("no se pueden volver a mostrar");
    expect(audience).toMatch(/^testnet:G/);

    // Y los códigos sirven: cada uno se canjea tal como salió impreso.
    for (const line of r.out) {
      const address = freshAddr();
      const redeemed = await post(app, "/v1/invites/redeem", { code: line, address });
      expect(redeemed.statusCode).toBe(200);
      expect(redeemed.json()).toEqual({ ok: true, txHash: TX.txHash, ledger: TX.ledger, territoryId: BARRIO });
    }
    expect(service.mintResident).toHaveBeenCalledTimes(3);
  });

  it("--json: el lote entero en un solo documento, para quien imprime las tarjetas con un programa", async () => {
    const { cli, state } = await scene();
    const r = await cli(["invites", "issue", "--territory", BARRIO.toUpperCase(), "--count", "2", "--expires-in", "30m", "--json"]);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.out.join("\n")) as { batchId: string; territoryId: string; expiresAt: number; codes: string[] };
    expect(Object.keys(doc)).toEqual(["batchId", "territoryId", "expiresAt", "codes"]);
    expect(doc.batchId).toMatch(/^[0-9a-f]{16}$/);
    // El territorio viaja en minúsculas, se escriba como se escriba.
    expect(doc.territoryId).toBe(BARRIO);
    expect(doc.codes).toHaveLength(2);
    for (const code of doc.codes) expect(code).toMatch(CODE_RE);
    expect(state.invites.list({ batchId: doc.batchId }).map((invite) => invite.expiresAt)).toEqual([doc.expiresAt * 1000, doc.expiresAt * 1000]);
    expect(r.err[0]).toContain("2 códigos emitidos");

    const one = await cli(["invites", "issue", "--territory", BARRIO, "--count", "1", "--expires-in", "90d"]);
    expect(one.err[0]).toMatch(/^Lote [0-9a-f]{16}: 1 código emitido para el territorio .* Vence el /);
  });

  it("si la respuesta se pierde, repite la MISMA emisión: el lote no se duplica y los códigos mostrados son los que valen", async () => {
    const { cli, state, signedCalls, waits, onRequest } = await scene();
    // La primera petición llega y se atiende, pero su respuesta no vuelve. La segunda ni llega. La tercera, sí.
    onRequest((_call, n) => (n === 1 ? "lost-after" : n === 2 ? "lost-before" : "deliver"));

    const r = await cli(ISSUE);
    expect(r.code).toBe(0);
    expect(r.out).toHaveLength(3);
    expect(waits).toEqual([...ISSUE_RETRY_DELAYS_MS]);

    const sent = signedCalls();
    expect(sent).toHaveLength(3);
    // El mismo cuerpo las tres veces; la firma, no: cada intento lleva su nonce.
    expect(new Set(sent.map((call) => call.body)).size).toBe(1);
    expect(new Set(sent.map((call) => call.headers[OPERATOR_HEADERS.nonce])).size).toBe(3);
    expect(new Set(sent.map((call) => call.headers[OPERATOR_HEADERS.signature])).size).toBe(3);

    // Un solo lote, de tres, y son los tres que se mostraron.
    expect(state.invites.counts()).toMatchObject({ issued: 3 });
    expect(state.audit.tail(10).filter((event) => event.kind === "invites.issued")).toHaveLength(1);
    for (const line of r.out) expect(state.invites.findByHash(hashInviteCode(normalizeInviteCode(line) ?? ""))?.status).toBe("issued");
    expect(r.err.slice(0, 2)).toEqual([
      "Sin respuesta del relayer (TypeError: fetch failed: socket hang up). Se repite la misma emisión; no se duplica.",
      "Sin respuesta del relayer (TypeError: fetch failed: connect ECONNREFUSED). Se repite la misma emisión; no se duplica.",
    ]);
  });

  it("si el relayer no contesta nunca, no muestra ningún código y dice cómo dejarlo limpio", async () => {
    const { cli, state, signedCalls, waits, onRequest } = await scene();
    // El peor caso: el relayer SÍ emitió el lote, pero ninguna respuesta llega.
    onRequest(() => "lost-after");

    const r = await cli(ISSUE);
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    expect(signedCalls()).toHaveLength(1 + ISSUE_RETRY_DELAYS_MS.length);
    expect(waits).toEqual([...ISSUE_RETRY_DELAYS_MS]);
    expect(r.err.at(-3)).toBe("Error: el relayer no contestó (TypeError: fetch failed: socket hang up).");
    expect(r.err.at(-2)).toContain("No se sabe si el lote quedó emitido");
    expect(r.err.at(-1)).toContain("invites revoke --batch <id>");
    // El lote existe, y nadie conoce sus códigos: no se puede canjear. Quien opera lo encuentra y lo revoca.
    expect(state.invites.counts()).toMatchObject({ issued: 3 });

    // Un 5xx que no es del relayer (un proxy) deja la misma duda, y se trata igual.
    const proxy = await scene();
    proxy.onRequest(() => new Response("<html>Bad Gateway</html>", { status: 502 }));
    const viaProxy = await proxy.cli(ISSUE);
    expect(viaProxy.code).toBe(1);
    expect(viaProxy.out).toEqual([]);
    expect(viaProxy.err[0]).toBe("El relayer respondió HTTP 502. Se repite la misma emisión; no se duplica.");
    expect(viaProxy.err.at(-3)).toBe("Error: el relayer respondió HTTP 502 y no confirmó el lote.");
    // Y un 200 que no es la confirmación del relayer tampoco basta para mostrar códigos.
    const odd = await scene();
    odd.onRequest(() => new Response("ok", { status: 200 }));
    const strange = await odd.cli(ISSUE);
    expect(strange.code).toBe(1);
    expect(strange.out).toEqual([]);
    expect(odd.signedCalls()).toHaveLength(1);
  });

  it("[TM-OP-01] un 401 no muestra códigos; el CLI compara lo que sí es público (audiencia y reloj) para decir qué revisar", async () => {
    const { cli, state, connection, audience, calls } = await scene();

    // Otra audiencia: la de otro despliegue.
    const other = operatorAudience("testnet", Keypair.random().publicKey());
    const wrongAudience = await cli(ISSUE, { ...connection, RAIZ_OPERATOR_AUDIENCE: other });
    expect(wrongAudience.code).toBe(1);
    expect(wrongAudience.out).toEqual([]);
    expect(wrongAudience.err).toEqual([
      "Error [OPERATOR_UNAUTHORIZED] (HTTP 401): Petición de operador no autorizada.",
      `  Ese relayer firma para la audiencia ${audience} y tú indicaste ${other}. Si no es el relayer que esperabas, no sigas.`,
      "No se emitió ningún código.",
    ]);
    // Un 401 es un no rotundo: no se reintenta. La segunda petición es la consulta pública del health, sin firma.
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /v1/operator/invites", "GET /v1/health"]);
    expect(calls[1]?.headers).toEqual({});

    // Una llave que el relayer no conoce (o la clave secreta de otra).
    const unknownKey = await cli(ISSUE, { ...connection, RAIZ_OPERATOR_KEY_ID: "op-otra" });
    expect(unknownKey.code).toBe(1);
    expect(unknownKey.err[1]).toBe(
      `  Revisa que la llave "op-otra" conste en OPERATOR_KEYS como activa y con propósito "invites", y que la clave secreta sea la de esa llave (su clave pública es ${VECTOR_KEYPAIR.publicKey()}).`,
    );

    // El reloj de la máquina del operador va diez minutos adelantado.
    const fast = await cli(ISSUE, connection, () => Date.now() + 600_000);
    expect(fast.code).toBe(1);
    expect(fast.err[1]).toMatch(/^ {2}El reloj de esta máquina va (59\d|60\d) s por delante del relayer, y una firma solo vale con menos de 120 s de desfase\. Pon el reloj en hora\.$/);
    const slow = await cli(ISSUE, connection, () => Date.now() - 600_000);
    expect(slow.err[1]).toContain("por detrás del relayer");

    // Un relayer sin ninguna llave activa.
    state.operatorKeys.sync([operatorKey({ status: "retired" })]);
    const retired = await cli(ISSUE);
    expect(retired.err[1]).toBe("  Ese relayer no tiene ahora ninguna llave de operador activa.");
    expect(state.invites.counts().issued).toBe(0);
  });

  it("otros rechazos del relayer: se muestra su código y su mensaje, y ningún código de invitación", async () => {
    const { cli, state } = await scene({ RATE_PER_IP_PER_MINUTE: "1" });
    expect((await cli(ISSUE)).code).toBe(0);
    const limited = await cli(ISSUE);
    expect(limited.code).toBe(1);
    expect(limited.out).toEqual([]);
    expect(limited.err[0]).toMatch(/^Error \[RATE_LIMITED\] \(HTTP 429\): /);
    expect(limited.err.at(-1)).toBe("No se emitió ningún código.");
    expect(state.invites.counts().issued).toBe(3);
  });

  it("uso incorrecto: sale con 2 sin generar códigos ni llamar a nadie", async () => {
    const { cli, calls, connection } = await scene();
    const without = (name: keyof typeof connection): NodeJS.ProcessEnv => ({ ...connection, [name]: undefined });
    const cases: Array<[string[], NodeJS.ProcessEnv, string]> = [
      [["invites"], connection, "invites recibe una acción: issue, list, revoke o keygen."],
      [["invites", "regalar"], connection, "invites recibe una acción"],
      [["invites", "issue", "sobra"], connection, "invites issue no recibe argumentos sueltos"],
      [["invites", "issue", "--count", "3", "--expires-in", "7d"], connection, "invites issue necesita --territory <id>"],
      [["invites", "issue", "--territory", "11".repeat(31), "--count", "3", "--expires-in", "7d"], connection, "invites issue necesita --territory <id>"],
      [["invites", "issue", "--territory", BARRIO, "--expires-in", "7d"], connection, "invites issue necesita --count <n>"],
      [["invites", "issue", "--territory", BARRIO, "--count", "0", "--expires-in", "7d"], connection, "entre 1 y 500"],
      [["invites", "issue", "--territory", BARRIO, "--count", "501", "--expires-in", "7d"], connection, "entre 1 y 500"],
      [["invites", "issue", "--territory", BARRIO, "--count", "3.5", "--expires-in", "7d"], connection, "entre 1 y 500"],
      [["invites", "issue", "--territory", BARRIO, "--count", "3"], connection, "invites issue necesita --expires-in <duración>"],
      [["invites", "issue", "--territory", BARRIO, "--count", "3", "--expires-in", "4m"], connection, "entre 5m y 90d"],
      [["invites", "issue", "--territory", BARRIO, "--count", "3", "--expires-in", "91d"], connection, "entre 5m y 90d"],
      [["invites", "issue", "--territory", BARRIO, "--count", "3", "--expires-in", "7"], connection, "entre 5m y 90d"],
      [["invites", "issue", "--territory", BARRIO, "--count", "3", "--expires-in", "1w"], connection, "entre 5m y 90d"],
      [ISSUE, without("RAIZ_RELAYER_URL"), "falta la URL del relayer: --url o RAIZ_RELAYER_URL."],
      [[...ISSUE, "--url", "relayer.test"], connection, "la URL del relayer no es una URL válida."],
      [[...ISSUE, "--url", "http://relayer.test"], connection, "debe ser https:// (http:// solo vale para esta misma máquina)"],
      [[...ISSUE, "--url", "https://relayer.test/v1"], connection, "es solo su origen"],
      [[...ISSUE, "--url", "https://usuario:clave@relayer.test"], connection, "es solo su origen"],
      [[...ISSUE, "--url", "https://relayer.test/?x=1"], connection, "es solo su origen"],
      [ISSUE, without("RAIZ_OPERATOR_KEY_ID"), "falta el id de tu llave"],
      [[...ISSUE, "--key-id", "../otra"], connection, "falta el id de tu llave"],
      [ISSUE, without("RAIZ_OPERATOR_AUDIENCE"), "falta la audiencia del relayer"],
      [[...ISSUE, "--audience", "testnet"], connection, "falta la audiencia del relayer"],
      [[...ISSUE, "--audience", `testnet:${"G".repeat(56)}`], connection, "falta la audiencia del relayer"],
      [ISSUE, without("RAIZ_OPERATOR_SECRET"), "falta la clave secreta del operador"],
      [ISSUE, { ...connection, RAIZ_OPERATOR_SECRET: VECTOR_KEYPAIR.publicKey() }, "no es una clave secreta de Stellar"],
      [ISSUE, { ...connection, RAIZ_OPERATOR_SECRET: `${SECRET.slice(0, 55)}A` }, "no es una clave secreta de Stellar"],
      [ISSUE, { ...connection, RAIZ_OPERATOR_SECRET_FILE: join(tmpDir(), "clave") }, "hay dos claves secretas"],
      [[...ISSUE, "--secret-file", join(tmpDir(), "no-existe")], without("RAIZ_OPERATOR_SECRET"), "no se pudo leer el archivo de la clave secreta"],
      // Opciones de otras órdenes: no se aceptan en silencio.
      [[...ISSUE, "--db", "relayer.db"], connection, "la opción --db no va con invites issue."],
      [[...ISSUE, "--all"], connection, "la opción --all no va con invites issue."],
      [[...ISSUE, "--secret", SECRET], connection, "Unknown option '--secret'"],
    ];
    for (const [args, env, message] of cases) {
      const r = await cli(args, env);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.out, args.join(" ")).toEqual([]);
      expect(r.err[0], args.join(" ")).toContain(message);
      expect(r.err[1]).toBe(USAGE);
    }
    expect(calls).toEqual([]);
    // Una clave secreta mal escrita no se repite en el error.
    const typo = await cli(ISSUE, { ...connection, RAIZ_OPERATOR_SECRET: "SCLAVEMALESCRITA" });
    expect(typo.err.join("\n")).not.toContain("SCLAVEMALESCRITA");
  });

  it("una clave secreta puesta donde va el id de una llave: uso incorrecto, sin repetirla y sin mandarla a ningún sitio", async () => {
    // El id viaja en una cabecera y en la query, y el relayer lo escribe en sus logs y en la auditoría.
    const { cli, calls, connection } = await scene();
    const out = join(tmpDir(), "nueva.secret");
    const cases: Array<[string[], NodeJS.ProcessEnv]> = [
      [ISSUE, { ...connection, RAIZ_OPERATOR_KEY_ID: SECRET }],
      [[...ISSUE, "--key-id", SECRET], connection],
      [["invites", "list", "--issuer", SECRET], connection],
      [["invites", "revoke", "--issuer", SECRET], connection],
      [["invites", "keygen", "--out", out, "--key-id", SECRET], connection],
    ];
    for (const [args, env] of cases) {
      // `cli` comprueba además que la clave no sale por ninguna de las dos salidas.
      const r = await cli(args, env);
      expect(r.code, args[1]).toBe(2);
      expect(r.out, args[1]).toEqual([]);
      expect(r.err[0], args[1]).toContain("tiene la forma de una clave secreta");
    }
    expect(calls).toEqual([]);
    expect(existsSync(out)).toBe(false);
  });

  it("habla sin TLS solo con esta misma máquina, y las opciones mandan sobre el entorno", async () => {
    const { cli, calls, connection, audience } = await scene();
    for (const url of ["http://127.0.0.1:8080", "http://localhost:8080/", "http://[::1]:8080"]) {
      const r = await cli([...ISSUE, "--url", url]);
      expect(r.code, url).toBe(0);
    }
    expect(calls.map((call) => call.origin)).toEqual(["http://127.0.0.1:8080", "http://localhost:8080", "http://[::1]:8080"]);

    // Todo por opciones, con el entorno apuntando a otra parte; la clave, desde un archivo.
    const file = join(tmpDir(), "operador.secret");
    writeFileSync(file, `${SECRET}\n`);
    const elsewhere = { RAIZ_RELAYER_URL: "https://otro.test", RAIZ_OPERATOR_KEY_ID: "op-otra", RAIZ_OPERATOR_AUDIENCE: "mainnet:" + Keypair.random().publicKey() };
    const r = await cli([...ISSUE, "--url", ORIGIN, "--key-id", KEY_ID, "--audience", audience, "--secret-file", file], elsewhere);
    expect(r.code).toBe(0);
    expect(calls.at(-1)).toMatchObject({ origin: ORIGIN });
    // O con el archivo en el entorno.
    const viaEnv = await cli(ISSUE, { ...connection, RAIZ_OPERATOR_SECRET: undefined, RAIZ_OPERATOR_SECRET_FILE: file });
    expect(viaEnv.code).toBe(0);
  });
});

describe("raiz-relayer invites list", () => {
  it("lista metadatos, con lo que hay que saber de cada invitación, los totales y cómo seguir; nunca un código ni su hash", async () => {
    const { cli, state, app, signedCalls } = await scene();
    const first = issueCodes(state, 3);
    const second = issueCodes(state, 2, { territoryId: "22".repeat(32) });
    const address = freshAddr();
    expect((await post(app, "/v1/invites/redeem", { code: first.codes[0], address })).statusCode).toBe(200);
    state.invites.revoke({ ids: [first.ids[1]] }, { keyId: KEY_ID });
    // Una con el canje en curso.
    const pending = freshAddr();
    state.atomic(() => {
      const jobId = state.journal.accept({
        kind: REDEEM_JOB_KIND,
        scope: REDEEM_JOB_KIND,
        idempotencyKey: `${second.ids[0]}:${pending}`,
        requestHash: "h",
        payload: encodePayload({ inviteId: second.ids[0], address: pending }),
        ttlMs: 3_600_000,
      });
      state.invites.reserve(second.ids[0], jobId, pending);
    });

    const r = await cli(["invites", "list"]);
    expect(r).toMatchObject({ code: 0, err: [] });
    const when = (ms: number | null | undefined): string => new Date(Math.floor((ms ?? 0) / 1000) * 1000).toISOString();
    const invite = (id: number) => state.invites.get(id);
    expect(r.out).toEqual([
      `#1  canjeada  lote ${first.batchId}  por ${address} el ${when(invite(1)?.redeemedAt)}  tx ${TX.txHash}`,
      `#2  revocada  lote ${first.batchId}  el ${when(invite(2)?.revokedAt)} por ${KEY_ID}`,
      `#3  libre  lote ${first.batchId}  vence el ${when(invite(3)?.expiresAt)}`,
      `#4  en canje  lote ${second.batchId}  para ${pending}`,
      `#5  libre  lote ${second.batchId}  vence el ${when(invite(5)?.expiresAt)}`,
      "Totales: 2 libres (0 ya vencidas), 1 en canje, 1 canjeadas, 1 revocadas.",
    ]);
    expect(signedCalls().at(-1)).toMatchObject({ method: "GET", path: "/v1/operator/invites?limit=100", body: undefined });
    for (const secret of [...first.codes, ...second.codes]) {
      expect(r.out.join("\n")).not.toContain(secret);
      expect(r.out.join("\n")).not.toContain(hashInviteCode(secret).toString("hex"));
    }

    // Filtros y paginación: viajan en la query, que también va firmada.
    const filtered = await cli(["invites", "list", "--batch", second.batchId, "--status", "issued", "--issuer", KEY_ID, "--limit", "1"]);
    expect(signedCalls().at(-1)?.path).toBe(`/v1/operator/invites?batchId=${second.batchId}&issuerKeyId=${KEY_ID}&status=issued&limit=1`);
    expect(filtered.out).toEqual([
      `#5  libre  lote ${second.batchId}  vence el ${when(invite(5)?.expiresAt)}`,
      "Totales del filtro: 1 libres (0 ya vencidas), 1 en canje, 0 canjeadas, 0 revocadas.",
      "Hay más: repite la orden con --after 5.",
    ]);
    const next = await cli(["invites", "list", "--batch", second.batchId, "--status", "issued", "--limit", "1", "--after", "5"]);
    expect(next.out).toEqual(["No hay invitaciones con ese filtro.", "Totales del filtro: 1 libres (0 ya vencidas), 1 en canje, 0 canjeadas, 0 revocadas."]);

    // --json: lo que respondió el relayer, tal cual.
    const json = await cli(["invites", "list", "--status", "redeemed", "--json"]);
    const doc = JSON.parse(json.out.join("\n")) as { ok: boolean; invites: Array<Record<string, unknown>>; counts: unknown; nextAfter: unknown };
    expect(doc.invites).toHaveLength(1);
    expect(doc.invites[0]).toMatchObject({ id: 1, status: "redeemed", residentAddress: address, txHash: TX.txHash });
    expect(doc.counts).toEqual({ issued: 2, reserved: 1, redeemed: 1, revoked: 1, expired: 0 });
  });

  it("señala lo que ya no se puede canjear: lo vencido y lo que emitió una llave retirada", async () => {
    const { cli, state, connection } = await scene();
    const { ids } = issueCodes(state, 1, { expiresInMs: 600_000 });
    const expiresAt = state.invites.get(ids[0])?.expiresAt ?? 0;

    // Once minutos después. El relayer usa su reloj; aquí se adelanta el de la base para vencerla.
    state.db?.prepare("UPDATE invites SET expires_at = ?").run([Date.now() - 1_000]);
    const expired = await cli(["invites", "list"]);
    expect(expired.out[0]).toMatch(new RegExp(`^#1  libre  lote [0-9a-f]{16}  VENCIDA el `));
    expect(expired.out[1]).toBe("Totales: 1 libres (1 ya vencidas), 0 en canje, 0 canjeadas, 0 revocadas.");
    expect(expiresAt).toBeGreaterThan(0);

    // Se retira la llave que la emitió y se da de alta otra.
    const fresh = Keypair.random();
    state.operatorKeys.sync([operatorKey({ status: "retired" }), operatorKey({ id: "op-nueva", publicKey: fresh.publicKey() })]);
    issueCodes(state, 1, { issuerKeyId: "op-nueva" });
    state.db?.prepare("UPDATE invites SET expires_at = ? WHERE id = 1").run([Date.now() + 600_000]);
    const env = { ...connection, RAIZ_OPERATOR_KEY_ID: "op-nueva", RAIZ_OPERATOR_SECRET: fresh.secret() };
    const r = await cli(["invites", "list"], env);
    expect(r.code).toBe(0);
    expect(r.out[0]).toContain(`su llave (${KEY_ID}) está retirada: ya no se canjea`);
    expect(r.out[1]).not.toContain("retirada");
    expect([...r.out, ...r.err].join("\n")).not.toContain(fresh.secret());
  });

  it("uso incorrecto y fallos: sin llamar a nadie si la orden está mal, y con el motivo si el relayer no contesta o rechaza", async () => {
    const { cli, calls, onRequest, connection } = await scene();
    const cases: Array<[string[], string]> = [
      [["invites", "list", "--batch", "xyz"], "--batch es el id de un lote"],
      [["invites", "list", "--issuer", "../x"], "--issuer es el id de una llave"],
      [["invites", "list", "--status", "canjeada"], "--status debe ser uno de: issued, reserved, redeemed, revoked."],
      [["invites", "list", "--after", "dos"], "--after es el número de una invitación."],
      [["invites", "list", "--after", "1.5"], "--after es el número de una invitación."],
      [["invites", "list", "--limit", "0"], "--limit debe ser un entero entre 1 y 500."],
      [["invites", "list", "--limit", "501"], "--limit debe ser un entero entre 1 y 500."],
      [["invites", "list", "--state", "issued"], "la opción --state no va con invites list."],
      [["invites", "list", "--territory", BARRIO], "la opción --territory no va con invites list."],
    ];
    for (const [args, message] of cases) {
      const r = await cli(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err[0], args.join(" ")).toContain(message);
    }
    expect(calls).toEqual([]);

    onRequest(() => "lost-before");
    expect(await cli(["invites", "list"])).toEqual({ code: 1, out: [], err: ["Error: el relayer no contestó (TypeError: fetch failed: connect ECONNREFUSED)."] });
    onRequest(() => "deliver");
    const unauthorized = await cli(["invites", "list"], { ...connection, RAIZ_OPERATOR_SECRET: Keypair.random().secret() });
    expect(unauthorized.code).toBe(1);
    expect(unauthorized.out).toEqual([]);
    expect(unauthorized.err[0]).toBe("Error [OPERATOR_UNAUTHORIZED] (HTTP 401): Petición de operador no autorizada.");
  });
});

describe("raiz-relayer invites revoke", () => {
  it("[TM-INV-02] revoca por ids, por lote, por llave o todo lo pendiente, y dice qué pasó con cada cosa", async () => {
    const { cli, state, app, signedCalls } = await scene();
    const first = issueCodes(state, 3);
    const second = issueCodes(state, 2);
    issueCodes(state, 2);
    expect((await post(app, "/v1/invites/redeem", { code: first.codes[0], address: freshAddr() })).statusCode).toBe(200);
    // Una con el canje en curso.
    const pending = freshAddr();
    state.atomic(() => {
      const jobId = state.journal.accept({
        kind: REDEEM_JOB_KIND,
        scope: REDEEM_JOB_KIND,
        idempotencyKey: `${first.ids[2]}:${pending}`,
        requestHash: "h",
        payload: encodePayload({ inviteId: first.ids[2], address: pending }),
        ttlMs: 3_600_000,
      });
      state.invites.reserve(first.ids[2], jobId, pending);
    });

    const byIds = await cli(["invites", "revoke", "--ids", "1, 2,3,999"]);
    expect(byIds).toEqual({
      code: 0,
      out: [
        "Revocadas: 1.",
        "Con un canje en curso: 1. Quedan revocadas si ese canje no llega a aplicarse; si se aplica, la credencial ya está emitida.",
        "Sin cambios: 1, 999 (no existen, ya estaban canjeadas o ya estaban revocadas).",
      ],
      err: [],
    });
    expect(signedCalls().at(-1)).toMatchObject({ method: "POST", path: "/v1/operator/invites/revoke", body: '{"ids":[1,2,3,999]}' });
    expect((await post(app, "/v1/invites/redeem", { code: first.codes[1], address: freshAddr() })).statusCode).toBe(410);

    expect((await cli(["invites", "revoke", "--batch", second.batchId])).out).toEqual(["Revocadas: 2."]);
    expect(signedCalls().at(-1)?.body).toBe(JSON.stringify({ batchId: second.batchId }));
    expect((await cli(["invites", "revoke", "--issuer", "op-que-no-existe"])).out).toEqual(["Revocadas: 0."]);
    expect(signedCalls().at(-1)?.body).toBe('{"issuerKeyId":"op-que-no-existe"}');
    const all = await cli(["invites", "revoke", "--all", "--json"]);
    expect(JSON.parse(all.out.join("\n"))).toEqual({ ok: true, revoked: 2, inFlight: 0 });
    expect(signedCalls().at(-1)?.body).toBe('{"all":true}');
    expect(state.invites.counts()).toEqual({ issued: 0, reserved: 1, redeemed: 1, revoked: 5, expired: 0 });
    // Cada revocación quedó a nombre de la llave que firmó.
    const events = state.audit.tail(100).filter((event) => event.kind === "invites.revoked");
    expect(events.map((event) => [event.actor, event.detail["by"]])).toEqual([
      [`operator:${KEY_ID}`, "ids"],
      [`operator:${KEY_ID}`, "batch"],
      [`operator:${KEY_ID}`, "issuer"],
      [`operator:${KEY_ID}`, "all"],
    ]);
  });

  it("hay que decir qué se revoca, con un solo selector; y si la respuesta se pierde, lo dice sin inventar un resultado", async () => {
    const { cli, state, calls, onRequest } = await scene();
    issueCodes(state, 2);
    const cases: Array<[string[], string]> = [
      [["invites", "revoke"], "invites revoke necesita decir qué se revoca"],
      [["invites", "revoke", "--all", "--batch", "0".repeat(16)], "invites revoke necesita decir qué se revoca"],
      [["invites", "revoke", "--ids", "1", "--issuer", KEY_ID], "invites revoke necesita decir qué se revoca"],
      [["invites", "revoke", "--ids", "1,dos"], "--ids es una lista de números de invitación"],
      [["invites", "revoke", "--ids", "0"], "--ids es una lista de números de invitación"],
      [["invites", "revoke", "--ids", ""], "--ids es una lista de números de invitación"],
      [["invites", "revoke", "--ids", Array.from({ length: 501 }, (_, i) => i + 1).join(",")], "--ids es una lista de números de invitación"],
      [["invites", "revoke", "--batch", "abc"], "--batch es el id de un lote"],
      [["invites", "revoke", "--issuer", ""], "--issuer es el id de una llave"],
      [["invites", "revoke", "1"], "invites revoke no recibe argumentos sueltos"],
      [["invites", "revoke", "--all", "--status", "issued"], "la opción --status no va con invites revoke."],
    ];
    for (const [args, message] of cases) {
      const r = await cli(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err[0], args.join(" ")).toContain(message);
    }
    expect(calls).toEqual([]);
    expect(state.invites.counts()).toMatchObject({ issued: 2, revoked: 0 });

    // La revocación se aplica, pero la respuesta no vuelve.
    onRequest(() => "lost-after");
    const lost = await cli(["invites", "revoke", "--all"]);
    expect(lost).toEqual({
      code: 1,
      out: [],
      err: [
        "Error: el relayer no contestó (TypeError: fetch failed: socket hang up).",
        "No se sabe si la revocación se aplicó. Repite la orden: revocar dos veces no hace daño, y la segunda dirá cuántas quedaban.",
      ],
    });
    expect(calls).toHaveLength(1);
    onRequest(() => "deliver");
    expect((await cli(["invites", "revoke", "--all"])).out).toEqual(["Revocadas: 0."]);
    expect(state.invites.counts()).toMatchObject({ issued: 0, revoked: 2 });
  });
});

describe("raiz-relayer invites keygen", () => {
  it("crea la llave en un archivo nuevo sin mostrar la clave secreta, y esa llave emite en cuanto consta en OPERATOR_KEYS", async () => {
    const { cli, state, audience, calls } = await scene();
    const file = join(tmpDir(), "operador.secret");

    const r = await cli(["invites", "keygen", "--out", file], {}, () => Date.UTC(2027, 0, 5));
    expect(r.code).toBe(0);
    expect(calls).toEqual([]);
    // Salida estándar: la entrada pública para OPERATOR_KEYS, y nada más.
    expect(r.out).toHaveLength(1);
    const entry = JSON.parse(r.out[0] ?? "{}") as { id: string; publicKey: string; purpose: string; status: string };
    expect(entry).toEqual({ id: "op-2027-01", publicKey: expect.stringMatching(/^G[A-Z2-7]{55}$/) as string, purpose: "invites", status: "active" });

    // El archivo: la clave secreta de esa clave pública, y solo eso.
    const secret = readFileSync(file, "utf8");
    expect(secret).toMatch(/^S[A-Z2-7]{55}\n$/);
    expect(StrKey.isValidEd25519SecretSeed(secret.trim())).toBe(true);
    expect(Keypair.fromSecret(secret.trim()).publicKey()).toBe(entry.publicKey);
    expect([...r.out, ...r.err].join("\n")).not.toContain(secret.trim());
    expect(r.err[0]).toContain(`Clave secreta guardada en ${file}`);

    // No sobrescribe: perder una clave en uso no tiene arreglo.
    const again = await cli(["invites", "keygen", "--out", file]);
    expect(again).toEqual({ code: 1, out: [], err: [`Error: ${file} ya existe. No se sobrescribe: elige otro nombre.`] });
    expect(readFileSync(file, "utf8")).toBe(secret);

    // Con la entrada en OPERATOR_KEYS, esa llave firma emisiones.
    state.operatorKeys.sync([operatorKey(), { ...entry, purpose: "invites", status: "active" }]);
    const issued = await cli(ISSUE, { RAIZ_RELAYER_URL: ORIGIN, RAIZ_OPERATOR_KEY_ID: entry.id, RAIZ_OPERATOR_AUDIENCE: audience, RAIZ_OPERATOR_SECRET_FILE: file });
    expect(issued.code).toBe(0);
    expect(issued.out).toHaveLength(3);
    expect(state.invites.list().map((invite) => invite.issuerKeyId)).toEqual([entry.id, entry.id, entry.id]);
  });

  it("--key-id le pone nombre; sin --out, o con un nombre imposible, es uso incorrecto y no escribe nada", async () => {
    const { cli } = await scene();
    const dir = tmpDir();
    const named = await cli(["invites", "keygen", "--out", join(dir, "a.secret"), "--key-id", "barrio-norte.2027"]);
    expect(JSON.parse(named.out[0] ?? "{}")).toMatchObject({ id: "barrio-norte.2027" });

    const cases: Array<[string[], string]> = [
      [["invites", "keygen"], "invites keygen necesita --out <archivo>"],
      [["invites", "keygen", "--out", join(dir, "b.secret"), "--key-id", "con espacios"], "--key-id debe empezar por letra o número"],
      [["invites", "keygen", "--out", join(dir, "b.secret"), "--url", ORIGIN], "la opción --url no va con invites keygen."],
    ];
    for (const [args, message] of cases) {
      const r = await cli(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err[0]).toContain(message);
    }
    expect(existsSync(join(dir, "b.secret"))).toBe(false);
    // En una carpeta que no existe: falla sin más.
    const nowhere = await cli(["invites", "keygen", "--out", join(dir, "no", "existe", "c.secret")]);
    expect(nowhere.code).toBe(1);
    expect(nowhere.err[0]).toMatch(/^Error: no se pudo escribir .* \(ENOENT\)\.$/);
  });
});

describe("las dos entradas del CLI", () => {
  it("runCliAsync ejecuta también las órdenes locales; runCli, que es síncrono, no acepta `invites`", async () => {
    const out: string[] = [];
    const io: CliIo = { env: {}, out: (line) => out.push(line), err: (line) => out.push(line) };
    expect(await runCliAsync(["--version"], io)).toBe(0);
    expect(out).toEqual([VERSION]);
    expect(await runCliAsync(["migrate", "--db", join(tmpDir(), "relayer.db")], io)).toBe(0);
    expect(await runCliAsync(["volar"], io)).toBe(2);

    expect(() => runCli(["invites", "list"], io)).toThrow(TypeError);
    // La ayuda las nombra todas.
    for (const order of ["invites keygen", "invites issue", "invites list", "invites revoke", "audit verify", "audit tail"]) {
      expect(USAGE).toContain(`raiz-relayer ${order}`);
    }
    for (const name of ["RAIZ_RELAYER_URL", "RAIZ_OPERATOR_KEY_ID", "RAIZ_OPERATOR_AUDIENCE", "RAIZ_OPERATOR_SECRET_FILE", "RAIZ_OPERATOR_SECRET"]) {
      expect(USAGE).toContain(name);
    }
  });
});
