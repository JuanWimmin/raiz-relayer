/**
 * El canje de extremo a extremo (scripts/deploy/redeem.ts), que en GitHub solo
 * corre con el firmante real y en un entorno protegido. Aquí corre el mismo
 * código contra la app y el servicio REALES sobre una red de mentira
 * (helpers/chain.ts): el operador emite por su API firmada, con el CLI, y la
 * transacción se lee del sobre que el relayer firmó de verdad.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { CheckFailed, Checklist } from "../../scripts/deploy/common.js";
import {
  E2E_OPERATOR_KEY_ID,
  E2E_TERRITORY,
  type E2eSettings,
  type TransactionReader,
  describeEnvelope,
  e2eSettings,
  prepare,
  run,
  writeEvidence,
} from "../../scripts/deploy/redeem.js";
import { testConfig } from "../helpers/app.js";
import type { FakeChain } from "../helpers/chain.js";
import { CLIENT, type Relayer, bootRelayer, drive, fakeNetwork } from "../helpers/relayer.js";
import { tmpDir } from "../helpers/tmp.js";

const IMAGE = `ghcr.io/alguien/raiz-relayer@sha256:${"ab".repeat(32)}`;
const quiet = (): Checklist => new Checklist(() => undefined);

/** `fetch` contra la app en memoria, como si llegara por el proxy de confianza. Guarda lo que se envió. */
function injectFetch(app: FastifyInstance): { fetch: typeof fetch; sent: Array<{ path: string; body: string }> } {
  const sent: Array<{ path: string; body: string }> = [];
  const fake = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = { ...CLIENT };
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const body = init?.body == null ? undefined : typeof init.body === "string" ? init.body : Buffer.from(init.body as Uint8Array).toString("utf8");
    sent.push({ path: url.pathname, body: body ?? "" });
    const res = await app.inject({
      method: init?.method === "POST" ? "POST" : "GET",
      url: `${url.pathname}${url.search}`,
      headers,
      ...(body === undefined ? {} : { payload: body }),
    });
    return new Response(res.body, { status: res.statusCode, headers: { "content-type": String(res.headers["content-type"] ?? "application/json") } });
  }) as typeof fetch;
  return { fetch: fake, sent };
}

interface Scene {
  chain: FakeChain;
  relayer: Relayer;
  settings: E2eSettings;
  /** Lee la transacción como la leería el RPC: su estado en la red y el sobre que se firmó. */
  readTransaction: TransactionReader;
  admin: string;
  signer: string;
  governance: string;
}

/** Un relayer con la llave de operador de la pasada activa, y la carpeta de trabajo como la deja `prepare`. */
async function scene(): Promise<Scene> {
  const chain = fakeNetwork();
  const operator = Keypair.random();
  const config = testConfig({
    OPERATOR_KEYS: JSON.stringify([{ id: E2E_OPERATOR_KEY_ID, publicKey: operator.publicKey(), purpose: "invites", status: "active" }]),
  });
  /* Como en la cuenta de la demo: la clave con la que firma el relayer figura
   * entre sus firmantes, con peso suficiente. La red de mentira no lo trae. */
  const loadAccount = chain.horizon.loadAccount;
  chain.horizon.loadAccount = async (account) => {
    const record: { balances: unknown[] } & Record<string, unknown> = {
      ...(await loadAccount(account)),
      signers: [{ key: config.signerPublicKey, weight: 1 }],
      thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
    };
    return record;
  };
  const relayer = await bootRelayer(join(tmpDir(), "relayer.db"), chain, { config });

  const dir = tmpDir();
  const secretFile = join(dir, "operator.key");
  writeFileSync(secretFile, `${operator.secret()}\n`);
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      admin: config.adminPublicKey,
      signer: config.signerPublicKey,
      operator: { keyId: E2E_OPERATOR_KEY_ID, publicKey: operator.publicKey(), secretFile },
      audience: `testnet:${config.adminPublicKey}`,
      preparedAt: new Date().toISOString(),
    }),
  );
  const settings: E2eSettings = {
    ...e2eSettings({ E2E_DIR: dir, RELAYER_IMAGE: IMAGE, E2E_DOCKER: "0", GITHUB_SHA: "c".repeat(40), GITHUB_REF_NAME: "v0.4.0-rc.1" }),
    url: "http://127.0.0.1:8080",
  };

  const readTransaction: TransactionReader = async (hash) => {
    const seen = chain.get(hash);
    if (seen === undefined || seen.ledger === undefined) return undefined;
    const attempt = relayer
      .jobs()
      .flatMap((job) => relayer.journal.attempts(job.id))
      .find((a) => a.txHash === hash);
    if (attempt === undefined) return undefined;
    return { status: seen.state === "applied_ok" ? "SUCCESS" : "FAILED", ledger: seen.ledger, ...describeEnvelope(attempt.envelopeXdr, config.networkPassphrase) };
  };
  return { chain, relayer, settings, readTransaction, admin: config.adminPublicKey, signer: config.signerPublicKey, governance: config.contracts.governance };
}

describe("canje de extremo a extremo: la pasada", () => {
  it("emite un código, lo canjea para una cuenta nueva, comprueba la transacción y el segundo canje da 409: una sola emisión", async () => {
    const { chain, relayer, settings, readTransaction, admin, signer, governance } = await scene();
    const { fetch, sent } = injectFetch(relayer.app);
    const checks = quiet();
    const resident = Keypair.random().publicKey();
    const other = Keypair.random().publicKey();
    const addresses = [resident, other];

    const values = await drive(run(settings, checks, { readTransaction, fetch, newAddress: () => addresses.shift() as string }));

    // Una sola credencial, para la cuenta nueva y en el territorio pedido.
    expect(chain.minted).toEqual([{ address: resident, territoryId: E2E_TERRITORY, hash: expect.any(String) as string }]);
    const hash = chain.minted[0]?.hash as string;
    expect(values).toEqual({
      txHash: hash,
      ledger: chain.get(hash)?.ledger,
      expert: `https://stellar.expert/explorer/testnet/tx/${hash}`,
      contract: governance,
      function: "mint_resident",
      territoryId: E2E_TERRITORY,
      resident,
      admin,
      signer,
      version: (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version,
      image: IMAGE,
      digest: `sha256:${"ab".repeat(32)}`,
      digestFromRegistry: true,
    });
    expect(checks.results.every((r) => r.ok)).toBe(true);
    expect(checks.results.map((r) => r.name)).toEqual([
      "/v1/health: cuenta",
      "/v1/health: firmante autorizado",
      "/v1/health: versión",
      "/v1/health: invitaciones",
      "/v1/health: contrato de gobernanza",
      "operador: emite un código",
      "canje: 200 con su transacción",
      "transacción: aplicada",
      "transacción: la firma la cuenta de la demo",
      "transacción: es Governance.mint_resident para esa cuenta y ese territorio",
      "el mismo código y la misma dirección: el mismo resultado, sin otra transacción",
      "segundo canje del mismo código, para otra dirección: 409",
      "operador: la invitación consta como canjeada, con esa transacción",
    ]);

    // Tres canjes por HTTP: el primero, su repetición y el de la otra dirección.
    const redeems = sent.filter((request) => request.path === "/v1/invites/redeem").map((request) => JSON.parse(request.body) as { code: string; address: string });
    expect(redeems.map((body) => body.address)).toEqual([resident, resident, other]);
    const code = redeems[0]?.code as string;
    expect(new Set(redeems.map((body) => body.code)).size).toBe(1);

    // La evidencia: lo que pide el plan, y ni el código ni ninguna clave secreta.
    writeEvidence(settings, checks, values);
    const text = readFileSync(settings.out, "utf8");
    const evidence = JSON.parse(text) as Record<string, unknown>;
    expect(evidence).toMatchObject({ ok: true, network: "testnet", txHash: hash, contract: governance, territoryId: E2E_TERRITORY, digest: `sha256:${"ab".repeat(32)}`, commit: "c".repeat(40), ref: "v0.4.0-rc.1" });
    expect(text).not.toContain(code);
    expect(text).not.toContain(code.replace(/-/g, ""));
    expect(text).not.toMatch(/\bS[A-Z2-7]{55}\b/);
  });

  it("si la red dice que la transacción falló, la pasada falla; la evidencia lo dice y conserva el hash", async () => {
    const { relayer, settings, readTransaction } = await scene();
    const { fetch } = injectFetch(relayer.app);
    const checks = quiet();
    const values: Record<string, unknown> = {};
    const failed: TransactionReader = async (hash) => {
      const tx = await readTransaction(hash);
      return tx === undefined ? undefined : { ...tx, status: "FAILED" };
    };

    await expect(drive(run(settings, checks, { readTransaction: failed, fetch }, values))).rejects.toThrow(/transacción: aplicada: FAILED en el ledger/);

    writeEvidence(settings, checks, values);
    const evidence = JSON.parse(readFileSync(settings.out, "utf8")) as { ok: boolean; txHash: string; checks: Array<{ name: string; ok: boolean }> };
    expect(evidence.ok).toBe(false);
    expect(evidence.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(evidence.checks[evidence.checks.length - 1]).toMatchObject({ name: "transacción: aplicada", ok: false });
  });

  it("si la transacción de la red es para otra cuenta, no vale como prueba", async () => {
    const { relayer, settings, readTransaction } = await scene();
    const { fetch } = injectFetch(relayer.app);
    const elsewhere: TransactionReader = async (hash) => {
      const tx = await readTransaction(hash);
      return tx === undefined || tx.call === null ? tx : { ...tx, call: { ...tx.call, resident: Keypair.random().publicKey() } };
    };
    await expect(drive(run(settings, quiet(), { readTransaction: elsewhere, fetch }))).rejects.toThrow(
      /transacción: es Governance\.mint_resident para esa cuenta y ese territorio/,
    );
  });

  it("si el relayer no firma con la clave de la pasada, se detiene antes de emitir nada", async () => {
    const { chain, relayer, settings, readTransaction } = await scene();
    const { fetch, sent } = injectFetch(relayer.app);
    const state = JSON.parse(readFileSync(join(settings.dir, "state.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(settings.dir, "state.json"), JSON.stringify({ ...state, signer: Keypair.random().publicKey() }));

    await expect(drive(run(settings, quiet(), { readTransaction, fetch }))).rejects.toThrow(/\/v1\/health: firmante autorizado/);
    expect(sent.some((request) => request.path.startsWith("/v1/operator") || request.path === "/v1/invites/redeem")).toBe(false);
    expect(chain.minted).toEqual([]);
  });
});

describe("canje de extremo a extremo: prepare", () => {
  const settingsIn = (dir: string): E2eSettings => e2eSettings({ E2E_DIR: dir, RELAYER_IMAGE: IMAGE, E2E_ENV_FILE: join(dir, ".env"), E2E_DOCKER: "0" });

  it("sin el secreto dice de dónde tiene que venir", async () => {
    const dir = tmpDir();
    await expect(prepare(settingsIn(dir), {}, quiet())).rejects.toThrow(/RELAYER_ADMIN_SECRET: no llegó\. En GitHub es un secreto del entorno `testnet`/);
    await expect(prepare(settingsIn(dir), { RELAYER_ADMIN_SECRET: "  " }, quiet())).rejects.toThrow(CheckFailed);
  });

  it("con algo que no es una clave secreta se niega, sin repetir lo que llegó", async () => {
    const dir = tmpDir();
    const wrong = Keypair.random().publicKey(); // una G…, no una S…
    const failure = await prepare(settingsIn(dir), { RELAYER_ADMIN_SECRET: wrong }, quiet()).catch((e: unknown) => e as Error);
    expect(failure).toBeInstanceOf(CheckFailed);
    expect((failure as Error).message).toContain("no es una clave secreta de Stellar");
    expect((failure as Error).message).not.toContain(wrong);
  });

  it("escribe el .env de Compose con el firmante y una llave de operador nueva; lo que guarda entre pasos no lleva ninguna clave secreta", async () => {
    const dir = tmpDir();
    const signer = Keypair.random();
    const settings = settingsIn(dir);
    const checks = quiet();
    await prepare(settings, { RELAYER_ADMIN_SECRET: `${signer.secret()}\n` }, checks);

    const env = Object.fromEntries(
      readFileSync(settings.envFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    expect(Object.keys(env)).toEqual(["NETWORK", "RELAYER_ADMIN_SECRET", "OPERATOR_KEYS", "RELAYER_IMAGE"]);
    expect(env.NETWORK).toBe("testnet");
    expect(env.RELAYER_ADMIN_SECRET).toBe(signer.secret());
    expect(env.RELAYER_IMAGE).toBe(IMAGE);
    const keys = JSON.parse(env.OPERATOR_KEYS as string) as Array<{ id: string; publicKey: string; purpose: string; status: string }>;
    expect(keys).toEqual([{ id: E2E_OPERATOR_KEY_ID, publicKey: expect.stringMatching(/^G[A-Z2-7]{55}$/) as string, purpose: "invites", status: "active" }]);
    // La secreta del operador está en su archivo, y es la pareja de la pública declarada.
    expect(Keypair.fromSecret(readFileSync(join(dir, "operator.key"), "utf8").trim()).publicKey()).toBe(keys[0]?.publicKey);

    const state = readFileSync(join(dir, "state.json"), "utf8");
    expect(JSON.parse(state)).toMatchObject({ signer: signer.publicKey(), audience: expect.stringMatching(/^testnet:G[A-Z2-7]{55}$/) as string });
    expect(state).not.toMatch(/\bS[A-Z2-7]{55}\b/);
    // Ninguna línea de las comprobaciones repite la clave.
    expect(JSON.stringify(checks.results)).not.toContain(signer.secret());

    // Una segunda vez no pisa nada: ni la llave del operador ni el .env.
    await expect(prepare(settings, { RELAYER_ADMIN_SECRET: signer.secret() }, quiet())).rejects.toThrow();
    expect(readFileSync(settings.envFile, "utf8")).toContain(signer.secret());
  });

  it("un territorio que no tiene la forma de un id no pasa", () => {
    expect(() => e2eSettings({ E2E_DIR: "/tmp/x", RELAYER_IMAGE: IMAGE, E2E_TERRITORY: "CENTRO" })).toThrow(/E2E_TERRITORY/);
    expect(() => e2eSettings({ RELAYER_IMAGE: IMAGE })).toThrow(/Falta E2E_DIR/);
    expect(() => e2eSettings({ E2E_DIR: "/tmp/x" })).toThrow(/Falta RELAYER_IMAGE/);
  });
});
