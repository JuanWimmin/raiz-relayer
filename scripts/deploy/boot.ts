/**
 * El test de arranque del despliegue de referencia (workflow `compose-boot`).
 * Sin secretos: la cuenta firmante se crea aquí, vale para esta pasada y no
 * guarda nada.
 *
 * Cuatro pasos, con `docker compose` entre uno y otro:
 *
 *   prepare   crea una cuenta de un solo uso y la fondea con friendbot, la pone
 *             como admin en un archivo de despliegue de CI, crea una llave de
 *             operador y escribe el `.env` que lee Compose.
 *   (docker compose up -d)
 *   check     el relayer contesta, `/v1/health` dice `ok: true`,
 *             `protocolVerified: true` y firmante autorizado, la base está en la
 *             versión de esquema de este commit, el cursor del índice de eventos
 *             avanza, el operador emite un código y el contenedor corre con las
 *             restricciones que declara compose.yaml.
 *   (docker compose restart relayer)
 *   recheck   el proceso es otro y el estado sigue ahí: la invitación, la
 *             cadena de auditoría, las fuentes del índice y el esquema. Y se
 *             saca un respaldo con el relayer encendido.
 *   restore   respalda y restaura con los comandos de docs/deployment.md, tal
 *             cual están escritos ahí: saca el respaldo del volumen, emite otra
 *             invitación, restaura, y comprueba que la base es la del respaldo
 *             (lo de antes sigue, lo de después ya no está) y que la que había
 *             quedó guardada.
 *
 * Lo que se guarda entre pasos (`state.json`) y la evidencia
 * (`compose-boot.json`) no llevan ninguna clave secreta.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { MIGRATIONS } from "../../src/db/migrations/index.js";
import {
  type CheckResult,
  Checklist,
  type OperatorAccess,
  at,
  createOperatorKey,
  docker,
  dockerOk,
  fundWithFriendbot,
  http,
  isRecord,
  issueInvites,
  listBatch,
  packageVersion,
  parseJsonLines,
  relayerEnvFile,
  shell,
  waitFor,
  writeNewFile,
} from "./common.js";

/** Territorio de mentira para el código que emite el test. Nadie lo canjea. */
export const BOOT_TERRITORY = `c1${"0".repeat(62)}`;
export const BOOT_OPERATOR_KEY_ID = "op-ci";
/** Dónde monta el archivo de despliegue de CI .github/compose.boot.yaml. */
export const BOOT_DEPLOYMENTS_FILE = "deployments.ci.json";
/** El respaldo que saca y restaura la fase `restore`. Queda junto a compose.yaml y se borra al terminar. */
export const BOOT_BACKUP_FILE = "respaldo-compose-boot.snapshot";

/**
 * Respaldar y restaurar con Compose: los comandos de docs/deployment.md
 * § Respaldo y restauración, línea por línea. `test/deploy/boot.test.ts`
 * comprueba que el documento trae exactamente estos, así que lo que corre el
 * test de arranque es lo que alguien copiaría de ahí.
 */
export const backupCommands = (file: string): string[] => [
  `docker compose exec -T relayer node dist/cli.js backup /data/${file}`,
  `docker compose cp relayer:/data/${file} .`,
  `docker compose cp relayer:/data/${file}.sha256 .`,
  `sha256sum -c ${file}.sha256`,
  `docker compose exec -T relayer rm /data/${file} /data/${file}.sha256`,
];

export const restoreCommands = (file: string): string[] => [
  "docker compose stop relayer",
  `docker compose run --rm -T migrate sh -c 'cat > /data/${file}' < ${file}`,
  `docker compose run --rm -T migrate sh -c 'cat > /data/${file}.sha256' < ${file}.sha256`,
  `docker compose run --rm migrate node dist/cli.js restore /data/${file}`,
  "docker compose up -d",
];

export interface BootSettings {
  /** Carpeta de trabajo, fuera del repositorio (BOOT_DIR). */
  dir: string;
  /** El `.env` de Compose (BOOT_ENV_FILE; por defecto, `.env` aquí). */
  envFile: string;
  /** Dónde escucha el relayer (BOOT_URL). */
  url: string;
  /** La imagen que se prueba (RELAYER_IMAGE). */
  image: string;
  horizonUrl: string;
  /** `false` con BOOT_DOCKER=0: se salta lo que necesita Docker (para probar el script contra un relayer local). */
  useDocker: boolean;
  /** Sin Docker, el archivo con el log del relayer (BOOT_RELAYER_LOG). */
  logFile: string | undefined;
  commit: string | undefined;
  repositoryUrl: string | undefined;
  runUrl: string | undefined;
}

export function bootSettings(env: NodeJS.ProcessEnv, cwd: string = process.cwd()): BootSettings {
  const dir = env.BOOT_DIR;
  if (dir === undefined || dir === "") throw new Error("Falta BOOT_DIR: la carpeta de trabajo del test de arranque, fuera del repositorio.");
  const image = env.RELAYER_IMAGE;
  if (image === undefined || image === "") throw new Error("Falta RELAYER_IMAGE: la imagen que se va a probar.");
  const server = env.GITHUB_SERVER_URL;
  const repository = env.GITHUB_REPOSITORY;
  const repositoryUrl = server && repository ? `${server}/${repository}` : undefined;
  return {
    dir: resolve(dir),
    envFile: resolve(cwd, env.BOOT_ENV_FILE || ".env"),
    url: (env.BOOT_URL || "http://127.0.0.1:8080").replace(/\/$/, ""),
    image,
    horizonUrl: (env.HORIZON_URL || "https://horizon-testnet.stellar.org").replace(/\/$/, ""),
    useDocker: env.BOOT_DOCKER !== "0",
    logFile: env.BOOT_RELAYER_LOG || undefined,
    commit: env.GITHUB_SHA || undefined,
    repositoryUrl,
    runUrl: repositoryUrl && env.GITHUB_RUN_ID ? `${repositoryUrl}/actions/runs/${env.GITHUB_RUN_ID}` : undefined,
  };
}

interface SourceView {
  kind: string;
  contractId: string;
  startLedger: number;
  lastLedger: number | null;
}

interface Snapshot {
  /** Cuándo terminó `check` (ms). El proceso de después del reinicio tiene que haber nacido más tarde. */
  checkedAt: number;
  audit: { count: number; head: string };
  batchId: string;
  inviteId: number;
  sources: SourceView[];
  throughLedger: number;
  databaseReadyLines: number;
}

interface BootState {
  /** La cuenta de un solo uso (su clave pública). */
  admin: string;
  operator: { keyId: string; publicKey: string; secretFile: string };
  audience: string;
  territoryId: string;
  image: string;
  preparedAt: string;
  before?: Snapshot;
}

export const PHASES = ["prepare", "check", "recheck", "restore"] as const;
export type Phase = (typeof PHASES)[number];

const statePath = (settings: BootSettings): string => join(settings.dir, "state.json");
const evidencePath = (settings: BootSettings): string => join(settings.dir, "compose-boot.json");
const expert = (account: string): string => `https://stellar.expert/explorer/testnet/account/${account}`;

function readState(settings: BootSettings): BootState {
  return JSON.parse(readFileSync(statePath(settings), "utf8")) as BootState;
}

function writeState(settings: BootSettings, state: BootState): void {
  writeFileSync(statePath(settings), `${JSON.stringify(state, null, 2)}\n`);
}

/** Añade a la evidencia lo de una fase. Se escribe también cuando la fase falla. */
export function recordPhase(settings: BootSettings, phase: Phase, checks: Checklist, values: Record<string, unknown>): void {
  let evidence: Record<string, unknown> = {};
  try {
    evidence = JSON.parse(readFileSync(evidencePath(settings), "utf8")) as Record<string, unknown>;
  } catch {
    /* la primera fase: todavía no existe */
  }
  const phases = isRecord(evidence.phases) ? evidence.phases : {};
  const results: CheckResult[] = checks.results;
  phases[phase] = { at: new Date().toISOString(), ok: results.every((r) => r.ok), checks: results, warnings: checks.warnings, ...values };
  const next = {
    what: "Test de arranque del despliegue de referencia de raiz-relayer (Docker Compose, testnet, sin secretos)",
    commit: settings.commit ?? null,
    repository: settings.repositoryUrl ?? null,
    run: settings.runUrl ?? null,
    image: settings.image,
    relayerVersion: packageVersion(),
    schemaVersion: expectedSchemaVersion(),
    ...evidence,
    phases,
  };
  writeFileSync(evidencePath(settings), `${JSON.stringify(next, null, 2)}\n`);
}

/** La versión de esquema de este commit: la de su última migración. */
export function expectedSchemaVersion(): number {
  return MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;
}

/** El archivo de despliegue de CI: el de testnet, con la cuenta de un solo uso como admin. */
export function ciDeployments(base: Record<string, unknown>, admin: string): Record<string, unknown> {
  const { admin_identity: _identity, ...rest } = base;
  return { ...rest, admin };
}

/* ── prepare ───────────────────────────────────────────────────────────────── */

export async function prepare(settings: BootSettings, checks: Checklist): Promise<void> {
  mkdirSync(settings.dir, { recursive: true });

  const account = Keypair.random();
  const admin = account.publicKey();
  await fundWithFriendbot(admin);
  await waitFor(
    "la cuenta de un solo uso existe en la red",
    async () => ((await http("GET", `${settings.horizonUrl}/accounts/${admin}`)).status === 200 ? true : undefined),
    { timeoutMs: 60_000, everyMs: 3_000 },
  );
  checks.expect("cuenta de un solo uso", true, `${admin}, fondeada con friendbot (${expert(admin)})`);

  const base = JSON.parse(readFileSync(new URL("../../config/deployments.testnet.json", import.meta.url), "utf8")) as Record<string, unknown>;
  const deploymentsFile = join(settings.dir, BOOT_DEPLOYMENTS_FILE);
  // Lo lee el usuario `node` del contenedor por un montaje: tiene que poder leerlo cualquiera.
  writeNewFile(deploymentsFile, `${JSON.stringify(ciDeployments(base, admin), null, 2)}\n`, 0o644);
  checks.expect("archivo de despliegue de CI", true, `${deploymentsFile}: los contratos de testnet, con esa cuenta como admin`);

  const secretFile = join(settings.dir, "operator.key");
  const operator = await createOperatorKey(secretFile, BOOT_OPERATOR_KEY_ID);
  checks.expect("llave de operador", true, `${BOOT_OPERATOR_KEY_ID} (${operator.publicKey}), creada con invites keygen`);

  writeNewFile(
    settings.envFile,
    relayerEnvFile({
      NETWORK: "testnet",
      RELAYER_ADMIN_SECRET: account.secret(),
      OPERATOR_KEYS: `[${operator.entry}]`,
      RELAYER_IMAGE: settings.image,
    }),
    0o600,
  );
  checks.expect("archivo .env de Compose", true, `${settings.envFile}: NETWORK, RELAYER_ADMIN_SECRET, OPERATOR_KEYS y RELAYER_IMAGE`);

  writeState(settings, {
    admin,
    operator: { keyId: BOOT_OPERATOR_KEY_ID, publicKey: operator.publicKey, secretFile },
    audience: `testnet:${admin}`,
    territoryId: BOOT_TERRITORY,
    image: settings.image,
    preparedAt: new Date().toISOString(),
  });
}

/* ── lo que comparten check y recheck ──────────────────────────────────────── */

const access = (settings: BootSettings, state: BootState): OperatorAccess => ({
  url: settings.url,
  keyId: state.operator.keyId,
  audience: state.audience,
  secretFile: state.operator.secretFile,
});

/** `GET /v1/live`: cuándo nació el proceso que contesta, según su `uptimeSeconds`. */
async function processStart(settings: BootSettings): Promise<number | undefined> {
  const reply = await http("GET", `${settings.url}/v1/live`, { timeoutMs: 5_000 });
  const uptime = at(reply.body, "uptimeSeconds");
  if (reply.status !== 200 || at(reply.body, "ok") !== true || typeof uptime !== "number") return undefined;
  return Date.now() - uptime * 1_000;
}

async function healthWhenOk(settings: BootSettings): Promise<Record<string, unknown>> {
  return waitFor(
    "GET /v1/health con ok: true",
    async () => {
      const reply = await http("GET", `${settings.url}/v1/health`, { timeoutMs: 12_000 });
      return reply.status === 200 && isRecord(reply.body) && reply.body.ok === true ? reply.body : undefined;
    },
    { timeoutMs: 120_000, everyMs: 5_000 },
  );
}

function expectHealth(checks: Checklist, health: Record<string, unknown>, state: BootState): void {
  checks.expect("/v1/health: ok", health.ok === true, "ok: true");
  checks.expect("/v1/health: red", health.network === "testnet", `network: ${String(health.network)}`);
  checks.expect(
    "/v1/health: protocolo verificado",
    health.protocolVerified === true,
    `protocolVerified: ${String(health.protocolVerified)} (la red va por el protocolo ${String(health.protocolVersion)})`,
  );
  checks.expect("/v1/health: cuenta", health.admin === state.admin, `admin: ${String(health.admin)}`);
  checks.expect(
    "/v1/health: firmante autorizado",
    health.signer === state.admin && health.signerAuthorized === true,
    `signer: ${String(health.signer)}, signerAuthorized: ${String(health.signerAuthorized)}`,
  );
  checks.expect("/v1/health: versión", health.version === packageVersion(), `version: ${String(health.version)} (package.json: ${packageVersion()})`);
  checks.expect(
    "/v1/health: invitaciones",
    at(health, "invites.enabled") === true && at(health, "invites.audience") === state.audience,
    `invites.enabled: ${String(at(health, "invites.enabled"))}, invites.audience: ${String(at(health, "invites.audience"))}`,
  );
  checks.expect("/v1/health: índice de eventos encendido", at(health, "events.enabled") === true, `events.enabled: ${String(at(health, "events.enabled"))}`);
}

interface IndexView {
  throughLedger: number | null;
  sources: SourceView[];
  gapCount: number;
}

/** `GET /v1/events`: no toca la red, así que contesta aunque Stellar no lo haga. */
async function readIndex(settings: BootSettings): Promise<IndexView | undefined> {
  const reply = await http("GET", `${settings.url}/v1/events?limit=1`, { timeoutMs: 10_000 });
  if (reply.status !== 200 || !isRecord(reply.body)) return undefined;
  const { throughLedger, sources, gapCount } = reply.body;
  if (!Array.isArray(sources) || typeof gapCount !== "number") return undefined;
  return {
    throughLedger: typeof throughLedger === "number" ? throughLedger : null,
    sources: sources.filter(isRecord).map((s) => ({
      kind: String(s.kind),
      contractId: String(s.contractId),
      startLedger: Number(s.startLedger),
      lastLedger: typeof s.lastLedger === "number" ? s.lastLedger : null,
    })),
    gapCount,
  };
}

/** Espera a que el índice tenga leído hasta más allá de `beyond` (o, sin él, a que haya leído algo). */
async function indexBeyond(settings: BootSettings, what: string, beyond: number | null): Promise<IndexView & { throughLedger: number }> {
  return waitFor(
    what,
    async () => {
      const index = await readIndex(settings);
      if (index === undefined || index.throughLedger === null) return undefined;
      return beyond === null || index.throughLedger > beyond ? { ...index, throughLedger: index.throughLedger } : undefined;
    },
    { timeoutMs: 150_000, everyMs: 5_000 },
  );
}

function relayerLog(settings: BootSettings): Record<string, unknown>[] | undefined {
  if (settings.useDocker) return parseJsonLines(dockerOk(["compose", "logs", "--no-color", "--no-log-prefix", "relayer"]));
  if (settings.logFile !== undefined) return parseJsonLines(readFileSync(settings.logFile, "utf8"));
  return undefined;
}

/** El log del relayer: cuántas veces abrió la base, con qué versión de esquema, y si algo fue grave. */
function expectLog(checks: Checklist, settings: BootSettings, atLeastStarts: number): number {
  const log = relayerLog(settings);
  if (log === undefined) {
    checks.warn("sin Docker y sin BOOT_RELAYER_LOG: no se miró el log del relayer");
    return 0;
  }
  const ready = log.filter((line) => line.msg === "base de datos lista");
  const versions = [...new Set(ready.map((line) => line.schemaVersion))];
  checks.expect(
    "log: versión de esquema",
    ready.length >= atLeastStarts && versions.length === 1 && versions[0] === expectedSchemaVersion(),
    `«base de datos lista» ${ready.length} ${ready.length === 1 ? "vez" : "veces"}, con schemaVersion ${versions.join(", ") || "(ninguna)"}; la de este commit es ${expectedSchemaVersion()}`,
  );
  const fatal = log.filter((line) => typeof line.level === "number" && line.level >= 60);
  checks.expect("log: nada fatal", fatal.length === 0, fatal.length === 0 ? "ninguna línea de nivel fatal" : `fatal: ${fatal.map((l) => String(l.msg)).join(" | ")}`);
  const errors = log.filter((line) => line.level === 50);
  if (errors.length > 0) checks.warn(`el log tiene ${errors.length} líneas de error: ${[...new Set(errors.map((l) => String(l.msg)))].join(" | ")}`);
  return ready.length;
}

/** El contenedor que corre, no lo que dice el archivo: con qué restricciones lo arrancó Docker. */
function expectHardening(checks: Checklist): string {
  const id = dockerOk(["compose", "ps", "-q", "relayer"]).trim();
  checks.expect("contenedor: en marcha", /^[0-9a-f]{12,}$/.test(id), id === "" ? "docker compose ps no lo encuentra" : id.slice(0, 12));
  const inspected = (JSON.parse(dockerOk(["inspect", id])) as unknown[])[0];

  const user = at(inspected, "Config.User");
  const uid = dockerOk(["compose", "exec", "-T", "relayer", "id", "-u"]).trim();
  checks.expect("contenedor: usuario sin privilegios", user === "node" && uid !== "" && uid !== "0", `usuario ${String(user)}, uid ${uid}`);

  /* En su propia carpeta, donde `node` sí tiene permiso: si falla es porque la raíz es de solo lectura. */
  const touchHome = docker(["compose", "exec", "-T", "relayer", "touch", "/home/node/prueba"]);
  checks.expect(
    "contenedor: raíz de solo lectura",
    at(inspected, "HostConfig.ReadonlyRootfs") === true && touchHome.code !== 0 && /read-only/i.test(touchHome.stderr),
    `ReadonlyRootfs: ${String(at(inspected, "HostConfig.ReadonlyRootfs"))}; escribir en /home/node ${touchHome.code === 0 ? "se pudo" : `falla (${touchHome.stderr.trim().slice(0, 120)})`}`,
  );

  const tmpfs = at(inspected, "HostConfig.Tmpfs");
  const touchTmp = docker(["compose", "exec", "-T", "relayer", "touch", "/tmp/prueba"]);
  checks.expect("contenedor: /tmp en memoria", isRecord(tmpfs) && "/tmp" in tmpfs && touchTmp.code === 0, `Tmpfs: ${JSON.stringify(tmpfs)}; escribir en /tmp ${touchTmp.code === 0 ? "se puede" : "falla"}`);

  const capDrop = at(inspected, "HostConfig.CapDrop");
  const capAdd = at(inspected, "HostConfig.CapAdd");
  checks.expect(
    "contenedor: sin capacidades",
    Array.isArray(capDrop) && capDrop.includes("ALL") && (capAdd === null || (Array.isArray(capAdd) && capAdd.length === 0)) && at(inspected, "HostConfig.Privileged") === false,
    `CapDrop: ${JSON.stringify(capDrop)}, CapAdd: ${JSON.stringify(capAdd)}, Privileged: ${String(at(inspected, "HostConfig.Privileged"))}`,
  );

  const securityOpt = at(inspected, "HostConfig.SecurityOpt");
  checks.expect(
    "contenedor: no-new-privileges",
    Array.isArray(securityOpt) && securityOpt.some((opt) => opt === "no-new-privileges:true" || opt === "no-new-privileges"),
    `SecurityOpt: ${JSON.stringify(securityOpt)}`,
  );

  const bindings = at(inspected, "HostConfig.PortBindings");
  const hostIps = isRecord(bindings)
    ? Object.values(bindings).flatMap((list) => (Array.isArray(list) ? list.map((binding) => String(at(binding, "HostIp"))) : []))
    : [];
  checks.expect("contenedor: puerto solo en 127.0.0.1", hostIps.length > 0 && hostIps.every((ip) => ip === "127.0.0.1"), `PortBindings: ${JSON.stringify(bindings)}`);

  const mounts = at(inspected, "Mounts");
  const data = Array.isArray(mounts) ? mounts.find((mount) => at(mount, "Destination") === "/data") : undefined;
  checks.expect(
    "contenedor: la base en un volumen con nombre",
    at(data, "Type") === "volume" && at(data, "Name") === "raiz-relayer-data",
    `/data: tipo ${String(at(data, "Type"))}, volumen ${String(at(data, "Name"))}`,
  );
  return id;
}

function expectImageLabels(checks: Checklist, settings: BootSettings): void {
  const inspected = (JSON.parse(dockerOk(["image", "inspect", settings.image])) as unknown[])[0];
  /* Las claves de las etiquetas llevan puntos: se leen directamente, no con `at`. */
  const labels = at(inspected, "Config.Labels");
  const read = (name: string): unknown => (isRecord(labels) ? labels[`org.opencontainers.image.${name}`] : undefined);
  checks.expect("imagen: etiqueta de versión", read("version") === packageVersion(), `version: ${String(read("version"))}`);
  checks.expect("imagen: etiqueta de licencia", read("licenses") === "Apache-2.0", `licenses: ${String(read("licenses"))}`);
  if (settings.commit !== undefined) checks.expect("imagen: etiqueta de revisión", read("revision") === settings.commit, `revision: ${String(read("revision"))}`);
  if (settings.repositoryUrl !== undefined) checks.expect("imagen: etiqueta de fuente", read("source") === settings.repositoryUrl, `source: ${String(read("source"))}`);
}

/* ── check ─────────────────────────────────────────────────────────────────── */

export async function check(settings: BootSettings, checks: Checklist): Promise<Record<string, unknown>> {
  const state = readState(settings);

  await waitFor("GET /v1/live", () => processStart(settings), { timeoutMs: 180_000, everyMs: 3_000 });
  checks.expect("/v1/live", true, "200, ok: true");

  const health = await healthWhenOk(settings);
  expectHealth(checks, health, state);

  if (settings.useDocker) {
    const migrateLog = dockerOk(["compose", "logs", "--no-color", "--no-log-prefix", "migrate"]);
    const migrated = /esquema migrado de la versión (\d+) a la (\d+)\./.exec(migrateLog);
    const current = /ya está al día \(versión (\d+) del esquema\)/.exec(migrateLog);
    const reached = Number(migrated?.[2] ?? current?.[1] ?? Number.NaN);
    checks.expect(
      "servicio migrate: versión de esquema",
      reached === expectedSchemaVersion(),
      migrated ? `migró de la ${migrated[1]} a la ${migrated[2]}` : current ? `ya estaba en la ${current[1]}` : `no dijo a qué versión llegó: ${migrateLog.trim().slice(0, 200)}`,
    );
    expectImageLabels(checks, settings);
  }
  const databaseReadyLines = expectLog(checks, settings, 1);

  const first = await indexBeyond(settings, "el índice de eventos tiene cursor", null);
  const second = await indexBeyond(settings, "el cursor del índice avanza", first.throughLedger);
  checks.expect("índice de eventos: el cursor avanza", second.throughLedger > first.throughLedger, `throughLedger: ${first.throughLedger} y después ${second.throughLedger}`);
  if (second.gapCount > 0) checks.warn(`el índice anotó ${second.gapCount} huecos en una base nueva`);

  const batch = await issueInvites(access(settings, state), state.territoryId, 1);
  const listed = await listBatch(access(settings, state), batch.batchId);
  const invite = listed[0];
  checks.expect(
    "operador: emite un código y lo ve en la lista",
    listed.length === 1 && invite?.status === "issued",
    `lote ${batch.batchId}: ${listed.length} invitación, estado ${String(invite?.status)}`,
  );

  /* Leído después de emitir: el punto de control incluye ese evento. */
  const after = await healthWhenOk(settings);
  const count = at(after, "audit.count");
  const head = at(after, "audit.head");
  checks.expect("auditoría: punto de control", typeof count === "number" && count >= 2 && typeof head === "string", `audit.count: ${String(count)}, audit.head: ${String(head)}`);

  let container: string | null = null;
  if (settings.useDocker) {
    container = expectHardening(checks);
    const id = container;
    await waitFor(
      "HEALTHCHECK de la imagen",
      async () => (dockerOk(["inspect", "--format", "{{.State.Health.Status}}", id]).trim() === "healthy" ? true : undefined),
      { timeoutMs: 150_000, everyMs: 5_000 },
    );
    checks.expect("contenedor: HEALTHCHECK de la imagen", true, "healthy");
  }

  state.before = {
    checkedAt: Date.now(),
    audit: { count: count as number, head: head as string },
    batchId: batch.batchId,
    inviteId: invite?.id as number,
    sources: second.sources,
    throughLedger: second.throughLedger,
    databaseReadyLines,
  };
  writeState(settings, state);
  return {
    account: { publicKey: state.admin, expert: expert(state.admin) },
    health: { protocolVersion: health.protocolVersion, version: health.version },
    index: { first: first.throughLedger, second: second.throughLedger, sources: second.sources, gaps: second.gapCount },
    audit: state.before.audit,
    container,
  };
}

/* ── recheck ───────────────────────────────────────────────────────────────── */

export async function recheck(settings: BootSettings, checks: Checklist): Promise<Record<string, unknown>> {
  const state = readState(settings);
  const before = state.before;
  if (before === undefined) throw new Error("state.json no trae lo que dejó `check`: corre antes ese paso.");

  /* Un proceso que nació después de que `check` terminara: el de antes ya no es. */
  const startedAt = await waitFor(
    "el relayer vuelve a contestar, y es un proceso nuevo",
    async () => {
      const start = await processStart(settings);
      return start !== undefined && start >= before.checkedAt - 2_000 ? start : undefined;
    },
    { timeoutMs: 240_000, everyMs: 3_000 },
  );
  checks.expect("reinicio: el proceso es otro", true, `nació ${Math.round((startedAt - before.checkedAt) / 1_000)} s después de la primera pasada`);

  const health = await healthWhenOk(settings);
  expectHealth(checks, health, state);

  const readyLines = expectLog(checks, settings, before.databaseReadyLines + 1);

  const listed = await listBatch(access(settings, state), before.batchId);
  const invite = listed[0];
  checks.expect(
    "estado: la invitación sigue ahí",
    listed.length === 1 && invite?.id === before.inviteId && invite.status === "issued",
    `lote ${before.batchId}: ${listed.length} invitación, id ${String(invite?.id)}, estado ${String(invite?.status)}`,
  );

  const count = at(health, "audit.count");
  checks.expect("estado: la auditoría no perdió eventos", typeof count === "number" && count >= before.audit.count, `audit.count: ${String(count)} (antes ${before.audit.count})`);
  if (settings.useDocker) {
    const checkpoint = `${before.audit.count}:${before.audit.head}`;
    const verify = docker(["compose", "exec", "-T", "relayer", "node", "dist/cli.js", "audit", "verify", "--checkpoint", checkpoint]);
    checks.expect(
      "estado: el punto de control sigue en la cadena de auditoría",
      verify.code === 0 && verify.stdout.includes("sigue en la cadena"),
      verify.code === 0 ? `audit verify --checkpoint ${checkpoint}: íntegra` : `audit verify salió con código ${verify.code}: ${verify.stderr.trim().slice(0, 300)}`,
    );

    /* El respaldo, como lo haría quien opera: con el relayer encendido y desde
     * dentro del contenedor, que solo puede escribir en /data y en /tmp. */
    const backup = docker(["compose", "exec", "-T", "relayer", "node", "dist/cli.js", "backup", "/data/compose-boot.snapshot"]);
    const sum = docker(["compose", "exec", "-T", "relayer", "sh", "-c", "cd /data && sha256sum -c compose-boot.snapshot.sha256"]);
    checks.expect(
      "respaldo: se escribe con el relayer encendido y su checksum cuadra",
      backup.code === 0 && sum.code === 0,
      backup.code !== 0
        ? `backup salió con código ${backup.code}: ${backup.stderr.trim().slice(0, 300)}`
        : sum.code !== 0
          ? `sha256sum -c salió con código ${sum.code}: ${sum.stderr.trim().slice(0, 300)}`
          : "backup /data/compose-boot.snapshot y sha256sum -c: bien",
    );
  }

  const index = await indexBeyond(settings, "el cursor del índice sigue avanzando", before.throughLedger);
  const same = before.sources.every((was) => {
    const now = index.sources.find((s) => s.kind === was.kind && s.contractId === was.contractId);
    return now !== undefined && now.startLedger === was.startLedger && now.lastLedger !== null && was.lastLedger !== null && now.lastLedger >= was.lastLedger;
  });
  checks.expect(
    "estado: las fuentes del índice son las mismas y no retroceden",
    same && index.sources.length === before.sources.length,
    index.sources.map((s) => `${s.kind} desde ${s.startLedger} hasta ${String(s.lastLedger)}`).join("; "),
  );
  checks.expect("índice de eventos: el cursor avanza después del reinicio", index.throughLedger > before.throughLedger, `throughLedger: ${before.throughLedger} antes, ${index.throughLedger} ahora`);

  return {
    restartedAfterSeconds: Math.round((startedAt - before.checkedAt) / 1_000),
    index: { throughLedger: index.throughLedger, sources: index.sources },
    audit: { count, head: at(health, "audit.head") },
    databaseReadyLines: readyLines,
  };
}

/* ── restore ───────────────────────────────────────────────────────────────── */

/** Corre los comandos uno tras otro y se detiene en el primero que falla. Devuelve lo que imprimieron. */
function runDocumented(checks: Checklist, name: string, commands: readonly string[]): string {
  const outputs: string[] = [];
  for (const command of commands) {
    const run = shell(command);
    if (run.code !== 0) {
      checks.expect(name, false, `«${command}» salió con código ${run.code}: ${(run.stderr.trim() || run.stdout.trim()).slice(-400)}`);
    }
    outputs.push(run.stdout);
  }
  checks.expect(name, true, `${commands.length} comandos de docs/deployment.md, todos con código 0`);
  return outputs.join("\n");
}

export async function restore(settings: BootSettings, checks: Checklist): Promise<Record<string, unknown>> {
  const state = readState(settings);
  const before = state.before;
  if (before === undefined) throw new Error("state.json no trae lo que dejó `check`: corre antes ese paso.");
  if (!settings.useDocker) throw new Error("La fase `restore` corre los comandos de Docker Compose de la documentación: no hay forma de hacerla sin Docker.");
  const file = BOOT_BACKUP_FILE;

  try {
    /* Cómo está la base cuando se saca el respaldo. Nadie más le escribe: el índice avanza, la auditoría no. */
    const atBackup = await healthWhenOk(settings);
    const count = at(atBackup, "audit.count");
    const head = at(atBackup, "audit.head");
    const indexAtBackup = await indexBeyond(settings, "el índice de eventos tiene cursor", null);
    if (typeof count !== "number" || typeof head !== "string") throw new Error("/v1/health no trae la auditoría: no hay con qué comparar después de restaurar.");

    runDocumented(checks, "respaldo: con los comandos de la documentación, y el checksum cuadra fuera del volumen", backupCommands(file));

    /* Algo que pasa después del respaldo y que la restauración tiene que deshacer. */
    const later = await issueInvites(access(settings, state), state.territoryId, 1);
    const afterIssue = await healthWhenOk(settings);
    const laterCount = at(afterIssue, "audit.count");
    const laterHead = at(afterIssue, "audit.head");
    checks.expect(
      "después del respaldo: otra invitación, y la auditoría crece",
      typeof laterCount === "number" && laterCount > count && typeof laterHead === "string" && laterHead !== head,
      `lote ${later.batchId}; audit.count: ${count} en el respaldo, ${String(laterCount)} ahora`,
    );

    const stoppedAt = Date.now();
    const output = runDocumented(checks, "restauración: con los comandos de la documentación", restoreCommands(file));
    const kept = /la base anterior quedó guardada en (\/data\/relayer\.db\.pre-restore-\S+)/.exec(output);
    checks.expect(
      "restauración: `restore` dice qué restauró y dónde guardó la base que había",
      output.includes("Base restaurada en /data/relayer.db") && kept !== null,
      kept !== null ? `Base restaurada en /data/relayer.db; la anterior, en ${kept[1]}` : `no lo dijo: ${output.trim().slice(-300)}`,
    );

    const startedAt = await waitFor(
      "el relayer vuelve a contestar, y es un proceso nuevo",
      async () => {
        const start = await processStart(settings);
        return start !== undefined && start >= stoppedAt - 2_000 ? start : undefined;
      },
      { timeoutMs: 240_000, everyMs: 3_000 },
    );
    checks.expect("restauración: el relayer arranca con la base restaurada", true, `nació ${Math.round((startedAt - stoppedAt) / 1_000)} s después de pararlo`);

    const health = await healthWhenOk(settings);
    expectHealth(checks, health, state);
    checks.expect(
      "restauración: la auditoría es la del respaldo",
      at(health, "audit.count") === count && at(health, "audit.head") === head,
      `audit.count: ${String(at(health, "audit.count"))} (en el respaldo ${count}; antes de restaurar ${String(laterCount)}); la cabeza ${at(health, "audit.head") === head ? "es la misma" : "es otra"}`,
    );

    const listed = await listBatch(access(settings, state), before.batchId);
    const invite = listed[0];
    checks.expect(
      "restauración: la invitación de antes del respaldo sigue ahí",
      listed.length === 1 && invite?.id === before.inviteId && invite.status === "issued",
      `lote ${before.batchId}: ${listed.length} invitación, id ${String(invite?.id)}, estado ${String(invite?.status)}`,
    );
    const gone = await listBatch(access(settings, state), later.batchId);
    checks.expect("restauración: la invitación emitida después del respaldo ya no está", gone.length === 0, `lote ${later.batchId}: ${gone.length} invitaciones`);

    const verify = docker(["compose", "exec", "-T", "relayer", "node", "dist/cli.js", "audit", "verify", "--checkpoint", `${count}:${head}`]);
    checks.expect(
      "restauración: el punto de control del respaldo sigue en la cadena de auditoría",
      verify.code === 0 && verify.stdout.includes("sigue en la cadena"),
      verify.code === 0 ? `audit verify --checkpoint ${count}:${head}: íntegra` : `audit verify salió con código ${verify.code}: ${verify.stderr.trim().slice(0, 300)}`,
    );
    const verifyLater = docker(["compose", "exec", "-T", "relayer", "node", "dist/cli.js", "audit", "verify", "--checkpoint", `${String(laterCount)}:${String(laterHead)}`]);
    checks.expect(
      "restauración: un punto de control posterior al respaldo ya no cuadra, y se dice",
      verifyLater.code === 1 && verifyLater.stderr.includes("NO cuadra con el punto de control"),
      `audit verify --checkpoint ${String(laterCount)}:… salió con código ${verifyLater.code}: ${verifyLater.stderr.trim().split("\n")[0]?.slice(0, 200) ?? ""}`,
    );

    const files = dockerOk(["compose", "exec", "-T", "relayer", "ls", "/data"]).split("\n").map((name) => name.trim());
    const saved = kept?.[1]?.replace("/data/", "") ?? "";
    checks.expect(
      "restauración: la base que había queda guardada en el volumen, con su checksum",
      saved !== "" && files.includes(saved) && files.includes(`${saved}.sha256`),
      `en /data: ${files.filter((name) => name.includes("pre-restore")).join(", ") || "(ninguna copia pre-restore)"}`,
    );

    const readyLines = expectLog(checks, settings, before.databaseReadyLines + 2);

    const index = await indexBeyond(settings, "el cursor del índice avanza después de restaurar", indexAtBackup.throughLedger);
    const same = before.sources.every((was) => index.sources.some((now) => now.kind === was.kind && now.contractId === was.contractId && now.startLedger === was.startLedger));
    checks.expect(
      "restauración: el índice retoma desde su cursor, con las mismas fuentes",
      same && index.sources.length === before.sources.length && index.throughLedger > indexAtBackup.throughLedger,
      `throughLedger: ${indexAtBackup.throughLedger} al respaldar, ${index.throughLedger} ahora`,
    );

    return {
      backup: { file, audit: { count, head } },
      afterBackup: { batchId: later.batchId, audit: { count: laterCount } },
      restartedAfterSeconds: Math.round((startedAt - stoppedAt) / 1_000),
      replacedDatabase: kept?.[1] ?? null,
      audit: { count: at(health, "audit.count"), head: at(health, "audit.head") },
      index: { throughLedger: index.throughLedger },
      databaseReadyLines: readyLines,
    };
  } finally {
    /* La copia del respaldo que quedó junto a compose.yaml: es la base de una pasada de CI y no se guarda. */
    rmSync(file, { force: true });
    rmSync(`${file}.sha256`, { force: true });
  }
}

/** La evidencia, en Markdown: es lo que se ve en la página del run. */
export function summaryMarkdown(settings: BootSettings): string {
  let evidence: Record<string, unknown>;
  try {
    evidence = JSON.parse(readFileSync(evidencePath(settings), "utf8")) as Record<string, unknown>;
  } catch {
    return "### compose-boot\n\nNo hay evidencia: la pasada falló antes de empezar.\n";
  }
  const lines = [
    "### compose-boot",
    "",
    `Imagen \`${String(evidence.image)}\`, relayer ${String(evidence.relayerVersion)}, esquema ${String(evidence.schemaVersion)}, commit \`${String(evidence.commit)}\`.`,
    "",
  ];
  for (const phase of PHASES) {
    const report = at(evidence, `phases.${phase}`);
    if (!isRecord(report)) {
      lines.push(`**${phase}**: no corrió`, "");
      continue;
    }
    lines.push(`**${phase}**: ${report.ok === true ? "bien" : "FALLO"}`, "");
    for (const result of Array.isArray(report.checks) ? (report.checks as CheckResult[]) : []) {
      lines.push(`- ${result.ok ? "ok" : "**FALLO**"} · ${result.name}: ${result.detail}`);
    }
    for (const warning of Array.isArray(report.warnings) ? (report.warnings as string[]) : []) lines.push(`- aviso · ${warning}`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

/** Corre una fase y deja su evidencia, salga bien o mal. Devuelve el código de salida. */
export async function runPhase(phase: Phase, settings: BootSettings): Promise<number> {
  const checks = new Checklist();
  let values: Record<string, unknown> = {};
  try {
    console.log(`compose-boot ${phase}`);
    if (phase === "prepare") await prepare(settings, checks);
    else if (phase === "check") values = await check(settings, checks);
    else if (phase === "recheck") values = await recheck(settings, checks);
    else values = await restore(settings, checks);
    console.log(`compose-boot ${phase}: ${checks.results.length} comprobaciones, todas bien`);
    return 0;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!checks.results.some((r) => !r.ok)) checks.results.push({ name: phase, ok: false, detail: message });
    console.error(`compose-boot ${phase}: FALLO. ${message}`);
    return 1;
  } finally {
    recordPhase(settings, phase, checks, values);
  }
}
