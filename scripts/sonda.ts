/**
 * sonda.ts — ¿esta versión del relayer entiende la red REAL? Sin secretos.
 *
 *   npm run sonda                      # testnet (RPC_URL / HORIZON_URL opcionales)
 *   SONDA_OUT=sonda.json npm run sonda # además escribe el resultado en JSON
 *
 * Por qué existe: los tests unitarios corren contra un RPC falso, así que no
 * pueden ver que la red cambió de protocolo y el SDK del lockfile ya no
 * decodifica sus ledgers. Eso pasó con el Protocolo 30 y `/v1/health` estuvo
 * semanas en 503 sin que nada en CI se enterara. La sonda ejecuta contra la
 * red los mismos caminos que usa el servicio:
 *
 *   1. getHealth + getNetwork (JSON plano)         → lo que lee /v1/health
 *   2. networkInfo() del propio relayer            → la función de producción
 *   3. getLatestLedger() DECODIFICANDO el ledger   → canario de XDR del SDK
 *   4. GET /v1/health por HTTP (app real, en memoria, firmante desechable)
 *   5. get_merchant por simulación                 → canario del camino de simulación
 *   6. la lectura previa del canje de una invitación: mint_resident simulada,
 *      para una dirección nueva y para un territorio que no existe. Con
 *      SONDA_RESIDENTE=<dirección que ya es residente>, también para ella
 *   7. las lecturas con las que la recuperación decide qué pasó con un sobre
 *      (src/journal/resolve.ts): los tests las fingen; aquí responde la red
 *   8. el índice de eventos: el indexador de producción (src/events) contra el
 *      `getEvents` de la red, sobre una base en memoria. Lee desde lo más
 *      antiguo que conserva el RPC hasta la punta, vuelve a preguntar en la
 *      punta, y con un punto de partida anterior a la retención comprueba que
 *      queda anotado el hueco. Como el Pool y el Treasury pueden no haber
 *      emitido nada esta semana, lee además los `transfer` del SAC de USDC con
 *      el mismo filtro: eventos de verdad, que tienen que pasar las
 *      comprobaciones de cabecera y quedar anotados como no decodificables (no
 *      son pagos). Los tests usan un RPC de mentira que imita lo que aquí se mide
 *   9. TTL de las instancias y del código de los contratos de deployments,
 *      y qué tendría que restaurar (y cuánto costaría) una llamada real
 *
 * No firma ni envía nada. `loadConfig` exige una clave: se usa una ALEATORIA
 * generada aquí, aunque el entorno traiga RELAYER_SIGNER_SECRET o su nombre
 * anterior, RELAYER_ADMIN_SECRET (se descarta: con las dos y distintas, la
 * configuración no carga); por eso el health de la sonda dice
 * `signerAuthorized: false` (esperado).
 *
 * Código de salida: 1 si falla cualquier comprobación (el relayer no podría
 * operar, o no se pudo leer el estado). El TTL del punto 9 se informa y, si a
 * alguna entrada le quedan menos de 14 días, se marca como aviso sin fallar;
 * con SONDA_TTL_MIN_DIAS > 0 sí falla por debajo de esos días (así el job
 * programado avisa ANTES de que el estado se archive).
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { BASE_FEE, Contract, Keypair, TransactionBuilder, rpc as sdkRpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { buildApp } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import { migrate } from "../src/db/migrate.js";
import { openMemoryDatabase } from "../src/db/open.js";
import { RelayerError } from "../src/errors.js";
import { parseCursor } from "../src/events/cursor.js";
import { EventIndexer, START_MARGIN_LEDGERS, type SourceReport } from "../src/events/indexer.js";
import { eventSourcesFor } from "../src/events/sources.js";
import { EventStore } from "../src/events/store.js";
import { RETENTION_MARGIN_SECONDS, historyCovers } from "../src/journal/resolve.js";
import { createLogger } from "../src/logger.js";
import { createClients } from "../src/stellar/client.js";
import { addressToScVal, bytes32FromHex, bytes32ToScVal } from "../src/stellar/encode.js";
import { VERIFIED_PROTOCOL, assertCanMintResident, chainHistory, merchantExists, networkInfo } from "../src/stellar/reads.js";
import { createStellarService } from "../src/stellar/service.js";

/** Versión INSTALADA del SDK (el paquete no exporta su package.json: se lee del disco). */
const sdkVersion = (
  JSON.parse(readFileSync(new URL("../node_modules/@stellar/stellar-sdk/package.json", import.meta.url), "utf8")) as { version: string }
).version;

type Status = "ok" | "aviso" | "fallo";
interface Check {
  id: string;
  title: string;
  status: Status;
  detail: string;
  data?: Record<string, unknown>;
}

const checks: Check[] = [];
/** Cuántos ledgers hacia atrás se leen los `transfer` del SAC de USDC (unas 3 h): suficientes para que haya alguno. */
const CONTROL_WINDOW_LEDGERS = 2_000;
const inActions = process.env.GITHUB_ACTIONS === "true";
const ttlMinDays = Number(process.env.SONDA_TTL_MIN_DIAS ?? "0");

function describe(e: unknown): string {
  if (e instanceof Error) {
    // fetch dice solo "fetch failed"; el motivo (ECONNREFUSED, ENOTFOUND…) va en `cause`.
    const cause = (e as { cause?: { code?: unknown; message?: unknown } }).cause;
    const why = typeof cause?.code === "string" ? cause.code : typeof cause?.message === "string" ? cause.message : undefined;
    return `${e.name}: ${e.message}${why ? ` (${why})` : ""}`;
  }
  if (typeof e === "object" && e !== null) {
    try {
      return JSON.stringify(e).slice(0, 400);
    } catch {
      return Object.prototype.toString.call(e);
    }
  }
  return String(e);
}

/** Tres intentos con espera: un parpadeo de la red pública no debe poner el job en rojo. */
async function retrying<T>(fn: () => Promise<T>, attempts = 3, waitMs = 2_500): Promise<T> {
  let last: unknown;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (i < attempts) await new Promise((resolve) => setTimeout(resolve, waitMs * i));
    }
  }
  throw last;
}

async function check(
  id: string,
  title: string,
  run: () => Promise<{ status?: Status; detail: string; data?: Record<string, unknown> }>,
): Promise<void> {
  let result: Check;
  try {
    const r = await run();
    result = { id, title, status: r.status ?? "ok", detail: r.detail, ...(r.data ? { data: r.data } : {}) };
  } catch (e) {
    result = { id, title, status: "fallo", detail: describe(e) };
  }
  checks.push(result);
  const mark = result.status === "ok" ? "✔" : result.status === "aviso" ? "▲" : "✘";
  console.log(`${mark} [${id}] ${title}\n    ${result.detail.replace(/\n/g, "\n    ")}`);
  if (inActions && result.status !== "ok") {
    const level = result.status === "fallo" ? "error" : "warning";
    console.log(`::${level} title=sonda ${id}::${title} — ${result.detail.replace(/\n/g, " · ")}`);
  }
}

function days(ledgers: number, secondsPerLedger: number): number {
  return Math.round(((ledgers * secondsPerLedger) / 86_400) * 10) / 10;
}

/** "180 d", o en horas si no llega a un día ("1 h"). */
function duration(ledgers: number, secondsPerLedger: number): string {
  const seconds = ledgers * secondsPerLedger;
  return seconds >= 86_400 ? `${days(ledgers, secondsPerLedger)} d` : `${Math.round((seconds / 3_600) * 10) / 10} h`;
}

async function main(): Promise<void> {
  // Clave desechable: nunca la del entorno. La sonda no firma nada.
  const { config } = loadConfig({
    ...process.env,
    NETWORK: process.env.NETWORK ?? "testnet",
    RELAYER_SIGNER_SECRET: Keypair.random().secret(),
    RELAYER_ADMIN_SECRET: undefined,
    LOG_LEVEL: "silent",
  });
  const logger = createLogger("silent");
  const clients = createClients(config);
  const server = clients.rpc;

  console.log(
    `sonda raiz-relayer ${config.version} · @stellar/stellar-sdk ${sdkVersion} · Node ${process.version}\n` +
      `red: ${config.network} · RPC: ${config.rpcUrl} · protocolo verificado: ${VERIFIED_PROTOCOL}\n`,
  );

  let protocolVersion = 0;
  let latestLedger = 0;
  let secondsPerLedger = 5; // se sustituye por el valor medido en cuanto se conoce

  await check("rpc.getHealth", "el RPC se declara healthy (JSON plano, sin XDR)", async () => {
    const h = await retrying(() => server.getHealth());
    latestLedger = h.latestLedger;
    return {
      detail: `status=${h.status} latestLedger=${h.latestLedger} oldestLedger=${h.oldestLedger} retención=${h.ledgerRetentionWindow} ledgers`,
      data: { ...h },
    };
  });

  await check("rpc.getNetwork", "el RPC es de la red configurada", async () => {
    const n = await retrying(() => server.getNetwork());
    protocolVersion = Number(n.protocolVersion);
    if (n.passphrase !== config.networkPassphrase) {
      return { status: "fallo", detail: `passphrase "${n.passphrase}" ≠ "${config.networkPassphrase}"` };
    }
    const ahead = protocolVersion > VERIFIED_PROTOCOL;
    return {
      status: ahead ? "aviso" : "ok",
      detail:
        `protocolVersion=${protocolVersion}` +
        (ahead ? ` — la red va por delante del protocolo verificado (${VERIFIED_PROTOCOL}): si el resto de la sonda pasa, sube VERIFIED_PROTOCOL` : ""),
      data: { protocolVersion, passphrase: n.passphrase },
    };
  });

  await check("rpc.getVersionInfo", "versión del nodo RPC (informativo)", async () => {
    const v = await retrying(() => server.getVersionInfo());
    return { detail: `rpc=${v.version} core=${v.captiveCoreVersion} protocolo=${v.protocolVersion}`, data: { ...v } };
  });

  await check("relayer.networkInfo", "networkInfo() — la lectura de red de /v1/health", async () => {
    const info = await retrying(() => networkInfo(server, config.networkPassphrase, logger));
    return { detail: `protocolVersion=${info.protocolVersion} latestLedger=${info.latestLedger}`, data: { ...info } };
  });

  await check("sdk.getLatestLedger", "el SDK instalado decodifica el último ledger (cabecera + metadatos del cierre)", async () => {
    const l = await retrying(() => server.getLatestLedger());
    const header = l.headerXdr;
    return {
      detail:
        `sequence=${l.sequence} ledgerVersion=${header.ledgerVersion} closeTime=${String(l.closeTime)} ` +
        `scpValue.ext=${header.scpValue.ext.type} metadatos=${l.metadataXdr.type}`,
      data: { sequence: l.sequence, ledgerVersion: header.ledgerVersion, scpValueExt: header.scpValue.ext.type, closeMeta: l.metadataXdr.type },
    };
  });

  await check("relayer.health", "GET /v1/health responde 200 ok:true contra la red real", async () => {
    const service = createStellarService({ config, signerKeypair: Keypair.random(), logger, clients });
    const app = await buildApp({ config, service, logger });
    try {
      const res = await retrying(async () => {
        const r = await app.inject({ method: "GET", url: "/v1/health" });
        if (r.statusCode !== 200) throw new Error(`HTTP ${r.statusCode}: ${r.body.slice(0, 300)}`);
        return r;
      });
      const body = res.json() as {
        ok: boolean;
        protocolVersion: number;
        protocolVerified: boolean;
        signerAuthorized: boolean | null;
        faucet: { enabled: boolean; adminUsdcStroops: string };
        version: string;
      };
      if (body.ok !== true) return { status: "fallo", detail: `ok=${String(body.ok)}` };
      return {
        detail:
          `ok=true version=${body.version} protocolVersion=${body.protocolVersion} protocolVerified=${String(body.protocolVerified)} ` +
          `faucet.enabled=${String(body.faucet.enabled)} adminUsdcStroops=${body.faucet.adminUsdcStroops} ` +
          `signerAuthorized=${String(body.signerAuthorized)} (false es lo esperado: la sonda usa una clave desechable)`,
        data: { ...body },
      };
    } finally {
      await app.close();
    }
  });

  await check("relayer.simulacion", "lectura por simulación: Pool.get_merchant de una dirección nueva → no existe", async () => {
    const exists = await retrying(() => merchantExists(server, config, Keypair.random().publicKey(), logger));
    return exists
      ? { status: "aviso", detail: "la simulación pide restaurar entradas del Pool (estado archivado): revisa el TTL" }
      : { detail: "simulate + eventos de diagnóstico decodificados; Pool responde MerchantNotFound (#4)" };
  });

  await check("canje.lecturaPrevia", "lectura previa del canje de una invitación: Governance.mint_resident simulada, sin firmar", async () => {
    // Un territorio de verdad: el primero que devuelve Pool.list_barrios().
    const account = await retrying(() => server.getAccount(config.signerAccount));
    const listTx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: config.networkPassphrase })
      .addOperation(new Contract(config.contracts.pool).call("list_barrios"))
      .setTimeout(config.txTimeoutSeconds)
      .build();
    const listed = await retrying(() => server.simulateTransaction(listTx));
    if (!sdkRpc.Api.isSimulationSuccess(listed)) {
      return { status: "aviso", detail: "no se pudo leer la lista de barrios (Pool.list_barrios no simula limpio): revisa el TTL" };
    }
    const barrios = ((scValToNative(listed.result?.retval ?? xdr.ScVal.scvVoid()) as unknown[] | null) ?? [])
      .filter((b): b is Uint8Array => b instanceof Uint8Array)
      .map((b) => Buffer.from(b).toString("hex"));
    const barrio = barrios[0];
    if (barrio === undefined) return { status: "aviso", detail: "el Pool no tiene ningún barrio registrado: no hay territorio con el que probar" };

    /** Lo que responde la lectura previa: "ok", o el código con el que rechaza el canje. */
    const preflight = (resident: string, barrioHex: string): Promise<string> =>
      retrying(async () => {
        try {
          const args = [addressToScVal(config.signerAccount), addressToScVal(resident), bytes32ToScVal(bytes32FromHex(barrioHex))];
          await assertCanMintResident(server, config, args, logger);
          return "ok";
        } catch (e) {
          // Un rechazo del contrato es una respuesta; solo se reintenta lo que es de la red.
          if (e instanceof RelayerError && e.code !== "RPC_UNREACHABLE") return e.code;
          throw e;
        }
      });

    const fresh = await preflight(Keypair.random().publicKey(), barrio);
    const nowhere = await preflight(Keypair.random().publicKey(), randomBytes(32).toString("hex"));
    const known = process.env.SONDA_RESIDENTE;
    const resident = known === undefined || known === "" ? undefined : await preflight(known, barrio);

    const problems: string[] = [];
    if (fresh !== "ok") problems.push(`una dirección nueva en un barrio que existe debería pasar, y responde ${fresh}`);
    if (nowhere !== "BARRIO_ADMIN_NOT_SET") problems.push(`un territorio que no existe debería dar BARRIO_ADMIN_NOT_SET, y responde ${nowhere}`);
    if (resident !== undefined && resident !== "ALREADY_RESIDENT") {
      problems.push(`la dirección de SONDA_RESIDENTE debería dar ALREADY_RESIDENT, y responde ${resident}`);
    }
    return {
      status: problems.length > 0 ? "fallo" : "ok",
      detail:
        problems.length > 0
          ? problems.join("\n")
          : `dirección nueva en ${barrio.slice(0, 8)}… → pasa · territorio que no existe → BARRIO_ADMIN_NOT_SET (#4)` +
            (resident === undefined ? " · residente ya inscrito: sin comprobar (SONDA_RESIDENTE no está)" : " · residente ya inscrito → ALREADY_RESIDENT (#5)"),
      data: { barrio, fresh, nowhere, resident: resident ?? null },
    };
  });

  await check("recuperacion.lecturas", "las lecturas con las que la recuperación decide qué pasó con un sobre", async () => {
    const positive = (value: unknown): number | undefined => {
      const n = typeof value === "string" || typeof value === "number" ? Number(value) : Number.NaN;
      return Number.isFinite(n) && n > 0 ? n : undefined;
    };
    const problems: string[] = [];
    const warnings: string[] = [];
    const history = chainHistory(server, clients.horizon);
    const unknownHash = randomBytes(32).toString("hex");

    // Reglas 2 y 3: de un hash que la red no conoce, NOT_FOUND con la hora del último ledger y la del más antiguo.
    const got = await retrying(() => server.getTransaction(unknownHash));
    const latestClose = positive(got.latestLedgerCloseTime);
    const oldestClose = positive(got.oldestLedgerCloseTime);
    if (got.status !== sdkRpc.Api.GetTransactionStatus.NOT_FOUND) problems.push(`getTransaction de un hash al azar dijo ${String(got.status)}`);
    if (latestClose === undefined) problems.push("getTransaction no trae la hora del último ledger (latestLedgerCloseTime)");
    if (oldestClose === undefined) problems.push("getTransaction no trae la hora del ledger más antiguo (oldestLedgerCloseTime): la regla 3 no podría aplicarse nunca");
    if (positive(got.latestLedger) === undefined) problems.push("getTransaction no trae el número del último ledger (latestLedger)");

    // El respaldo de la hora, cuando la respuesta anterior no la trae.
    const health = (await retrying(() => server.getHealth())) as { latestLedgerCloseTime?: unknown };
    if (positive(health.latestLedgerCloseTime) === undefined) warnings.push("getHealth no trae latestLedgerCloseTime: no hay respaldo para la hora de la red");

    // ¿La historia del RPC cubriría un sobre firmado ahora mismo?
    const retentionDays = latestClose !== undefined && oldestClose !== undefined ? Math.round(((latestClose - oldestClose) / 86_400) * 10) / 10 : undefined;
    if (oldestClose !== undefined && !historyCovers(oldestClose, { createdAt: Date.now() })) {
      warnings.push(`la historia del RPC empieza hace menos de ${RETENTION_MARGIN_SECONDS} s: la regla 3 no se aplicaría a un sobre de ahora`);
    }
    // El reloj de ESTA máquina contra el de la red (la regla 3 tolera una hora de adelanto).
    const skewSeconds = latestClose === undefined ? undefined : Math.round(Date.now() / 1000 - latestClose);
    if (skewSeconds !== undefined && Math.abs(skewSeconds) > 300) warnings.push(`el reloj de esta máquina se aleja ${skewSeconds} s del último cierre de la red`);

    // Regla 4: la secuencia de la cuenta firmante, con el ledger de la misma respuesta.
    const account = await retrying(() => history.accountSequence(config.signerAccount));
    if (account.sequence === undefined || !/^\d+$/.test(account.sequence)) problems.push("getLedgerEntries no devolvió la secuencia de la cuenta firmante");
    if (!Number.isSafeInteger(account.ledger) || account.ledger <= 0) problems.push("getLedgerEntries no dice de qué ledger es la lectura (latestLedger)");

    // Reglas 4 y 5: Horizon no conoce un hash al azar (404 → "no la conozco") y sí una transacción real de la cuenta.
    if ((await retrying(() => history.transaction(unknownHash))) !== undefined) problems.push("Horizon dice conocer un hash al azar");
    const page = await retrying(() => clients.horizon.transactions().forAccount(config.signerAccount).order("desc").limit(1).call());
    const realHash = page.records[0]?.hash;
    let real: { successful: boolean; ledger: number } | undefined;
    if (realHash === undefined) {
      warnings.push("la cuenta firmante no tiene transacciones en Horizon: no se pudo probar la lectura por hash");
    } else {
      real = await retrying(() => history.transaction(realHash));
      if (real === undefined) problems.push(`Horizon listó ${realHash.slice(0, 8)}… y después dijo no conocerla`);
    }

    const detail =
      `getTransaction(hash al azar)=${String(got.status)} · historia del RPC: ${retentionDays ?? "?"} d · ` +
      `reloj local − último cierre: ${skewSeconds ?? "?"} s\n` +
      `secuencia de la cuenta firmante leída en el ledger ${account.ledger} · Horizon: hash al azar → no la conoce` +
      (real === undefined ? "" : `; ${realHash?.slice(0, 8)}… → ledger ${real.ledger}, ${real.successful ? "exitosa" : "fallida"}`);
    const notes = [...problems, ...warnings];
    return {
      status: problems.length > 0 ? "fallo" : warnings.length > 0 ? "aviso" : "ok",
      detail: notes.length > 0 ? `${detail}\n${notes.join("\n")}` : detail,
      data: { status: got.status, retentionDays, skewSeconds, accountLedger: account.ledger, horizonTransaction: real ?? null },
    };
  });

  await check("eventos.indice", "el indexador de eventos contra el getEvents de la red: hasta la punta, en la punta, con un hueco y con eventos reales", async () => {
    const sources = eventSourcesFor(config.contracts);
    const problems: string[] = [];
    const warnings: string[] = [];
    /**
     * Lo que el indexador escribe en su log. Un `error` es algo que el índice no
     * acepta (un cursor o un evento que no cuadran): aquí siempre es un problema.
     * Un `warn` es un fallo que el indexador reintenta, o el aviso de un hueco o de
     * un evento que no supo leer: cuenta según lo que se esté comprobando.
     */
    const recorder = () => {
      const errors: string[] = [];
      const warns: string[] = [];
      let undecodable = 0;
      const text = (fields: unknown, message?: string): string => {
        const f = (typeof fields === "object" && fields !== null ? fields : {}) as { kind?: unknown; code?: unknown; err?: unknown };
        return `${String(f.kind ?? "")} ${message ?? String(fields)}${f.code === undefined ? "" : ` [${String(f.code)}]`}${f.err === undefined ? "" : ` — ${describe(f.err)}`}`.trim();
      };
      return {
        errors,
        warns,
        undecodable: (): number => undecodable,
        logger: {
          debug: (): void => undefined,
          info: (): void => undefined,
          warn: (fields: unknown, message?: string): void => {
            if (typeof (fields as { eventId?: unknown } | null)?.eventId === "string") undecodable += 1;
            else warns.push(text(fields, message));
          },
          error: (fields: unknown, message?: string): void => {
            errors.push(text(fields, message));
          },
        },
      };
    };
    const memoryStore = (): EventStore => {
      const db = openMemoryDatabase();
      migrate(db);
      return new EventStore(db);
    };
    /**
     * Pasadas hasta que ninguna fuente se queda a medias: una pasada tiene un tope
     * de páginas. Un fallo se reintenta hasta tres veces, con espera, como el resto
     * de la sonda: un parpadeo de la red pública no debe poner el job en rojo.
     */
    const run = async (indexer: EventIndexer): Promise<{ reports: SourceReport[]; pages: number; inserted: number }> => {
      let reports: SourceReport[] = [];
      let pages = 0;
      let inserted = 0;
      let failures = 0;
      for (let pass = 0; pass < 8; pass += 1) {
        reports = await indexer.tick();
        pages += reports.reduce((sum, r) => sum + r.pages, 0);
        inserted += reports.reduce((sum, r) => sum + r.inserted, 0);
        if (reports.some((r) => r.outcome === "failed")) {
          failures += 1;
          if (failures >= 3) break;
          await new Promise((resolve) => setTimeout(resolve, 2_500 * failures));
        } else if (!reports.some((r) => r.outcome === "behind")) {
          break;
        }
      }
      return { reports, pages, inserted };
    };
    const outcomes = (reports: SourceReport[]): string => reports.map((r) => `${r.kind} ${r.outcome}`).join(", ");

    // 1. Desde lo más antiguo que conserva el RPC (con margen) hasta la punta.
    const range = await retrying(() => server.getHealth());
    const store = memoryStore();
    const main = recorder();
    const indexer = new EventIndexer({ rpc: server, store, sources, logger: main.logger });
    const first = await run(indexer);
    if (first.reports.length !== sources.length || first.reports.some((r) => r.outcome !== "caught-up")) {
      problems.push(`la primera lectura no llegó a la punta (${outcomes(first.reports)}): ${main.warns.join(" | ")}`);
    }
    for (const r of first.reports) {
      if (r.outcome === "caught-up" && (r.lastLedger === null || r.lastLedger < range.latestLedger)) {
        problems.push(`${r.kind}: leyó hasta ${String(r.lastLedger)} y la punta estaba en ${range.latestLedger}`);
      }
    }
    const started = store.sources();
    if (started.length !== sources.length) problems.push(`se esperaban ${sources.length} fuentes y hay ${started.length}`);
    for (const s of started) {
      // El cursor que devuelve el RPC cuando una página no se llena: el final del último ledger recorrido.
      const position = s.cursor === null ? undefined : parseCursor(s.cursor);
      if (position === undefined) problems.push(`${s.kind}: el cursor ${String(s.cursor)} no tiene la forma esperada`);
      else if (!position.endOfLedger && first.inserted === 0) problems.push(`${s.kind}: sin eventos, el cursor ${String(s.cursor)} debería ser un final de ledger`);
      if (s.startLedger < range.oldestLedger) problems.push(`${s.kind}: empezó en ${s.startLedger}, antes de lo que conserva el RPC (${range.oldestLedger})`);
    }
    if (store.gapCount() !== 0) problems.push(`la lectura dentro de lo que conserva el RPC anotó ${store.gapCount()} huecos: ${JSON.stringify(store.gaps(undefined, 3))}`);

    // 2. En la punta: unos segundos después el mismo cursor sigue sirviendo, y no retrocede.
    await new Promise((resolve) => setTimeout(resolve, 7_000));
    const again = await run(indexer);
    indexer.stop();
    if (again.reports.some((r) => r.outcome !== "caught-up" && r.outcome !== "waiting")) {
      problems.push(`la segunda lectura, en la punta, no terminó bien (${outcomes(again.reports)}): ${main.warns.join(" | ")}`);
    }
    for (const r of again.reports) {
      const before = first.reports.find((f) => f.kind === r.kind)?.lastLedger ?? 0;
      if (r.lastLedger !== null && r.lastLedger < before) problems.push(`${r.kind}: el cursor retrocedió de ${before} a ${r.lastLedger}`);
    }
    problems.push(...main.errors);

    // 3. Un punto de partida que el RPC ya no conserva: tiene que quedar un hueco, y solo uno, con el rango que falta.
    const gapStore = memoryStore();
    const gapLog = recorder();
    const [firstSource] = sources;
    const gapIndexer = new EventIndexer({ rpc: server, store: gapStore, sources: firstSource === undefined ? [] : [firstSource], startLedger: 1, logger: gapLog.logger });
    const withGap = await run(gapIndexer);
    gapIndexer.stop();
    const gaps = gapStore.gaps();
    const gap = gaps[0];
    if (withGap.reports[0]?.outcome !== "caught-up") {
      problems.push(`con el punto de partida en el ledger 1 la lectura no llegó a la punta (${outcomes(withGap.reports)}): ${gapLog.warns.join(" | ")}`);
    } else if (gaps.length !== 1 || gap === undefined || gap.reason !== "retention" || gap.fromLedger !== 1) {
      problems.push(`con el punto de partida en el ledger 1 se esperaba un hueco por retención desde el 1 y hay ${JSON.stringify(gaps)}`);
    } else if (gap.toLedger < range.oldestLedger - 1 || gap.toLedger > range.oldestLedger + START_MARGIN_LEDGERS + 100) {
      problems.push(`el hueco llega hasta ${gap.toLedger}, lejos de lo más antiguo que conserva el RPC (${range.oldestLedger})`);
    }
    problems.push(...gapLog.errors);

    // 4. Con eventos de verdad. Lo anterior puede pasar sin haber visto un solo evento: ni el Pool ni el
    //    Treasury tienen por qué haber emitido algo esta semana. El SAC de USDC sí tiene movimiento, así que se
    //    leen sus `transfer` con el mismo filtro, como si fueran pagos. Tienen que pasar las comprobaciones de
    //    cabecera (id, ledger, hora, transacción) y, como no son pagos, quedar anotados sin detener la lectura.
    //    Es un contrato ajeno: si el RPC no lo deja leer, es un aviso; si lo leído no cuadra, es un fallo.
    const controlStore = memoryStore();
    const controlLog = recorder();
    const control = new EventIndexer({
      rpc: server,
      store: controlStore,
      sources: [{ contractId: config.contracts.usdc_sac, kind: "payment", schemaVersion: 1, topic: "transfer" }],
      startLedger: Math.max(range.oldestLedger + START_MARGIN_LEDGERS, range.latestLedger - CONTROL_WINDOW_LEDGERS),
      logger: controlLog.logger,
    });
    const withEvents = await run(control);
    control.stop();
    const read = controlLog.undecodable();
    const controlGaps = controlStore.gaps();
    problems.push(...controlLog.errors.map((e) => `con los transfer del SAC de USDC: ${e}`));
    if (withEvents.inserted !== 0) problems.push(`${withEvents.inserted} transfer del SAC de USDC se guardaron como si fueran pagos`);
    if (controlGaps.some((g) => g.reason !== "undecodable")) {
      problems.push(`con los transfer del SAC de USDC se esperaban solo huecos "undecodable" y hay ${JSON.stringify(controlGaps.slice(0, 3))}`);
    }
    if (read > 0 && controlStore.gapCount() === 0) problems.push("los transfer del SAC de USDC no dejaron ningún hueco anotado");
    if (controlLog.errors.length === 0 && withEvents.reports[0]?.outcome !== "caught-up") {
      warnings.push(`no se pudo comprobar con eventos reales: la lectura de los transfer del SAC de USDC no llegó a la punta (${outcomes(withEvents.reports)}): ${controlLog.warns.join(" | ")}`);
    } else if (read === 0 && controlLog.errors.length === 0) {
      warnings.push(`no se pudo comprobar con eventos reales: el SAC de USDC no emitió ningún transfer en los últimos ${CONTROL_WINDOW_LEDGERS} ledgers`);
    }

    const perSource = first.reports.map((r) => `${r.kind}: hasta el ledger ${String(r.lastLedger)}`).join(" · ");
    const detail =
      `${first.pages} páginas desde el ledger ${started[0]?.startLedger ?? "?"} (el RPC conserva ${range.oldestLedger}–${range.latestLedger}) · ${perSource}\n` +
      `${first.inserted + again.inserted} eventos decodificados · ${store.gapCount()} huecos · en la punta, 7 s después: ${again.reports.map((r) => `${r.kind} ${r.outcome} (${String(r.lastLedger)})`).join(", ")}\n` +
      `con el punto de partida en el ledger 1: ${gap === undefined ? "sin hueco" : `hueco ${gap.fromLedger}–${gap.toLedger} (${gap.reason})`}\n` +
      `con eventos reales (transfer del SAC de USDC, mismo filtro): ${read} leídos y anotados como no decodificables en ${controlStore.gapCount()} ledgers; ninguno guardado como pago`;
    const notes = [...problems, ...warnings];
    return {
      status: problems.length > 0 ? "fallo" : warnings.length > 0 ? "aviso" : "ok",
      detail: notes.length > 0 ? `${detail}\n${notes.join("\n")}` : detail,
      data: {
        oldestLedger: range.oldestLedger,
        latestLedger: range.latestLedger,
        pages: first.pages,
        events: first.inserted + again.inserted,
        sources: store.sources().map((s) => ({ kind: s.kind, startLedger: s.startLedger, lastLedger: s.lastLedger, cursor: s.cursor })),
        gap: gap ?? null,
        realEvents: { read, ledgers: controlStore.gapCount() },
        retried: main.warns.length + gapLog.warns.filter((w) => !w.includes("queda un hueco")).length + controlLog.warns.length,
      },
    };
  });

  await ttlReport(server, config, () => ({ latestLedger, secondsPerLedger }), (s) => (secondsPerLedger = s));

  const failed = checks.filter((c) => c.status === "fallo");
  const warned = checks.filter((c) => c.status === "aviso");
  console.log(
    `\nresultado: ${checks.length - failed.length - warned.length} ok · ${warned.length} avisos · ${failed.length} fallos` +
      (protocolVersion ? ` · red en protocolo ${protocolVersion}` : ""),
  );
  if (process.env.SONDA_OUT) {
    writeFileSync(
      process.env.SONDA_OUT,
      JSON.stringify(
        { ranAt: new Date().toISOString(), relayer: config.version, stellarSdk: sdkVersion, node: process.version, network: config.network, rpcUrl: config.rpcUrl, verifiedProtocol: VERIFIED_PROTOCOL, checks },
        (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v),
        2,
      ),
    );
    console.log(`resultado escrito en ${process.env.SONDA_OUT}`);
  }
  process.exitCode = failed.length > 0 ? 1 : 0;
}

/**
 * TTL real (medido, no calculado) de la instancia y del código de cada contrato.
 * Desde el Protocolo 23 una entrada archivada se restaura sola dentro de la
 * transacción que la toca, pero la restauración la paga quien firma esa
 * transacción y la entrada vuelve con el TTL mínimo: conviene extender antes.
 * Extender no requiere ser admin: cualquiera puede enviar ExtendFootprintTTL.
 */
async function ttlReport(
  server: sdkRpc.Server,
  config: Config,
  ctx: () => { latestLedger: number; secondsPerLedger: number },
  setCadence: (secondsPerLedger: number) => void,
): Promise<void> {
  await check("red.cadencia", "cadencia y límites de archivado de la red (para convertir ledgers en días)", async () => {
    const setting = (id: xdr.ConfigSettingId) => xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: id }));
    const res = await retrying(() =>
      server.getLedgerEntries(setting(xdr.ConfigSettingId.configSettingStateArchival), setting(xdr.ConfigSettingId.configSettingScpTiming)),
    );
    let archival: xdr.StateArchivalSettings | undefined;
    let targetMs: number | undefined;
    for (const entry of res.entries) {
      if (entry.val.type !== "configSetting") continue;
      const cs = entry.val.configSetting;
      if (cs.type === "configSettingStateArchival") archival = cs.stateArchivalSettings;
      if (cs.type === "configSettingScpTiming") targetMs = cs.contractScpTiming.ledgerTargetCloseTimeMilliseconds;
    }
    // Cadencia MEDIDA sobre la ventana de retención del RPC; el objetivo de la red es solo referencia.
    const { latestLedger } = ctx();
    const page = await retrying(() => server.getLedgers({ startLedger: latestLedger, pagination: { limit: 1 } }));
    const span = Number(page.latestLedger) - Number(page.oldestLedger);
    const measured = span > 0 ? (Number(page.latestLedgerCloseTime) - Number(page.oldestLedgerCloseTime)) / span : NaN;
    if (Number.isFinite(measured) && measured > 0) setCadence(measured);
    else if (targetMs) setCadence(targetMs / 1000);
    const s = ctx().secondsPerLedger;
    return {
      detail:
        `cadencia medida=${Number.isFinite(measured) ? measured.toFixed(3) : "n/d"} s/ledger sobre ${span} ledgers` +
        ` · objetivo de la red=${targetMs ?? "n/d"} ms` +
        (archival
          ? ` · maxEntryTtl=${archival.maxEntryTtl} (${duration(archival.maxEntryTtl, s)}) · minPersistentTtl=${archival.minPersistentTtl} (${duration(archival.minPersistentTtl, s)}) · minTemporaryTtl=${archival.minTemporaryTtl} (${duration(archival.minTemporaryTtl, s)})`
          : " · configuración de archivado no disponible"),
      data: {
        measuredSecondsPerLedger: Number.isFinite(measured) ? measured : null,
        targetCloseTimeMs: targetMs ?? null,
        maxEntryTtl: archival?.maxEntryTtl ?? null,
        minPersistentTtl: archival?.minPersistentTtl ?? null,
        minTemporaryTtl: archival?.minTemporaryTtl ?? null,
      },
    };
  });

  const roles = ["pool", "governance", "treasury", "rewards", "yield_adapter"] as const;
  await check("ttl.contratos", "TTL de la instancia y del código de cada contrato de deployments", async () => {
    const instanceKeys = roles.map((role) => new Contract(config.contracts[role]).getFootprint());
    const instances = await retrying(() => server.getLedgerEntries(...instanceKeys));
    const latest = instances.latestLedger;
    const s = ctx().secondsPerLedger;
    const b64 = (k: xdr.LedgerKey) => k.toXdr("base64");
    const found = new Map(instances.entries.map((e) => [b64(e.key), e]));

    // El código (Wasm) es otra entrada, con su propio TTL: se localiza por el hash que guarda la instancia.
    const codeKeyByRole = new Map<string, xdr.LedgerKey>();
    roles.forEach((role, i) => {
      const key = instanceKeys[i];
      const entry = key ? found.get(b64(key)) : undefined;
      if (entry?.val.type !== "contractData") return;
      const val = entry.val.contractData.val;
      if (val.type !== "scvContractInstance" || val.instance.executable.type !== "contractExecutableWasm") return;
      codeKeyByRole.set(role, xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: val.instance.executable.wasmHash })));
    });
    const codeKeys = [...new Map([...codeKeyByRole.values()].map((k) => [b64(k), k])).values()];
    const codes = codeKeys.length > 0 ? await retrying(() => server.getLedgerEntries(...codeKeys)) : { entries: [] };
    const foundCode = new Map(codes.entries.map((e) => [b64(e.key), e]));

    const rows: Array<Record<string, unknown>> = [];
    const lines: string[] = [];
    let minDays = Number.POSITIVE_INFINITY;
    const row = (role: string, kind: "instancia" | "código", entry: sdkRpc.Api.LedgerEntryResult | undefined) => {
      if (!entry || entry.liveUntilLedgerSeq === undefined) {
        // El RPC no la devuelve: no existe (o el nodo no sirve entradas archivadas).
        minDays = Math.min(minDays, 0);
        rows.push({ role, kind, live: false, found: false });
        lines.push(`${role.padEnd(14)} ${kind.padEnd(9)} el RPC no la devuelve (inexistente)`);
        return;
      }
      if (entry.liveUntilLedgerSeq === 0) {
        // Así devuelve el RPC una entrada ARCHIVADA: con su contenido y liveUntil = 0.
        minDays = Math.min(minDays, 0);
        rows.push({ role, kind, live: false, found: true, archived: true, liveUntilLedgerSeq: 0 });
        lines.push(`${role.padEnd(14)} ${kind.padEnd(9)} ARCHIVADA (liveUntil=0): la restaura, pagando, la primera transacción que la toque`);
        return;
      }
      const remaining = entry.liveUntilLedgerSeq - latest;
      const d = days(Math.max(remaining, 0), s);
      minDays = Math.min(minDays, remaining > 0 ? d : 0);
      rows.push({ role, kind, live: remaining > 0, liveUntilLedgerSeq: entry.liveUntilLedgerSeq, remainingLedgers: remaining, remainingDays: d });
      lines.push(
        `${role.padEnd(14)} ${kind.padEnd(9)} liveUntil=${entry.liveUntilLedgerSeq} ` +
          (remaining > 0 ? `quedan ${remaining} ledgers ≈ ${d} días` : `VENCIDO hace ${-remaining} ledgers (archivada)`),
      );
    };
    roles.forEach((role, i) => {
      const key = instanceKeys[i];
      row(role, "instancia", key ? found.get(b64(key)) : undefined);
      const codeKey = codeKeyByRole.get(role);
      if (codeKey) row(role, "código", foundCode.get(b64(codeKey)));
    });

    const below = ttlMinDays > 0 && minDays < ttlMinDays;
    const status: Status = below ? "fallo" : minDays < 14 ? "aviso" : "ok";
    return {
      status,
      detail:
        `ledger ${latest} · ${s.toFixed(3)} s/ledger\n${lines.join("\n")}` +
        (status !== "ok" ? `\nmínimo: ${minDays} días${below ? ` (< SONDA_TTL_MIN_DIAS=${ttlMinDays})` : " (< 14)"}: restaura y extiende el TTL (RestoreFootprint / ExtendFootprintTTL; los puede enviar cualquiera)` : ""),
      data: { latestLedger: latest, secondsPerLedger: s, entries: rows },
    };
  });

  await check("ttl.restauracion", "qué restauraría una llamada real: simulación de Pool.list_barrios()", async () => {
    // list_barrios no tiene argumentos y siempre resuelve: la simulación devuelve la
    // huella real y, desde el Protocolo 23, la lista de entradas archivadas que la
    // propia transacción restauraría (archivedSorobanEntries), con su coste.
    const account = await retrying(() => server.getAccount(config.signerAccount));
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: config.networkPassphrase })
      .addOperation(new Contract(config.contracts.pool).call("list_barrios"))
      .setTimeout(config.txTimeoutSeconds)
      .build();
    const sim = await retrying(() => server.simulateTransaction(tx));
    if (sdkRpc.Api.isSimulationError(sim)) return { status: "fallo", detail: `la simulación falla: ${sim.error.slice(0, 300)}` };
    if (sdkRpc.Api.isSimulationRestore(sim)) {
      return {
        status: "aviso",
        detail:
          `la simulación devuelve restorePreamble: la restauración no cabe en la misma transacción y hay que enviar antes un ` +
          `RestoreFootprint aparte (minResourceFee=${sim.restorePreamble.minResourceFee} stroops)`,
        data: { restorePreamble: true, restoreMinResourceFee: sim.restorePreamble.minResourceFee },
      };
    }
    const data = sim.transactionData.build();
    const archived = data.ext.type === "resourceExt" ? data.ext.resourceExt.archivedSorobanEntries : [];
    const { readOnly, readWrite } = data.resources.footprint;
    const fee = BigInt(sim.minResourceFee);
    const barrios = (scValToNative(sim.result?.retval ?? xdr.ScVal.scvVoid()) as unknown[] | null) ?? [];
    const ids = barrios.map((b) => (b instanceof Uint8Array ? Buffer.from(b).toString("hex") : String(b)));
    return {
      status: archived.length > 0 ? "aviso" : "ok",
      detail:
        `huella: ${readOnly.length} de lectura + ${readWrite.length} de escritura · a restaurar: ${archived.length} · ` +
        `minResourceFee=${fee} stroops (${Number(fee) / 1e7} XLM) · instrucciones=${data.resources.instructions} ` +
        `lecturaDisco=${data.resources.diskReadBytes} B escritura=${data.resources.writeBytes} B\n` +
        `barrios registrados: ${ids.length}${ids.length ? ` → ${ids.join(", ")}` : ""}` +
        (archived.length > 0 ? `\nla primera transacción real pagará esa restauración y las entradas volverán con el TTL mínimo de la red` : ""),
      data: {
        readOnly: readOnly.length,
        readWrite: readWrite.length,
        archivedToRestore: archived.length,
        minResourceFee: fee.toString(),
        instructions: data.resources.instructions,
        diskReadBytes: data.resources.diskReadBytes,
        writeBytes: data.resources.writeBytes,
        barrios: ids,
      },
    };
  });
}

main().catch((e: unknown) => {
  console.error(`sonda: error no controlado — ${describe(e)}`);
  process.exitCode = 1;
});
