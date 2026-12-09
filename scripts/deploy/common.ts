/**
 * Lo que comparten los dos scripts que prueban el despliegue de referencia
 * (scripts/compose-boot.ts y scripts/e2e-redeem.ts): una lista de
 * comprobaciones con nombre, peticiones HTTP con tope de tiempo, esperas,
 * friendbot, el CLI del operador y las llamadas a Docker.
 *
 * Nada de aquí imprime una clave secreta. Las que pasan por estos scripts van
 * de la memoria a un archivo que solo lee su dueño, y de ahí a Compose.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { runCliAsync } from "../../src/cli/run.js";

/** Una comprobación que no se cumplió. El mensaje dice cuál y qué se vio. */
export class CheckFailed extends Error {
  constructor(
    readonly check: string,
    readonly detail: string,
  ) {
    super(`${check}: ${detail}`);
    this.name = "CheckFailed";
  }
}

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * Las comprobaciones de una pasada, en orden. La primera que falla corta: las
 * siguientes dependen de ella. Lo que hubo hasta ahí queda en `results`, para
 * el archivo de evidencia.
 */
export class Checklist {
  readonly results: CheckResult[] = [];
  readonly warnings: string[] = [];

  constructor(private readonly print: (line: string) => void = (line) => console.log(line)) {}

  /** Anota la comprobación. Si no se cumple, lanza `CheckFailed`. */
  expect(name: string, ok: boolean, detail: string): void {
    this.results.push({ name, ok, detail });
    this.print(`  ${ok ? "ok   " : "FALLO"}  ${name}: ${detail}`);
    if (!ok) throw new CheckFailed(name, detail);
  }

  /** Algo que conviene mirar y que no tumba la pasada. */
  warn(message: string): void {
    this.warnings.push(message);
    this.print(`  aviso  ${message}`);
  }
}

export interface HttpReply {
  status: number;
  /** El cuerpo, si era JSON. Si no, `undefined`. */
  body: unknown;
  text: string;
}

export interface HttpOptions {
  body?: unknown;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** Una petición con tope de tiempo. Un estado HTTP de error no lanza; un fallo de red, sí. */
export async function http(method: "GET" | "POST", url: string, opts: HttpOptions = {}): Promise<HttpReply> {
  const init: RequestInit = { method, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) };
  if (opts.body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(opts.body);
  }
  const res = await (opts.fetch ?? fetch)(url, init);
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: res.status, body, text };
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** El objeto en `path` (`"events.throughLedger"`), o `undefined` si algún tramo no existe. */
export function at(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const key of path.split(".")) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface WaitOptions {
  timeoutMs: number;
  everyMs: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Repite `probe` hasta que devuelva algo. Un fallo de red cuenta como «todavía
 * no»: es lo normal mientras el contenedor arranca. Al vencer el plazo lanza
 * `CheckFailed` con lo último que se vio.
 */
export async function waitFor<T>(what: string, probe: () => Promise<T | undefined>, opts: WaitOptions): Promise<T> {
  const now = opts.now ?? Date.now;
  const pause = opts.sleep ?? sleep;
  const deadline = now() + opts.timeoutMs;
  let last = "sin respuesta";
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
      last = "todavía no";
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    if (now() >= deadline) throw new CheckFailed(what, `no se cumplió en ${Math.round(opts.timeoutMs / 1000)} s (lo último: ${last})`);
    await pause(opts.everyMs);
  }
}

export const FRIENDBOT_URL = "https://friendbot.stellar.org";

/**
 * Fondea una cuenta de testnet con friendbot. Reintenta: friendbot se satura a
 * ratos. «Ya estaba fondeada» cuenta como bien (un reintento después de una
 * respuesta que se perdió).
 */
export async function fundWithFriendbot(
  publicKey: string,
  opts: { url?: string; attempts?: number; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const attempts = opts.attempts ?? 5;
  const pause = opts.sleep ?? sleep;
  let last = "";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const reply = await http("GET", `${opts.url ?? FRIENDBOT_URL}/?addr=${publicKey}`, { timeoutMs: 45_000, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
      if (reply.status === 200) return;
      if (reply.status === 400 && /already funded|op_already_exists|createAccountAlreadyExist/i.test(reply.text)) return;
      last = `HTTP ${reply.status}`;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    if (attempt < attempts) await pause(4_000 * attempt);
  }
  throw new CheckFailed("friendbot", `no fondeó la cuenta ${publicKey} en ${attempts} intentos (lo último: ${last})`);
}

export interface CliRun {
  code: number;
  out: string[];
  err: string[];
}

/** Corre el CLI `raiz-relayer` en este proceso y devuelve lo que habría impreso. */
export async function cli(argv: readonly string[], env: NodeJS.ProcessEnv = {}, fetchImpl?: typeof fetch): Promise<CliRun> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCliAsync(argv, {
    env,
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  return { code, out, err };
}

/** Lo que necesita el CLI del operador para hablar con un relayer. */
export interface OperatorAccess {
  url: string;
  keyId: string;
  audience: string;
  secretFile: string;
}

export const operatorEnv = (access: OperatorAccess): NodeJS.ProcessEnv => ({
  RAIZ_RELAYER_URL: access.url,
  RAIZ_OPERATOR_KEY_ID: access.keyId,
  RAIZ_OPERATOR_AUDIENCE: access.audience,
  RAIZ_OPERATOR_SECRET_FILE: access.secretFile,
});

/**
 * Crea la llave del operador con `invites keygen`, como haría quien opera. La
 * clave secreta queda en `secretFile`; devuelve la entrada pública, que es lo
 * que va en `OPERATOR_KEYS`.
 */
export async function createOperatorKey(secretFile: string, keyId: string): Promise<{ entry: string; publicKey: string }> {
  const run = await cli(["invites", "keygen", "--out", secretFile, "--key-id", keyId]);
  const entry = run.out[0];
  if (run.code !== 0 || entry === undefined) throw new CheckFailed("invites keygen", `salió con código ${run.code}: ${run.err.join(" ")}`);
  const publicKey = at(JSON.parse(entry), "publicKey");
  if (typeof publicKey !== "string") throw new CheckFailed("invites keygen", "la entrada pública no trae publicKey");
  return { entry, publicKey };
}

export interface IssuedBatch {
  batchId: string;
  /** Los códigos, en claro. No se escriben en ningún log ni en la evidencia. */
  codes: string[];
}

/** Emite `count` códigos con `invites issue`: se generan aquí y al relayer suben solo sus hashes. */
export async function issueInvites(access: OperatorAccess, territoryId: string, count: number, fetchImpl?: typeof fetch): Promise<IssuedBatch> {
  const run = await cli(
    ["invites", "issue", "--territory", territoryId, "--count", String(count), "--expires-in", "30m", "--json"],
    operatorEnv(access),
    fetchImpl,
  );
  if (run.code !== 0) throw new CheckFailed("invites issue", `salió con código ${run.code}: ${run.err.join(" ")}`);
  const parsed: unknown = JSON.parse(run.out.join("\n"));
  const batchId = at(parsed, "batchId");
  const codes = at(parsed, "codes");
  if (typeof batchId !== "string" || !Array.isArray(codes) || codes.length !== count || !codes.every((code) => typeof code === "string")) {
    throw new CheckFailed("invites issue", "la salida no trae el lote y sus códigos");
  }
  return { batchId, codes: codes as string[] };
}

export interface ListedInvite {
  id: number;
  status: string;
  territoryId: string;
  txHash: string | null;
  ledger: number | null;
  residentAddress: string | null;
}

/** Las invitaciones de un lote, como las ve el operador con `invites list`. */
export async function listBatch(access: OperatorAccess, batchId: string, fetchImpl?: typeof fetch): Promise<ListedInvite[]> {
  const run = await cli(["invites", "list", "--batch", batchId, "--json"], operatorEnv(access), fetchImpl);
  if (run.code !== 0) throw new CheckFailed("invites list", `salió con código ${run.code}: ${run.err.join(" ")}`);
  const invites = at(JSON.parse(run.out.join("\n")), "invites");
  if (!Array.isArray(invites)) throw new CheckFailed("invites list", "la salida no trae la lista de invitaciones");
  return invites as ListedInvite[];
}

/** Escribe un archivo que no existía. Si existe, falla: aquí nunca se pisa un `.env` de nadie. */
export function writeNewFile(path: string, content: string, mode: number): void {
  try {
    writeFileSync(path, content, { flag: "wx", mode });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      throw new CheckFailed("archivos", `${path} ya existe y no se sobrescribe. Bórralo o apunta a otro sitio.`);
    }
    throw e;
  }
}

/**
 * El `.env` que lee Compose. Los valores van sin comillas: así los entienden
 * igual Compose y `docker run --env-file` (que no las quita).
 */
export function relayerEnvFile(vars: Readonly<Record<string, string>>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(vars)) {
    if (/[\r\n]/.test(value) || / #/.test(value) || /^['"]/.test(value) || value.includes("$")) {
      throw new CheckFailed("archivos", `el valor de ${key} no se puede escribir sin comillas en un .env`);
    }
    lines.push(`${key}=${value}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Las líneas JSON de un log (las del relayer lo son todas). Lo que no sea JSON se salta. */
export function parseJsonLines(text: string): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed)) lines.push(parsed);
    } catch {
      /* una línea cortada o que no es del relayer */
    }
  }
  return lines;
}

/** La versión de package.json: la que el relayer dice tener en `/v1/health`. */
export function packageVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

export interface DockerRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** Llama a `docker`. No lanza si el comando sale mal: devuelve el código. */
export function docker(args: readonly string[]): DockerRun {
  const run = spawnSync("docker", [...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.error) throw new CheckFailed("docker", `no se pudo ejecutar docker ${args.join(" ")}: ${run.error.message}`);
  return { code: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
}

/** Como `docker`, pero exige que salga bien y devuelve lo que imprimió. */
export function dockerOk(args: readonly string[]): string {
  const run = docker(args);
  if (run.code !== 0) throw new CheckFailed("docker", `docker ${args.join(" ")} salió con código ${run.code}: ${run.stderr.trim()}`);
  return run.stdout;
}

/**
 * Corre con `bash` una línea de comandos escrita como en la documentación
 * (con sus comillas y sus redirecciones). No lanza si sale mal: devuelve el código.
 */
export function shell(line: string): DockerRun {
  const run = spawnSync("bash", ["-c", line], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.error) throw new CheckFailed("bash", `no se pudo ejecutar «${line}»: ${run.error.message}`);
  return { code: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
}

/**
 * El digest con el que se identifica la imagen que corrió.
 *  - Si la referencia ya lo trae (`…@sha256:…`), es ese: es el del registro.
 *  - Si no, y la imagen vino de un registro, el primero de sus `RepoDigests`.
 *  - Si se construyó aquí no hay digest de registro: se devuelve el id local,
 *    y `fromRegistry` lo dice.
 */
export function imageDigest(ref: string, inspect: { Id?: unknown; RepoDigests?: unknown }): { digest: string | null; fromRegistry: boolean } {
  const pinned = /@(sha256:[0-9a-f]{64})$/.exec(ref);
  if (pinned?.[1] !== undefined) return { digest: pinned[1], fromRegistry: true };
  const repoDigests = Array.isArray(inspect.RepoDigests) ? inspect.RepoDigests.filter((d): d is string => typeof d === "string") : [];
  const first = repoDigests.map((d) => /@(sha256:[0-9a-f]{64})$/.exec(d)?.[1]).find((d) => d !== undefined);
  if (first !== undefined) return { digest: first, fromRegistry: true };
  return { digest: typeof inspect.Id === "string" ? inspect.Id : null, fromRegistry: false };
}
