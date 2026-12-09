/**
 * `raiz-relayer invites …`: el cliente del operador.
 *
 * Corre en la máquina de quien opera, que es la única que tiene la clave
 * secreta de su llave. Habla con el relayer por HTTP, firma cada petición
 * (src/operator/auth.ts) y no abre ninguna base de datos.
 *
 *  - Los códigos se generan AQUÍ. Al relayer suben solo sus hashes, y los
 *    códigos se muestran una única vez, cuando el relayer ya confirmó el lote.
 *  - La clave secreta se lee de un archivo (`--secret-file`,
 *    RAIZ_OPERATOR_SECRET_FILE) o del entorno (RAIZ_OPERATOR_SECRET). No hay
 *    opción para escribirla en la orden: quedaría en el historial del shell y
 *    en la lista de procesos. No se imprime nunca, tampoco en los errores.
 *  - La audiencia (`<red>:<cuenta firmante>`) la escribe quien opera. No se
 *    toma de lo que conteste la URL: firmar para la audiencia que anuncie
 *    cualquier servidor sería firmar para quien conteste.
 *  - Sin TLS solo se habla con esta misma máquina.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { formatInviteCode, generateInviteCode, hashInviteCode } from "../invites/code.js";
import {
  INVITE_BATCH_MAX,
  INVITE_LIST_MAX,
  INVITE_MAX_LIFETIME_MS,
  INVITE_MIN_LIFETIME_MS,
  INVITE_STATUSES,
  type InviteStatus,
} from "../invites/store.js";
import { OPERATOR_TIMESTAMP_WINDOW_SECONDS, signOperatorRequest } from "../operator/auth.js";
import { OPERATOR_KEY_ID_RE, OPERATOR_PURPOSE_INVITES, looksLikeSecretKey } from "../operator/keys.js";

/** Lo que este módulo necesita de fuera. Es un subconjunto de `CliIo`. */
export interface InvitesIo {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  now?: (() => number) | undefined;
  /** `fetch` inyectable. Solo para los tests. */
  fetch?: typeof fetch | undefined;
  /** Espera entre reintentos, inyectable. Solo para los tests. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

/** Las opciones de la línea de órdenes que usan estos comandos, tal como las deja `parseArgs`. */
export interface InvitesFlags {
  url?: string | undefined;
  "key-id"?: string | undefined;
  audience?: string | undefined;
  "secret-file"?: string | undefined;
  territory?: string | undefined;
  count?: string | undefined;
  "expires-in"?: string | undefined;
  batch?: string | undefined;
  issuer?: string | undefined;
  status?: string | undefined;
  after?: string | undefined;
  limit?: string | undefined;
  ids?: string | undefined;
  all?: boolean | undefined;
  out?: string | undefined;
  json?: boolean | undefined;
}

/** Uso incorrecto: el CLI lo muestra con la ayuda y sale con 2. */
export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

/** Cuánto se espera una respuesta del relayer. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Esperas antes de repetir una emisión de la que no llegó respuesta. Tres intentos en total. */
export const ISSUE_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];

const ISSUE_PATH = "/v1/operator/invites";
const REVOKE_PATH = "/v1/operator/invites/revoke";
const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const BATCH_RE = /^[0-9a-f]{16}$/;
const AUDIENCE_RE = /^([A-Za-z0-9_-]{1,32}):(G[A-Z2-7]{55})$/;
const DURATION_RE = /^(\d{1,5})(m|h|d)$/;
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();

/** Entero no negativo escrito solo con dígitos. */
function count(text: string | undefined): number | undefined {
  return text !== undefined && /^\d{1,15}$/.test(text) ? Number(text) : undefined;
}

// ─── Con quién se habla y quién firma ─────────────────────────────────────────

interface Connection {
  origin: string;
  keyId: string;
  audience: string;
  keypair: Keypair;
}

function relayerOrigin(text: string | undefined): string {
  if (text === undefined || text === "") {
    throw new CliUsageError("falta la URL del relayer: --url o RAIZ_RELAYER_URL.");
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new CliUsageError("la URL del relayer no es una URL válida.");
  }
  const local = LOOPBACK_HOSTS.includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new CliUsageError("la URL del relayer debe ser https:// (http:// solo vale para esta misma máquina).");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || (url.pathname !== "/" && url.pathname !== "")) {
    throw new CliUsageError("la URL del relayer es solo su origen, por ejemplo https://relayer.example.org (sin ruta, usuario ni parámetros).");
  }
  return url.origin;
}

/** La clave secreta del operador. Ningún mensaje de error repite lo que leyó. */
function operatorKeypair(flags: InvitesFlags, env: NodeJS.ProcessEnv): Keypair {
  const file = flags["secret-file"] ?? (env.RAIZ_OPERATOR_SECRET_FILE === "" ? undefined : env.RAIZ_OPERATOR_SECRET_FILE);
  const inline = env.RAIZ_OPERATOR_SECRET === "" ? undefined : env.RAIZ_OPERATOR_SECRET;
  if (file !== undefined && inline !== undefined) {
    throw new CliUsageError("hay dos claves secretas: un archivo (--secret-file o RAIZ_OPERATOR_SECRET_FILE) y RAIZ_OPERATOR_SECRET. Deja una sola.");
  }
  let secret: string;
  if (file !== undefined) {
    try {
      secret = readFileSync(file, "utf8").trim();
    } catch {
      throw new CliUsageError(`no se pudo leer el archivo de la clave secreta (${file}).`);
    }
  } else if (inline !== undefined) {
    secret = inline.trim();
  } else {
    throw new CliUsageError("falta la clave secreta del operador: --secret-file <archivo>, RAIZ_OPERATOR_SECRET_FILE o RAIZ_OPERATOR_SECRET.");
  }
  if (!StrKey.isValidEd25519SecretSeed(secret)) {
    throw new CliUsageError("la clave secreta del operador no es una clave secreta de Stellar (S…, 56 caracteres).");
  }
  return Keypair.fromSecret(secret);
}

/**
 * Una clave secreta puesta donde va el id de una llave. El id viaja en una
 * cabecera y en la query, y el relayer lo escribe en sus logs y en la
 * auditoría: se rechaza aquí, antes de mandarlo, y sin repetirlo.
 */
function refuseSecretAsKeyId(value: string | undefined, where: string): void {
  if (value !== undefined && looksLikeSecretKey(value)) {
    throw new CliUsageError(
      `${where} tiene la forma de una clave secreta. Ahí va el id de la llave, que es su nombre público (por ejemplo op-2026-12); ` +
        "la clave secreta se lee de un archivo (--secret-file).",
    );
  }
}

function connection(flags: InvitesFlags, env: NodeJS.ProcessEnv): Connection {
  const origin = relayerOrigin(flags.url ?? env.RAIZ_RELAYER_URL);
  const keyId = flags["key-id"] ?? env.RAIZ_OPERATOR_KEY_ID;
  refuseSecretAsKeyId(keyId, flags["key-id"] !== undefined ? "--key-id" : "RAIZ_OPERATOR_KEY_ID");
  if (keyId === undefined || !OPERATOR_KEY_ID_RE.test(keyId)) {
    throw new CliUsageError("falta el id de tu llave, tal como está en OPERATOR_KEYS: --key-id o RAIZ_OPERATOR_KEY_ID.");
  }
  const audience = flags.audience ?? env.RAIZ_OPERATOR_AUDIENCE;
  const parts = audience === undefined ? null : AUDIENCE_RE.exec(audience);
  if (audience === undefined || parts === null || !StrKey.isValidEd25519PublicKey(parts[2] ?? "")) {
    throw new CliUsageError(
      "falta la audiencia del relayer, con la forma <red>:<cuenta firmante> (por ejemplo testnet:G…): --audience o RAIZ_OPERATOR_AUDIENCE. " +
        "Es la que publica /v1/health en invites.audience; compárala con la que te dio quien desplegó el relayer.",
    );
  }
  return { origin, keyId, audience, keypair: operatorKeypair(flags, env) };
}

// ─── Peticiones ───────────────────────────────────────────────────────────────

type Reply =
  /** No llegó respuesta (red caída, corte, tiempo agotado): no se sabe si la petición se atendió. */
  | { answered: false; why: string }
  | { answered: true; status: number; body: unknown; date: string | null };

async function send(io: InvitesIo, url: string, init: RequestInit): Promise<Reply> {
  const doFetch = io.fetch ?? fetch;
  try {
    /* Sin seguir redirecciones: una petición firmada no se reenvía a donde diga la respuesta. */
    const res = await doFetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = undefined;
    }
    return { answered: true, status: res.status, body, date: res.headers.get("date") };
  } catch (e) {
    const cause = e instanceof Error && e.cause instanceof Error ? `: ${e.cause.message}` : "";
    return { answered: false, why: e instanceof Error ? `${e.name}: ${e.message}${cause}` : "error de red" };
  }
}

/** Una petición firmada. `body` es el texto EXACTO que viaja: es lo que cubre la firma. */
function signed(conn: Connection, io: InvitesIo, method: "GET" | "POST", path: string, body?: string): Promise<Reply> {
  const bytes = Buffer.from(body ?? "", "utf8");
  const headers = signOperatorRequest(conn.keypair, {
    keyId: conn.keyId,
    audience: conn.audience,
    method,
    path,
    body: bytes,
    now: io.now?.(),
  });
  return send(io, `${conn.origin}${path}`, {
    method,
    headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
    ...(body === undefined ? {} : { body }),
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** El sobre de error del relayer, si la respuesta lo trae. */
function errorOf(body: unknown): { code: string; message: string } | undefined {
  if (!isRecord(body) || !isRecord(body["error"])) return undefined;
  const { code, message } = body["error"];
  return typeof code === "string" && typeof message === "string" ? { code, message } : undefined;
}

/**
 * Un 401 dice siempre lo mismo, a propósito. Para que quien opera no se quede a
 * ciegas, se compara lo que sí es público: la audiencia que anuncia el relayer
 * y su reloj.
 */
async function explainUnauthorized(conn: Connection, io: InvitesIo): Promise<void> {
  const health = await send(io, `${conn.origin}/v1/health`, { method: "GET" });
  const hints: string[] = [];
  if (health.answered && isRecord(health.body) && isRecord(health.body["invites"])) {
    const { audience, enabled } = health.body["invites"];
    if (typeof audience === "string" && audience !== conn.audience) {
      hints.push(`Ese relayer firma para la audiencia ${audience} y tú indicaste ${conn.audience}. Si no es el relayer que esperabas, no sigas.`);
    }
    if (enabled === false) hints.push("Ese relayer no tiene ahora ninguna llave de operador activa.");
  }
  if (health.answered && health.date !== null) {
    const theirs = Date.parse(health.date);
    const drift = Number.isNaN(theirs) ? 0 : Math.round(((io.now ?? Date.now)() - theirs) / 1000);
    if (Math.abs(drift) > OPERATOR_TIMESTAMP_WINDOW_SECONDS - 30) {
      hints.push(
        `El reloj de esta máquina va ${Math.abs(drift)} s ${drift > 0 ? "por delante" : "por detrás"} del relayer, y una firma solo vale con menos de ${OPERATOR_TIMESTAMP_WINDOW_SECONDS} s de desfase. Pon el reloj en hora.`,
      );
    }
  }
  if (hints.length === 0) {
    hints.push(
      `Revisa que la llave "${conn.keyId}" conste en OPERATOR_KEYS como activa y con propósito "${OPERATOR_PURPOSE_INVITES}", y que la clave secreta sea la de esa llave (su clave pública es ${conn.keypair.publicKey()}).`,
    );
  }
  for (const hint of hints) io.err(`  ${hint}`);
}

/** Informa de una respuesta que no es la esperada. Devuelve el código de salida. */
async function failed(reply: Reply & { answered: true }, conn: Connection, io: InvitesIo): Promise<number> {
  const error = errorOf(reply.body);
  io.err(
    error === undefined
      ? `Error: el relayer respondió HTTP ${reply.status} sin un cuerpo reconocible.`
      : `Error [${error.code}] (HTTP ${reply.status}): ${error.message}`,
  );
  if (reply.status === 401) await explainUnauthorized(conn, io);
  return 1;
}

// ─── invites issue ────────────────────────────────────────────────────────────

async function issue(flags: InvitesFlags, io: InvitesIo): Promise<number> {
  if (flags.territory === undefined || !HEX64_RE.test(flags.territory)) {
    throw new CliUsageError("invites issue necesita --territory <id>: el territorio (el id del barrio), 64 caracteres hex.");
  }
  const howMany = count(flags.count);
  if (howMany === undefined || howMany < 1 || howMany > INVITE_BATCH_MAX) {
    throw new CliUsageError(`invites issue necesita --count <n>: cuántos códigos, entre 1 y ${INVITE_BATCH_MAX}.`);
  }
  const duration = DURATION_RE.exec(flags["expires-in"] ?? "");
  const lifetimeMs = duration === null ? Number.NaN : Number(duration[1]) * UNIT_MS[duration[2] as keyof typeof UNIT_MS];
  if (!(lifetimeMs >= INVITE_MIN_LIFETIME_MS && lifetimeMs <= INVITE_MAX_LIFETIME_MS)) {
    throw new CliUsageError("invites issue necesita --expires-in <duración>: en cuánto vencen, entre 5m y 90d (por ejemplo 30m, 12h o 7d).");
  }
  const conn = connection(flags, io.env);

  const territoryId = flags.territory.toLowerCase();
  const expiresAt = Math.floor(((io.now ?? Date.now)() + lifetimeMs) / 1000);
  const codes = Array.from({ length: howMany }, () => generateInviteCode());
  /* El cuerpo se arma UNA vez. Si hay que repetir la petición, viaja el mismo: el relayer reconoce el lote y no lo duplica. */
  const body = JSON.stringify({ territoryId, expiresAt, codeHashes: codes.map((code) => hashInviteCode(code).toString("hex")) });

  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let reply = await signed(conn, io, "POST", ISSUE_PATH, body);
  for (const delay of ISSUE_RETRY_DELAYS_MS) {
    /* Con un 5xx tampoco se sabe: puede ser un proxy que perdió una respuesta buena. */
    if (reply.answered && reply.status < 500) break;
    io.err(`${reply.answered ? `El relayer respondió HTTP ${reply.status}` : `Sin respuesta del relayer (${reply.why})`}. Se repite la misma emisión; no se duplica.`);
    await sleep(delay);
    reply = await signed(conn, io, "POST", ISSUE_PATH, body);
  }

  const confirmed =
    reply.answered && reply.status === 200 && isRecord(reply.body) && reply.body["ok"] === true && typeof reply.body["batchId"] === "string"
      ? { batchId: reply.body["batchId"], count: reply.body["count"] }
      : undefined;
  if (confirmed === undefined || confirmed.count !== howMany) {
    /* Un 4xx es un no rotundo: el relayer lo dice antes de escribir nada. Todo lo demás deja la duda. */
    if (reply.answered && reply.status >= 400 && reply.status < 500) {
      await failed(reply, conn, io);
      io.err("No se emitió ningún código.");
      return 1;
    }
    io.err(
      reply.answered
        ? `Error: el relayer respondió HTTP ${reply.status} y no confirmó el lote.`
        : `Error: el relayer no contestó (${reply.why}).`,
    );
    io.err("No se sabe si el lote quedó emitido. Sus códigos no se mostraron y ya no existen en ningún sitio: si quedó emitido, nadie puede canjearlos.");
    io.err("Para dejarlo limpio: búscalo con `invites list --status issued` (será el lote más reciente de tu llave) y revócalo con `invites revoke --batch <id>`.");
    return 1;
  }

  if (flags.json === true) {
    io.out(JSON.stringify({ batchId: confirmed.batchId, territoryId, expiresAt, codes: codes.map((code) => formatInviteCode(code)) }, null, 2));
  } else {
    for (const code of codes) io.out(formatInviteCode(code));
  }
  io.err(`Lote ${confirmed.batchId}: ${howMany} ${howMany === 1 ? "código emitido" : "códigos emitidos"} para el territorio ${territoryId}. ${howMany === 1 ? "Vence" : "Vencen"} el ${iso(expiresAt)}.`);
  io.err("Cópialos ahora: no están guardados en ningún sitio y no se pueden volver a mostrar. Cada código vale para una sola persona, y quien lo tenga puede usarlo.");
  return 0;
}

// ─── invites list ─────────────────────────────────────────────────────────────

const STATUS_LABEL: Record<InviteStatus, string> = { issued: "libre", reserved: "en canje", redeemed: "canjeada", revoked: "revocada" };

function describeInvite(invite: Record<string, unknown>): string {
  const status = invite["status"] as InviteStatus;
  const parts = [`#${String(invite["id"])}`, STATUS_LABEL[status] ?? String(invite["status"]), `lote ${String(invite["batchId"])}`];
  const when = (field: string): string => (typeof invite[field] === "number" ? iso(invite[field]) : "?");
  if (status === "issued") {
    parts.push(invite["expired"] === true ? `VENCIDA el ${when("expiresAt")}` : `vence el ${when("expiresAt")}`);
    if (invite["issuerActive"] === false) parts.push(`su llave (${String(invite["issuerKeyId"])}) está retirada: ya no se canjea`);
  } else if (status === "reserved") {
    parts.push(`para ${String(invite["residentAddress"])}`);
    if (invite["revokedAt"] !== null) parts.push("revocada: lo queda si este canje no se aplica");
  } else if (status === "redeemed") {
    parts.push(`por ${String(invite["residentAddress"])} el ${when("redeemedAt")}`, `tx ${String(invite["txHash"])}`);
  } else {
    parts.push(`el ${when("revokedAt")} por ${String(invite["revokedBy"])}`);
  }
  return parts.join("  ");
}

async function list(flags: InvitesFlags, io: InvitesIo): Promise<number> {
  const query = new URLSearchParams();
  if (flags.batch !== undefined) {
    if (!BATCH_RE.test(flags.batch)) throw new CliUsageError("--batch es el id de un lote: 16 caracteres hex.");
    query.set("batchId", flags.batch);
  }
  if (flags.issuer !== undefined) {
    refuseSecretAsKeyId(flags.issuer, "--issuer");
    if (!OPERATOR_KEY_ID_RE.test(flags.issuer)) throw new CliUsageError("--issuer es el id de una llave del operador.");
    query.set("issuerKeyId", flags.issuer);
  }
  if (flags.status !== undefined) {
    if (!(INVITE_STATUSES as readonly string[]).includes(flags.status)) {
      throw new CliUsageError(`--status debe ser uno de: ${INVITE_STATUSES.join(", ")}.`);
    }
    query.set("status", flags.status);
  }
  if (flags.after !== undefined) {
    if (count(flags.after) === undefined) throw new CliUsageError("--after es el número de una invitación.");
    query.set("after", flags.after);
  }
  const limit = flags.limit === undefined ? 100 : count(flags.limit);
  if (limit === undefined || limit < 1 || limit > INVITE_LIST_MAX) {
    throw new CliUsageError(`--limit debe ser un entero entre 1 y ${INVITE_LIST_MAX}.`);
  }
  query.set("limit", String(limit));
  const conn = connection(flags, io.env);

  const reply = await signed(conn, io, "GET", `${ISSUE_PATH}?${query.toString()}`);
  if (!reply.answered) {
    io.err(`Error: el relayer no contestó (${reply.why}).`);
    return 1;
  }
  const body = reply.body;
  if (reply.status !== 200 || !isRecord(body) || !Array.isArray(body["invites"]) || !isRecord(body["counts"])) return failed(reply, conn, io);
  if (flags.json === true) {
    io.out(JSON.stringify(body, null, 2));
    return 0;
  }
  const invites = (body["invites"] as unknown[]).filter(isRecord);
  if (invites.length === 0) io.out("No hay invitaciones con ese filtro.");
  for (const invite of invites) io.out(describeInvite(invite));
  const counts = body["counts"];
  const n = (field: string): number => (typeof counts[field] === "number" ? counts[field] : 0);
  io.out(
    `Totales${flags.batch === undefined && flags.issuer === undefined ? "" : " del filtro"}: ${n("issued")} libres (${n("expired")} ya vencidas), ` +
      `${n("reserved")} en canje, ${n("redeemed")} canjeadas, ${n("revoked")} revocadas.`,
  );
  if (typeof body["nextAfter"] === "number") io.out(`Hay más: repite la orden con --after ${body["nextAfter"]}.`);
  return 0;
}

// ─── invites revoke ───────────────────────────────────────────────────────────

async function revoke(flags: InvitesFlags, io: InvitesIo): Promise<number> {
  const chosen = [flags.ids !== undefined, flags.batch !== undefined, flags.issuer !== undefined, flags.all === true].filter(Boolean).length;
  if (chosen !== 1) {
    throw new CliUsageError("invites revoke necesita decir qué se revoca, con una sola de: --ids <n,n,…>, --batch <id>, --issuer <id de llave> o --all.");
  }
  let selector: Record<string, unknown>;
  if (flags.ids !== undefined) {
    const ids = flags.ids.split(",").map((text) => count(text.trim()));
    if (ids.length > INVITE_BATCH_MAX || ids.some((id) => id === undefined || id < 1)) {
      throw new CliUsageError(`--ids es una lista de números de invitación separados por comas (hasta ${INVITE_BATCH_MAX}), por ejemplo --ids 12,13,20.`);
    }
    selector = { ids };
  } else if (flags.batch !== undefined) {
    if (!BATCH_RE.test(flags.batch)) throw new CliUsageError("--batch es el id de un lote: 16 caracteres hex.");
    selector = { batchId: flags.batch };
  } else if (flags.issuer !== undefined) {
    refuseSecretAsKeyId(flags.issuer, "--issuer");
    if (!OPERATOR_KEY_ID_RE.test(flags.issuer)) throw new CliUsageError("--issuer es el id de una llave del operador.");
    selector = { issuerKeyId: flags.issuer };
  } else {
    selector = { all: true };
  }
  const conn = connection(flags, io.env);

  const reply = await signed(conn, io, "POST", REVOKE_PATH, JSON.stringify(selector));
  if (!reply.answered) {
    io.err(`Error: el relayer no contestó (${reply.why}).`);
    io.err("No se sabe si la revocación se aplicó. Repite la orden: revocar dos veces no hace daño, y la segunda dirá cuántas quedaban.");
    return 1;
  }
  const body = reply.body;
  if (reply.status !== 200 || !isRecord(body) || typeof body["revoked"] !== "number" || typeof body["inFlight"] !== "number") {
    return failed(reply, conn, io);
  }
  if (flags.json === true) {
    io.out(JSON.stringify(body, null, 2));
    return 0;
  }
  io.out(`Revocadas: ${body["revoked"]}.`);
  if (body["inFlight"] > 0) {
    io.out(`Con un canje en curso: ${body["inFlight"]}. Quedan revocadas si ese canje no llega a aplicarse; si se aplica, la credencial ya está emitida.`);
  }
  if (Array.isArray(body["unchanged"]) && body["unchanged"].length > 0) {
    io.out(`Sin cambios: ${body["unchanged"].join(", ")} (no existen, ya estaban canjeadas o ya estaban revocadas).`);
  }
  return 0;
}

// ─── invites keygen ───────────────────────────────────────────────────────────

/**
 * Crea la llave del operador en esta máquina. La clave secreta va directa a un
 * archivo nuevo y no pasa por la pantalla; lo que se muestra es la clave
 * pública, que es lo único que necesita el relayer.
 */
function keygen(flags: InvitesFlags, io: InvitesIo): number {
  if (flags.out === undefined || flags.out === "") {
    throw new CliUsageError("invites keygen necesita --out <archivo>: dónde guardar la clave secreta (un archivo que no exista).");
  }
  const now = new Date((io.now ?? Date.now)());
  const keyId = flags["key-id"] ?? `op-${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  refuseSecretAsKeyId(keyId, "--key-id");
  if (!OPERATOR_KEY_ID_RE.test(keyId)) throw new CliUsageError("--key-id debe empezar por letra o número y usar solo letras, números, punto, guion y guion bajo (hasta 64).");

  const keypair = Keypair.random();
  try {
    /* `wx`: nunca sobrescribe. Sobrescribir una clave en uso la perdería sin remedio. */
    writeFileSync(flags.out, `${keypair.secret()}\n`, { flag: "wx", mode: 0o600 });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    io.err(
      code === "EEXIST"
        ? `Error: ${flags.out} ya existe. No se sobrescribe: elige otro nombre.`
        : `Error: no se pudo escribir ${flags.out} (${code ?? "error desconocido"}).`,
    );
    return 1;
  }
  io.err(`Clave secreta guardada en ${flags.out}. No la copies a otro sitio, no la subas a ningún repositorio y haz una copia de respaldo fuera de esta máquina.`);
  io.err("Lo que sigue es público. Añade esta entrada al arreglo OPERATOR_KEYS del relayer y reinícialo:");
  io.out(JSON.stringify({ id: keyId, publicKey: keypair.publicKey(), purpose: OPERATOR_PURPOSE_INVITES, status: "active" }));
  return 0;
}

/** `raiz-relayer invites <acción>`. Devuelve el código de salida; el uso incorrecto sale como `CliUsageError`. */
export async function runInvites(action: string | undefined, extra: readonly string[], flags: InvitesFlags, io: InvitesIo): Promise<number> {
  if (extra.length > 0) throw new CliUsageError(`invites ${action ?? ""} no recibe argumentos sueltos: todo va en opciones.`);
  switch (action) {
    case "issue":
      return issue(flags, io);
    case "list":
      return list(flags, io);
    case "revoke":
      return revoke(flags, io);
    case "keygen":
      return keygen(flags, io);
    default:
      throw new CliUsageError("invites recibe una acción: issue, list, revoke o keygen.");
  }
}
