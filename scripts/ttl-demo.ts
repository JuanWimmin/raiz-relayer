/**
 * ttl-demo.ts — restaura y extiende el estado en cadena de los contratos de
 * `deployments` (la demo pública), SIN la clave del admin.
 *
 *   npm run ttl:demo                         # plan: mide y dice qué haría; no envía nada
 *   npm run ttl:demo -- --apply              # restaura y extiende
 *   npm run ttl:demo -- --apply --dias 60    # objetivo de TTL (por defecto 45 días)
 *   TTL_OUT=ttl.json npm run ttl:demo        # además escribe el resultado en JSON
 *
 * Por qué sin clave: `RestoreFootprint` y `ExtendFootprintTTL` los puede enviar
 * cualquier cuenta; solo hay que pagar la tarifa. Con `--apply` se crea una
 * cuenta desechable, se fondea con friendbot y firma ella. El admin no interviene.
 *
 * Por qué hace falta: desde el Protocolo 23 una entrada archivada se restaura
 * sola dentro de la transacción que la toca, pero (1) esa restauración la paga
 * quien firma —el primer visitante que pague—, (2) vuelve con el TTL mínimo de la
 * red y (3) una lectura por simulación sobre algo archivado deja de ser "solo
 * lectura": lleva huella de escritura y hay clientes que entonces exigen firmante.
 *
 * Cómo descubre las claves, sin lista fija:
 *   1. Instancia y código (Wasm) de cada contrato de `deployments`.
 *   2. Huellas: simula las lecturas reales de los contratos (territorios,
 *      comercios, propuestas, ejecuciones, premios, posiciones) y se queda con
 *      las claves que cada simulación declara. Lo que la app lee es lo que se cuida.
 *   3. Unas pocas claves que solo tocan las escrituras (contadores y el admin de
 *      cada territorio), construidas a mano desde el `DataKey` de cada contrato.
 * Las entradas por persona (credencial, voto, puntos) no se enumeran: son
 * pequeñas y se restauran solas, por céntimos, cuando su dueña las usa.
 *
 * Solo toca entradas de NUESTROS contratos (y el saldo USDC del Pool). Las de
 * terceros que aparezcan en las huellas (Blend, el SAC) se informan y no se tocan.
 *
 * Todo o nada: si falla el descubrimiento o una lectura, no se envía nada. Si una
 * transacción falla a mitad, el proceso sale con código 1; volver a correrlo
 * completa lo que falte (no repite lo ya hecho). Al final relee todo y falla si
 * alguna entrada quedó por debajo del objetivo.
 */
import { writeFileSync } from "node:fs";
import {
  Account,
  Address,
  Contract,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  rpc as sdkRpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config.js";
import { createClients } from "../src/stellar/client.js";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const argValue = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const TARGET_DAYS = Number(argValue("--dias") ?? process.env.TTL_DIAS ?? "45");
const BUDGET_XLM = Number(argValue("--max-xlm") ?? process.env.TTL_MAX_XLM ?? "2000");
const INCLUSION_FEE = "10000"; // stroops por operación: holgado para no quedarse fuera con la red cargada
const MAX_ITEMS = 60; // tope al recorrer propuestas y ejecuciones por índice
const inActions = process.env.GITHUB_ACTIONS === "true";

type Kind = "instancia" | "código" | "dato";
interface Item {
  key: xdr.LedgerKey;
  id: string; // XDR base64 de la clave: identidad estable
  label: string;
  kind: Kind;
  ours: boolean;
  temporary: boolean;
  found?: boolean;
  liveUntil?: number;
  bytes?: number;
}
interface TxRecord {
  kind: "restore" | "extend";
  hash: string;
  ledger: number;
  feeCharged: string;
  keys: string[];
}

const log = (s = ""): void => console.log(s);
const xlm = (stroops: bigint): string => (Number(stroops) / 1e7).toFixed(4);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const b64 = (k: xdr.LedgerKey): string => k.toXdr("base64");
const hex = (u: Uint8Array): string => Buffer.from(u).toString("hex");

function describe(e: unknown): string {
  if (e instanceof Error) {
    const cause = (e as { cause?: { code?: unknown; message?: unknown } }).cause;
    const why = typeof cause?.code === "string" ? cause.code : typeof cause?.message === "string" ? cause.message : undefined;
    return `${e.name}: ${e.message}${why ? ` (${why})` : ""}`;
  }
  try {
    return JSON.stringify(e).slice(0, 500);
  } catch {
    return String(e);
  }
}

async function retrying<T>(fn: () => Promise<T>, attempts = 3, waitMs = 2_500): Promise<T> {
  let last: unknown;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (i < attempts) await sleep(waitMs * i);
    }
  }
  throw last;
}

/** Variante de un enum `#[contracttype]`: Vec[Symbol(nombre), ...valores]. */
const variant = (name: string, ...values: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), ...values]);
const bytes32 = (h: string): xdr.ScVal => xdr.ScVal.scvBytes(Buffer.from(h, "hex"));
const u64 = (n: number): xdr.ScVal => nativeToScVal(BigInt(n), { type: "u64" });

function dataKey(contractId: string, key: xdr.ScVal): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

/** Texto corto de un valor de clave: bytes → hex abreviado, direcciones abreviadas. */
function short(v: xdr.ScVal): string {
  if (v.type === "scvBytes") {
    const h = hex(v.bytes.toBytes());
    return h.length > 12 ? `${h.slice(0, 6)}…${h.slice(-2)}` : h;
  }
  if (v.type === "scvAddress") {
    const a = Address.fromScAddress(v.address).toString();
    return `${a.slice(0, 4)}…${a.slice(-4)}`;
  }
  if (v.type === "scvSymbol") return v.sym.toString();
  try {
    return String(scValToNative(v));
  } catch {
    return v.type;
  }
}

function keyText(key: xdr.ScVal): string {
  if (key.type === "scvLedgerKeyContractInstance") return "instancia";
  if (key.type === "scvVec" && key.vec && key.vec.length > 0) {
    const [head, ...rest] = key.vec;
    return rest.length > 0 ? `${head ? short(head) : "?"}(${rest.map(short).join(", ")})` : head ? short(head) : "?";
  }
  return short(key);
}

async function main(): Promise<void> {
  const { config } = loadConfig({
    ...process.env,
    NETWORK: process.env.NETWORK ?? "testnet",
    // Desechable: aquí nunca se usa la clave del relayer. Su nombre anterior se
    // descarta, porque con las dos variables y distintas la configuración no carga.
    RELAYER_SIGNER_SECRET: Keypair.random().secret(),
    RELAYER_ADMIN_SECRET: undefined,
    LOG_LEVEL: "silent",
  });
  const server = createClients(config).rpc;
  const roleById = new Map<string, string>(Object.entries(config.rolesByAddress));
  const ourRoles = ["pool", "governance", "treasury", "rewards", "yield_adapter"] as const;
  const ourIds = new Set<string>(ourRoles.map((r) => config.contracts[r]));

  log(`ttl-demo · red ${config.network} · RPC ${config.rpcUrl} · modo ${APPLY ? "APLICAR" : "plan (no envía nada)"} · objetivo ${TARGET_DAYS} días\n`);

  // ── Red: cadencia, límites de archivado y topes por transacción ──────────
  const health = (await retrying(() => server.getHealth())) as sdkRpc.Api.GetHealthResponse & {
    latestLedgerCloseTime?: string;
    oldestLedgerCloseTime?: string;
  };
  const spanLedgers = health.latestLedger - health.oldestLedger;
  const spanSeconds = Number(health.latestLedgerCloseTime) - Number(health.oldestLedgerCloseTime);
  const secondsPerLedger = spanLedgers > 0 && Number.isFinite(spanSeconds) && spanSeconds > 0 ? spanSeconds / spanLedgers : 5;
  const setting = (id: xdr.ConfigSettingId) => xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: id }));
  const settings = await retrying(() =>
    server.getLedgerEntries(setting(xdr.ConfigSettingId.configSettingStateArchival), setting(xdr.ConfigSettingId.configSettingContractLedgerCostV0)),
  );
  let maxEntryTtl = 0;
  let minPersistentTtl = 0;
  let txMaxWriteBytes = 0;
  let txMaxDiskReadBytes = 0;
  let txMaxWriteEntries = 0;
  for (const e of settings.entries) {
    if (e.val.type !== "configSetting") continue;
    const cs = e.val.configSetting;
    if (cs.type === "configSettingStateArchival") {
      maxEntryTtl = cs.stateArchivalSettings.maxEntryTtl;
      minPersistentTtl = cs.stateArchivalSettings.minPersistentTtl;
    }
    if (cs.type === "configSettingContractLedgerCostV0") {
      txMaxWriteBytes = cs.contractLedgerCost.txMaxWriteBytes;
      txMaxDiskReadBytes = cs.contractLedgerCost.txMaxDiskReadBytes;
      txMaxWriteEntries = cs.contractLedgerCost.txMaxWriteLedgerEntries;
    }
  }
  if (!maxEntryTtl || !txMaxWriteBytes) throw new Error("no se pudo leer la configuración de archivado y de costes de la red");
  const ledgersPerDay = 86_400 / secondsPerLedger;
  const targetLedgers = Math.min(Math.round(TARGET_DAYS * ledgersPerDay), maxEntryTtl - 1);
  const toDays = (ledgers: number): string => (ledgers / ledgersPerDay).toFixed(1);
  log(
    `red: ledger ${health.latestLedger} · ${secondsPerLedger.toFixed(3)} s/ledger · maxEntryTtl=${maxEntryTtl} (${toDays(maxEntryTtl)} d) · ` +
      `minPersistentTtl=${minPersistentTtl} (${toDays(minPersistentTtl)} d)\n` +
      `topes por transacción: escritura ${txMaxWriteBytes} B · lectura de disco ${txMaxDiskReadBytes} B · ${txMaxWriteEntries} entradas de escritura\n` +
      `objetivo: ${targetLedgers} ledgers ≈ ${toDays(targetLedgers)} días\n`,
  );

  // ── Descubrimiento ────────────────────────────────────────────────────────
  const items = new Map<string, Item>();
  const codeRoles = new Map<string, string[]>(); // hash hex → roles que usan ese Wasm
  const third = new Map<string, string>();

  function classify(key: xdr.LedgerKey, hint?: string): void {
    const id = b64(key);
    if (items.has(id) || third.has(id)) return;
    if (key.type === "contractData") {
      const cd = key.contractData;
      const contractId = Address.fromScAddress(cd.contract).toString();
      const role = roleById.get(contractId);
      const temporary = cd.durability.name === "temporary";
      const text = keyText(cd.key);
      const isInstance = cd.key.type === "scvLedgerKeyContractInstance";
      if (ourIds.has(contractId)) {
        items.set(id, { key, id, label: `${role ?? contractId.slice(0, 6)} · ${text}`, kind: isInstance ? "instancia" : "dato", ours: true, temporary });
        return;
      }
      // Saldo USDC de uno de nuestros contratos en el SAC: Balance(C…) con C… nuestro.
      if (contractId === config.contracts.usdc_sac && cd.key.type === "scvVec" && cd.key.vec?.[0]?.type === "scvSymbol" && cd.key.vec[0].sym.toString() === "Balance") {
        const holder = cd.key.vec[1];
        const holderId = holder?.type === "scvAddress" ? Address.fromScAddress(holder.address).toString() : "";
        if (ourIds.has(holderId)) {
          items.set(id, { key, id, label: `usdc_sac · saldo de ${roleById.get(holderId) ?? holderId.slice(0, 6)}`, kind: "dato", ours: true, temporary });
          return;
        }
      }
      third.set(id, `${role ?? contractId.slice(0, 8) + "…"} · ${text}${hint ? ` (vista en ${hint})` : ""}`);
      return;
    }
    if (key.type === "contractCode") {
      const h = hex(key.contractCode.hash.toBytes());
      const roles = codeRoles.get(h);
      if (roles) items.set(id, { key, id, label: `wasm ${h.slice(0, 8)}… (${roles.join(", ")})`, kind: "código", ours: true, temporary: false });
      else third.set(id, `wasm ${h.slice(0, 8)}… de terceros${hint ? ` (visto en ${hint})` : ""}`);
    }
    // Cuentas, trustlines y configuración no tienen TTL: se ignoran.
  }

  // 1) Instancias y su código.
  const instanceKeys = ourRoles.map((r) => new Contract(config.contracts[r]).getFootprint());
  const instances = await retrying(() => server.getLedgerEntries(...instanceKeys));
  const instanceByKey = new Map(instances.entries.map((e) => [b64(e.key), e]));
  ourRoles.forEach((role, i) => {
    const key = instanceKeys[i];
    if (!key) return;
    const entry = instanceByKey.get(b64(key));
    if (!entry || entry.val.type !== "contractData") throw new Error(`el contrato ${role} no existe en la red: ${config.contracts[role]}`);
    const val = entry.val.contractData.val;
    if (val.type === "scvContractInstance" && val.instance.executable.type === "contractExecutableWasm") {
      const h = hex(val.instance.executable.wasmHash.toBytes());
      codeRoles.set(h, [...(codeRoles.get(h) ?? []), role]);
    }
  });
  for (const key of instanceKeys) classify(key);
  for (const h of codeRoles.keys()) classify(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(h, "hex") })));

  // 2) Huellas de las lecturas reales.
  const simSource = new Account(config.signerAccount, "0"); // la simulación no valida la secuencia
  let simulations = 0;
  async function read(role: (typeof ourRoles)[number], method: string, ...callArgs: xdr.ScVal[]): Promise<unknown | undefined> {
    const tx = new TransactionBuilder(simSource, { fee: "100", networkPassphrase: config.networkPassphrase })
      .addOperation(new Contract(config.contracts[role]).call(method, ...callArgs))
      .setTimeout(60)
      .build();
    const sim = await retrying(() => server.simulateTransaction(tx));
    simulations += 1;
    if (sdkRpc.Api.isSimulationError(sim)) return undefined; // p. ej. "no existe": no aporta huella
    const hint = `${role}.${method}`;
    const fp = sim.transactionData.build().resources.footprint;
    for (const k of [...fp.readOnly, ...fp.readWrite]) classify(k, hint);
    if (sdkRpc.Api.isSimulationRestore(sim)) {
      const rp = sim.restorePreamble.transactionData.build().resources.footprint;
      for (const k of [...rp.readOnly, ...rp.readWrite]) classify(k, hint);
    }
    return sim.result ? scValToNative(sim.result.retval) : undefined;
  }

  const barrios = (((await read("pool", "list_barrios")) as Uint8Array[] | undefined) ?? []).map((b) => hex(b));
  if (barrios.length === 0) throw new Error("Pool.list_barrios() no devolvió territorios: no hay nada que cuidar o el contrato no responde");
  let merchants = 0;
  for (const b of barrios) {
    const id = bytes32(b);
    await read("pool", "get_barrio", id);
    merchants += (((await read("pool", "list_merchants", id)) as unknown[] | undefined) ?? []).length;
    await read("pool", "get_vault_shares", id);
    await read("governance", "get_resident_count", id);
    await read("governance", "list_active_proposals", id);
    await read("treasury", "get_execution_log", id);
    await read("treasury", "get_execution_count", id);
    await read("rewards", "list_rewards", id);
    await read("yield_adapter", "shares_of", id);
    // 3) Claves que solo tocan las escrituras, por territorio.
    classify(dataKey(config.contracts.governance, variant("Admin", id)));
    classify(dataKey(config.contracts.governance, variant("ResidentCount", id)));
    classify(dataKey(config.contracts.governance, variant("BarrioProposals", id)));
    classify(dataKey(config.contracts.treasury, variant("ExecutionCount", id)));
    classify(dataKey(config.contracts.treasury, variant("BarrioExecutions", id)));
    classify(dataKey(config.contracts.pool, variant("BarrioMerchants", id)));
  }
  await read("yield_adapter", "total_shares");
  let proposals = 0;
  for (let i = 0; i < MAX_ITEMS; i += 1) {
    if ((await read("governance", "get_proposal", u64(i))) === undefined) break;
    proposals += 1;
  }
  let executions = 0;
  for (let i = 0; i < MAX_ITEMS; i += 1) {
    const e = await read("treasury", "get_execution", u64(i));
    if (e === undefined || e === null) break;
    executions += 1;
  }
  for (const name of ["ProposalCount"]) classify(dataKey(config.contracts.governance, variant(name)));
  for (const name of ["TotalExecutions"]) classify(dataKey(config.contracts.treasury, variant(name)));
  for (const name of ["RewardCount", "RedemptionCount"]) classify(dataKey(config.contracts.rewards, variant(name)));
  log(
    `descubrimiento: ${simulations} simulaciones · ${barrios.length} territorios · ${merchants} comercios · ${proposals} propuestas · ` +
      `${executions} ejecuciones → ${items.size} claves nuestras, ${third.size} de terceros\n`,
  );

  // ── Estado de cada clave ──────────────────────────────────────────────────
  async function refresh(): Promise<number> {
    const all = [...items.values()];
    let latest = 0;
    for (let i = 0; i < all.length; i += 100) {
      const chunk = all.slice(i, i + 100);
      const res = await retrying(() => server.getLedgerEntries(...chunk.map((it) => it.key)));
      latest = res.latestLedger;
      const byKey = new Map(res.entries.map((e) => [b64(e.key), e]));
      for (const it of chunk) {
        const e = byKey.get(it.id);
        it.found = Boolean(e);
        it.liveUntil = e?.liveUntilLedgerSeq ?? 0;
        it.bytes = e ? e.val.toXdr().length : 0;
      }
    }
    return latest;
  }
  let latest = await refresh();
  const existing = (): Item[] => [...items.values()].filter((it) => it.found);
  const isArchived = (it: Item): boolean => (it.liveUntil ?? 0) === 0 || (it.liveUntil ?? 0) < latest;
  const remaining = (it: Item): number => (isArchived(it) ? 0 : (it.liveUntil ?? 0) - latest);
  const margin = Math.round(ledgersPerDay / 2); // medio día: no reextender por unos ledgers

  function table(title: string): void {
    log(title);
    const rows = existing().sort((a, b) => a.label.localeCompare(b.label));
    for (const it of rows) {
      const state = isArchived(it) ? "ARCHIVADA" : `${String(remaining(it)).padStart(8)} ledgers ≈ ${toDays(remaining(it)).padStart(6)} d`;
      log(`  ${it.kind.padEnd(9)} ${it.label.padEnd(46)} ${String(it.bytes).padStart(6)} B  ${state}`);
    }
    const missing = [...items.values()].filter((it) => !it.found).length;
    if (missing > 0) log(`  (${missing} claves previstas no existen en la red: no se tocan)`);
    log();
  }
  table(`estado en el ledger ${latest}:`);
  if (third.size > 0) {
    log(`entradas de terceros en las huellas (se informan, no se tocan): ${third.size}`);
    for (const label of [...third.values()].slice(0, 12)) log(`  ${label}`);
    if (third.size > 12) log(`  … y ${third.size - 12} más`);
    log();
  }

  const toRestore = existing().filter((it) => isArchived(it) && !it.temporary);
  const lostTemporary = existing().filter((it) => isArchived(it) && it.temporary);
  const needsExtend = (it: Item): boolean => remaining(it) < targetLedgers - margin;
  const restoreBytes = toRestore.reduce((n, it) => n + (it.bytes ?? 0), 0);
  log(
    `plan: restaurar ${toRestore.length} entradas (${restoreBytes} B) y extender hasta ${toDays(targetLedgers)} días ` +
      `${existing().filter((it) => needsExtend(it) || isArchived(it)).length} de ${existing().length}` +
      (lostTemporary.length ? ` · ${lostTemporary.length} temporales vencidas (no se pueden restaurar)` : ""),
  );

  const txs: TxRecord[] = [];
  let spent = 0n;
  const out = (status: string): void => {
    if (!process.env.TTL_OUT) return;
    writeFileSync(
      process.env.TTL_OUT,
      JSON.stringify(
        {
          ranAt: new Date().toISOString(),
          network: config.network,
          mode: APPLY ? "apply" : "plan",
          status,
          targetDays: TARGET_DAYS,
          targetLedgers,
          secondsPerLedger,
          latestLedger: latest,
          payer: payer?.publicKey() ?? null,
          spentStroops: spent.toString(),
          transactions: txs,
          entries: [...items.values()].map((it) => ({
            label: it.label,
            kind: it.kind,
            found: it.found,
            bytes: it.bytes,
            liveUntilLedgerSeq: it.liveUntil,
            remainingLedgers: it.found ? remaining(it) : null,
            keyXdr: it.id,
          })),
          thirdParty: [...third.values()],
        },
        null,
        2,
      ),
    );
  };

  let payer: Keypair | undefined;
  if (!APPLY) {
    log("\nmodo plan: no se envió nada. Repite con --apply para restaurar y extender.");
    out("plan");
    return;
  }

  // ── Aplicar ───────────────────────────────────────────────────────────────
  payer = Keypair.random();
  log(`\ncuenta desechable que paga: ${payer.publicKey()} (friendbot)`);
  await retrying(async () => {
    const r = await fetch(`https://friendbot.stellar.org/?addr=${payer!.publicKey()}`);
    if (!r.ok) throw new Error(`friendbot HTTP ${r.status}`);
  }, 4, 4_000);
  const account = await retrying(() => server.getAccount(payer!.publicKey()), 6, 2_000);

  type Prepared = { kind: "restore" | "extend"; chunk: Item[]; tx: ReturnType<TransactionBuilder["build"]>; fee: bigint };

  /** Simula un trozo; si no cabe en los topes de la red, lo parte en dos y reintenta. */
  async function prepare(kind: "restore" | "extend", chunk: Item[]): Promise<Prepared[]> {
    const data = new SorobanDataBuilder();
    if (kind === "restore") data.setReadWrite(chunk.map((it) => it.key));
    else data.setReadOnly(chunk.map((it) => it.key));
    const op = kind === "restore" ? Operation.restoreFootprint({}) : Operation.extendFootprintTtl({ extendTo: targetLedgers });
    // Cuenta de usar y tirar para simular: la secuencia real se pone al enviar.
    const draft = new TransactionBuilder(new Account(payer!.publicKey(), "0"), { fee: INCLUSION_FEE, networkPassphrase: config.networkPassphrase })
      .addOperation(op)
      .setSorobanData(data.build())
      .setTimeout(120)
      .build();
    const sim = await retrying(() => server.simulateTransaction(draft));
    if (sdkRpc.Api.isSimulationError(sim)) {
      if (chunk.length === 1) throw new Error(`la simulación de ${kind} falla para "${chunk[0]?.label}": ${sim.error.slice(0, 300)}`);
      const mid = Math.ceil(chunk.length / 2);
      return [...(await prepare(kind, chunk.slice(0, mid))), ...(await prepare(kind, chunk.slice(mid)))];
    }
    return [{ kind, chunk, tx: draft, fee: BigInt(sim.minResourceFee) + BigInt(INCLUSION_FEE) }];
  }

  /** Reparte por bytes y por número de entradas, con holgura sobre los topes de la red. */
  function pack(list: Item[], maxBytes: number, maxEntries: number): Item[][] {
    const chunks: Item[][] = [];
    let current: Item[] = [];
    let size = 0;
    for (const it of [...list].sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0))) {
      const b = it.bytes ?? 0;
      if (current.length > 0 && (size + b > maxBytes || current.length >= maxEntries)) {
        chunks.push(current);
        current = [];
        size = 0;
      }
      current.push(it);
      size += b;
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
  }

  async function send(p: Prepared): Promise<void> {
    // Se reconstruye con la secuencia real y se vuelve a simular: la tarifa de alquiler depende del ledger.
    const data = new SorobanDataBuilder();
    if (p.kind === "restore") data.setReadWrite(p.chunk.map((it) => it.key));
    else data.setReadOnly(p.chunk.map((it) => it.key));
    const op = p.kind === "restore" ? Operation.restoreFootprint({}) : Operation.extendFootprintTtl({ extendTo: targetLedgers });
    const raw = new TransactionBuilder(account, { fee: INCLUSION_FEE, networkPassphrase: config.networkPassphrase })
      .addOperation(op)
      .setSorobanData(data.build())
      .setTimeout(120)
      .build();
    const sim = await retrying(() => server.simulateTransaction(raw));
    if (sdkRpc.Api.isSimulationError(sim)) throw new Error(`simulación de ${p.kind} falla al enviar: ${sim.error.slice(0, 300)}`);
    const tx = sdkRpc.assembleTransaction(raw, sim).build();
    tx.sign(payer!);
    const hash = hex(tx.hash());
    const sent = await retrying(() => server.sendTransaction(tx));
    if (sent.status === "ERROR") throw new Error(`${p.kind}: la red rechazó ${hash}: ${sent.errorResult ? sent.errorResult.result.type : "sin detalle"}`);
    for (let i = 0; i < 45; i += 1) {
      await sleep(2_000);
      const got = await retrying(() => server.getTransaction(hash));
      if (got.status === sdkRpc.Api.GetTransactionStatus.SUCCESS) {
        const fee = BigInt(got.resultXdr.feeCharged);
        spent += fee;
        txs.push({ kind: p.kind, hash, ledger: got.ledger, feeCharged: fee.toString(), keys: p.chunk.map((it) => it.label) });
        log(`  ✔ ${p.kind.padEnd(7)} ${p.chunk.length} entradas · ${xlm(fee)} XLM · ledger ${got.ledger} · ${hash}`);
        return;
      }
      if (got.status === sdkRpc.Api.GetTransactionStatus.FAILED) throw new Error(`${p.kind}: la transacción ${hash} falló en el ledger ${got.ledger}: ${got.resultXdr.result.type}`);
    }
    throw new Error(`${p.kind}: la transacción ${hash} no apareció en 90 s`);
  }

  async function phase(kind: "restore" | "extend", list: Item[]): Promise<void> {
    if (list.length === 0) {
      log(`\n${kind}: nada que hacer`);
      return;
    }
    // Holgura del 55 % sobre los topes: la huella y las entradas de TTL también ocupan.
    const maxBytes = Math.floor(Math.min(txMaxWriteBytes, txMaxDiskReadBytes) * 0.55);
    const maxEntries = kind === "restore" ? Math.max(1, Math.floor(txMaxWriteEntries * 0.5)) : 30;
    const prepared: Prepared[] = [];
    for (const chunk of pack(list, kind === "restore" ? maxBytes : Number.MAX_SAFE_INTEGER, maxEntries)) prepared.push(...(await prepare(kind, chunk)));
    const total = prepared.reduce((n, p) => n + p.fee, 0n);
    log(`\n${kind}: ${list.length} entradas en ${prepared.length} transacciones · tarifa simulada ${xlm(total)} XLM`);
    if (Number(spent + total) / 1e7 > BUDGET_XLM) throw new Error(`la tarifa supera el presupuesto de ${BUDGET_XLM} XLM: no se envía nada de esta fase`);
    for (const p of prepared) await send(p);
  }

  try {
    await phase("restore", toRestore);
    latest = await refresh();
    const toExtend = existing().filter((it) => !isArchived(it) && needsExtend(it));
    // Primero lo grande: si algo falla, que lo caro (instancias y Wasm) ya esté a salvo.
    await phase("extend", toExtend);
  } catch (e) {
    log(`\n✘ ${describe(e)}`);
    if (inActions) log(`::error title=ttl-demo::${describe(e)}`);
    latest = await refresh().catch(() => latest);
    out("failed");
    table(`estado tras el fallo (ledger ${latest}):`);
    process.exitCode = 1;
    return;
  }

  // ── Verificación final ────────────────────────────────────────────────────
  latest = await refresh();
  table(`estado final en el ledger ${latest}:`);
  const short_ = existing().filter((it) => !it.temporary && remaining(it) < targetLedgers - margin * 2);
  log(`gastado: ${xlm(spent)} XLM en ${txs.length} transacciones · cuenta ${payer.publicKey()}`);
  for (const t of txs) log(`  https://stellar.expert/explorer/testnet/tx/${t.hash}`);
  if (short_.length > 0) {
    log(`\n✘ ${short_.length} entradas quedaron por debajo del objetivo: ${short_.map((it) => it.label).join("; ")}`);
    out("incomplete");
    process.exitCode = 1;
    return;
  }
  log(`\n✔ ${existing().length} entradas vivas con al menos ${toDays(targetLedgers - margin * 2)} días de TTL`);
  out("ok");
}

main().catch((e: unknown) => {
  console.error(`ttl-demo: ${describe(e)}`);
  if (inActions) console.log(`::error title=ttl-demo::${describe(e)}`);
  process.exitCode = 1;
});
