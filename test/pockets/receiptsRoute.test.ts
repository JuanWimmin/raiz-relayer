/**
 * POST /v1/pockets/:id/receipts, con el verificador de verdad y los paquetes de
 * docs/vectors/raiz-attest-v1.json. De mentira son la cadena (`pocketStatus`) y
 * la lista de revocación.
 */
import { X509Certificate, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { readBundle } from "../../src/attest/bundle.js";
import { REVOCATION_LIST_URL } from "../../src/attest/revocation.js";
import { keySha256 } from "../../src/attest/roots.js";
import { RelayerError } from "../../src/errors.js";
import { receiptKeyId, receiptStatement } from "../../src/pockets/receipt.js";
import type { PocketStatus } from "../../src/pockets/status.js";
import { RECEIPTS_BODY_LIMIT_BYTES } from "../../src/routes/pockets.js";
import { type RelayerState, memoryState } from "../../src/state.js";
import { captureLogs, fakeService, makeApp, post } from "../helpers/app.js";
import { bundleOf as packed } from "../helpers/attest.js";
import { POCKET, type buildAttestVectors } from "../helpers/attestVectors.js";
import { deploymentV2, newContract, writeDeployments } from "../helpers/deployments.js";
import { phoneOf } from "../helpers/phones.js";
import { VECTORS_OPERATOR, pocketDeployment, writePocketDeployment } from "../helpers/pocket.js";

const vectors = JSON.parse(readFileSync(new URL("../../docs/vectors/raiz-attest-v1.json", import.meta.url), "utf8")) as ReturnType<typeof buildAttestVectors>;
const { publicKey } = new X509Certificate(Buffer.from(vectors.root, "base64"));
const TEST_ROOT = { id: "test-root", publicKey, keySha256: keySha256(publicKey), expiredFactoryKeys: true };

const URL_OF = (id: string): string => `/v1/pockets/${id}/receipts`;
const LEDGER = 5_000_123;

const bundleOf = (name: string): Buffer => Buffer.from(vectors.cases.find((c) => c.name === name)?.bundle as string, "base64");
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Las claves de los certificados, sacadas con Node y no con el verificador. */
const keysOf = (bundle: Buffer): string[] =>
  readBundle(bundle).map(([leaf]) => {
    const { x, y } = new X509Certificate(leaf as Buffer).publicKey.export({ format: "jwk" }) as { x: string; y: string };
    return `04${Buffer.from(x, "base64url").toString("hex")}${Buffer.from(y, "base64url").toString("hex")}`;
  });

/** El bolsillo que se abrió con ese paquete. */
const pocketOf = (bundle: Buffer, over: Partial<PocketStatus> = {}): PocketStatus => ({
  refunded: false,
  asset: newContract(),
  cap: 260_000_000n,
  remaining: 520_000_000n,
  validUntil: 5_017_280,
  redeemUntil: 5_051_840,
  attestationHash: sha256(bundle),
  keys: keysOf(bundle).map((key) => ({ publicKey: key, state: "unused" })),
  ...over,
});

interface Relayer {
  app: FastifyInstance;
  state: RelayerState;
  /** Quien pide la lista de Google. */
  google: ReturnType<typeof vi.fn<typeof fetch>>;
  /** Cambia lo que hay en la cadena. */
  chain: { pocket: PocketStatus | undefined; ledger: number };
  logs: ReturnType<typeof captureLogs>;
  ask: (bundle: Buffer, id?: string) => ReturnType<typeof post>;
  /** Recibos guardados, de cualquier bolsillo. */
  saved: () => number;
}

const listOf = (): Response => new Response(JSON.stringify(vectors.revocationList));

async function relayer(
  pocket: PocketStatus | undefined,
  { contract = POCKET.contract as string, env = {} as Record<string, string>, fetchList = async () => listOf(), date = vectors.date } = {},
): Promise<Relayer> {
  const v2 = deploymentV2();
  const chain: Relayer["chain"] = { pocket, ledger: LEDGER };
  const google = vi.fn<typeof fetch>(fetchList);
  const logs = captureLogs();
  const state = memoryState();
  const app = await makeApp({
    env: {
      DEPLOYMENTS_FILE: writeDeployments(v2.json),
      POCKET_DEPLOYMENT_FILE: writePocketDeployment(pocketDeployment(v2.json, contract)),
      RECEIPT_SIGNING_SECRET: VECTORS_OPERATOR.secret(),
      ...env,
    },
    service: fakeService({
      pocketStatus: async () => {
        if (chain.pocket === undefined) throw new RelayerError("POCKET_NOT_FOUND", "No hay ningún bolsillo con ese identificador.");
        return { pocket: chain.pocket, ledger: chain.ledger };
      },
    }),
    logger: logs.logger,
    state,
    receiptKeypair: VECTORS_OPERATOR,
    attestation: { roots: [TEST_ROOT], fetch: google },
    now: () => Date.parse(date),
  });
  return {
    app,
    state,
    google,
    chain,
    logs,
    ask: (bundle, id = POCKET.pocketId) => post(app, URL_OF(id), { bundle: bundle.toString("base64") }),
    saved: () => state.receipts.find({ contract, pocketId: POCKET.pocketId, signer: VECTORS_OPERATOR.publicKey() }).length,
  };
}

const refusal = (reasons: string, keyIndex?: number) => ({
  ok: false,
  error: { code: "ATTESTATION_REJECTED", retryable: false, details: { reasons, ...(keyIndex === undefined ? {} : { keyIndex }) } },
});

describe("POST /v1/pockets/:id/receipts", () => {
  it("firma un recibo por llave, con lo que dice la cadena y el nivel que da la atestación", async () => {
    const bundle = bundleOf("two_levels");
    const pocket = pocketOf(bundle);
    const { ask, google, logs, state } = await relayer(pocket);
    const response = await ask(bundle);

    expect(response.statusCode).toBe(200);
    expect(state.quotas.size(), "pedir recibos no gasta ningún cupo diario").toBe(0);
    const body = response.json<{ receipts: { signature: string }[] }>();
    expect(body).toEqual({
      ok: true,
      contract: POCKET.contract,
      pocketId: POCKET.pocketId,
      asset: pocket.asset,
      cap: "260000000",
      validUntil: 5_017_280,
      redeemUntil: 5_051_840,
      keyId: receiptKeyId(VECTORS_OPERATOR.publicKey()),
      receipts: [
        { keyIndex: 0, publicKey: pocket.keys[0]?.publicKey, level: "A", observedLedger: LEDGER, signature: expect.stringMatching(/^[0-9a-f]{128}$/) },
        { keyIndex: 1, publicKey: pocket.keys[1]?.publicKey, level: "B", observedLedger: LEDGER, signature: expect.stringMatching(/^[0-9a-f]{128}$/) },
      ],
    });
    // Lo que firma es el recibo de la especificación: el formato lo fija test/pockets/receipt.test.ts.
    const ref = { ...POCKET, pocketId: Buffer.from(POCKET.pocketId, "hex") };
    for (const [keyIndex, level] of (["A", "B"] as const).entries()) {
      const { asset, cap, validUntil, redeemUntil } = pocket;
      const statement = receiptStatement(ref, { asset, keyIndex, publicKey: pocket.keys[keyIndex]?.publicKey as string, cap, validUntil, redeemUntil, level, observedLedger: LEDGER });
      expect(VECTORS_OPERATOR.verify(statement, Buffer.from(body.receipts[keyIndex]?.signature as string, "hex"))).toBe(true);
    }
    expect(google.mock.calls.map(([url]) => url)).toEqual([REVOCATION_LIST_URL]);
    expect(logs.lines().find((line) => line["msg"] === "recibos firmados")).toMatchObject({ levels: "AB", warnings: [] });
  });

  it("[TM-PKT-26] receipt_refused_not_on_chain: sin el bolsillo en la cadena no hay recibos, y ni se mira la atestación", async () => {
    const { ask, google, saved } = await relayer(undefined);
    const response = await ask(bundleOf("two_levels"));
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ ok: false, error: { code: "POCKET_NOT_FOUND", retryable: false } });
    expect(google).not.toHaveBeenCalled();
    expect(saved()).toBe(0);
  });

  describe("[TM-PKT-26] receipt_refused_substitutions", () => {
    const bundle = bundleOf("two_levels");
    const pocket = pocketOf(bundle);
    const [first, second] = pocket.keys as [PocketStatus["keys"][number], PocketStatus["keys"][number]];
    const software: PocketStatus["keys"][number] = { publicKey: keysOf(bundleOf("one_bad_key"))[0] as string, state: "unused" };
    const otherId = "11".repeat(32);

    it("otro paquete, aunque sea bueno: no es el que se anotó al abrir, y ni se mira", async () => {
      const { ask, google, saved } = await relayer(pocket);
      const response = await ask(bundleOf("hardware_enforced"));
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject(refusal("wrong_bundle"));
      expect(google).not.toHaveBeenCalled();
      expect(saved()).toBe(0);
    });

    it.each<[string, PocketStatus, ReturnType<typeof refusal>]>([
      ["la clave del bolsillo no es la atestiguada", { ...pocket, keys: [software, second] }, refusal("wrong_public_key", 0)],
      ["la segunda tampoco: se miran todas", { ...pocket, keys: [first, software] }, refusal("wrong_public_key", 1)],
      ["las mismas claves con los índices cambiados", { ...pocket, keys: [second, first] }, refusal("wrong_public_key", 0)],
      ["una llave de más en el bolsillo, sin su cadena", { ...pocket, keys: [first, second, software] }, refusal("wrong_key_count")],
      ["una cadena de más en el paquete, sin su llave", { ...pocket, keys: [first] }, refusal("wrong_key_count")],
    ])("%s", async (_what, onChain, expected) => {
      const { ask, saved } = await relayer(onChain);
      const response = await ask(bundle);
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject(expected);
      expect(saved()).toBe(0);
    });

    it("las llaves de otro bolsillo o de otro contrato: el reto no es el suyo", async () => {
      const here = await relayer(pocket);
      expect((await here.ask(bundle, otherId)).json()).toMatchObject(refusal("wrong_challenge", 0));
      const elsewhere = await relayer(pocket, { contract: newContract() });
      expect((await elsewhere.ask(bundle)).json()).toMatchObject(refusal("wrong_challenge", 0));
    });

    it("las llaves de otra app", async () => {
      const { ask } = await relayer(pocket, { env: { POCKET_APP: `com.raiz.app:${"cd".repeat(32)}` } });
      expect((await ask(bundle)).json()).toMatchObject(refusal("wrong_app", 0));
    });
  });

  it("una sola llave sin nivel deja sin recibos a todo el bolsillo, y dice cuál y por qué", async () => {
    const bundle = bundleOf("one_bad_key");
    const { ask, saved } = await relayer(pocketOf(bundle));
    const response = await ask(bundle);
    expect(response.statusCode).toBe(422);
    const { error } = response.json<{ error: { message: string; details: { reasons: string } } }>();
    expect(error).toMatchObject({ code: "ATTESTATION_REJECTED", details: { keyIndex: 1, reasons: "missing_usage_limit" } });
    expect(error.message).toMatch(/^Llave 1: /);
    expect(saved()).toBe(0);
  });

  it("si una llave falla por varias cosas, las dice todas", async () => {
    const bundle = bundleOf("unlocked_phone");
    const { ask } = await relayer(pocketOf(bundle));
    expect((await ask(bundle)).json()).toMatchObject(refusal("bootloader_unlocked,boot_not_verified", 0));
  });

  it("los certificados se miran con la fecha del relayer: la misma llave no vale cuando vencen", async () => {
    const bundle = bundleOf("two_levels");
    const { ask } = await relayer(pocketOf(bundle), { date: "2040-01-01T00:00:00Z" });
    expect((await ask(bundle)).json()).toMatchObject(refusal("expired_certificate", 0));
  });

  it("un paquete que no se entiende se rechaza entero, aunque sea el que se anotó al abrir", async () => {
    const bundle = Buffer.from("no es un paquete");
    const { ask } = await relayer({ ...pocketOf(bundleOf("two_levels")), attestationHash: sha256(bundle) });
    const response = await ask(bundle);
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject(refusal("malformed_bundle"));
  });

  it("sin la lista de revocación no se firma nada, y se puede reintentar", async () => {
    const bundle = bundleOf("two_levels");
    const { ask, google, saved, logs } = await relayer(pocketOf(bundle), { fetchList: async () => new Response("", { status: 503 }) });
    const response = await ask(bundle);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ ok: false, error: { code: "REVOCATION_LIST_UNAVAILABLE", retryable: true } });
    expect(saved()).toBe(0);
    expect(logs.text()).toContain("respondió 503");

    google.mockImplementation(async () => listOf());
    expect((await ask(bundle)).statusCode).toBe(200);
  });

  it("pedirlos otra vez da los mismos, sin verificar de nuevo, aunque la llave ya se haya usado", async () => {
    const bundle = bundleOf("two_levels");
    const { ask, google, chain } = await relayer(pocketOf(bundle));
    const first = await ask(bundle);
    chain.ledger += 1_000;
    const [paid, other] = (chain.pocket as PocketStatus).keys as [PocketStatus["keys"][number], PocketStatus["keys"][number]];
    chain.pocket = { ...(chain.pocket as PocketStatus), remaining: 0n, refunded: true, keys: [{ ...paid, state: "redeemed", digest: "ab".repeat(32) }, { ...other, state: "refunded" }] };
    const again = await ask(bundle);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(google).toHaveBeenCalledTimes(1);
    // Tenerlos guardados no quita la comprobación del paquete.
    expect((await ask(bundleOf("hardware_enforced"))).json()).toMatchObject(refusal("wrong_bundle"));
  });

  it("dos peticiones a la vez reciben los mismos recibos", async () => {
    const bundle = bundleOf("two_levels");
    const { ask, chain, google, saved } = await relayer(pocketOf(bundle), {
      // La segunda petición lee la cadena un ledger después, mientras la primera espera la lista.
      fetchList: async () => {
        chain.ledger += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return listOf();
      },
    });
    const [one, two] = await Promise.all([ask(bundle), ask(bundle)]);
    expect(google).toHaveBeenCalledTimes(2);
    expect(one.statusCode).toBe(200);
    expect(two.json()).toEqual(one.json());
    expect(saved()).toBe(2);
  });

  it("con otra llave de recibos firma los suyos: los de antes no valen para ella", async () => {
    const bundle = bundleOf("two_levels");
    const pocket = pocketOf(bundle);
    const { ask, state } = await relayer(pocket);
    const before = (await ask(bundle)).json<{ receipts: { signature: string }[] }>();
    const rotated = Keypair.random();
    const v2 = deploymentV2();
    const app = await makeApp({
      env: {
        DEPLOYMENTS_FILE: writeDeployments(v2.json),
        POCKET_DEPLOYMENT_FILE: writePocketDeployment(pocketDeployment(v2.json, POCKET.contract)),
        RECEIPT_SIGNING_SECRET: rotated.secret(),
      },
      service: fakeService({ pocketStatus: async () => ({ pocket, ledger: LEDGER }) }),
      state,
      receiptKeypair: rotated,
      attestation: { roots: [TEST_ROOT], fetch: async () => listOf() },
      now: () => Date.parse(vectors.date),
    });
    const after = (await post(app, URL_OF(POCKET.pocketId), { bundle: bundle.toString("base64") })).json<{ keyId: string; receipts: { signature: string }[] }>();
    expect(after.keyId).toBe(receiptKeyId(rotated.publicKey()));
    expect(after.receipts.map(({ signature }) => signature)).not.toEqual(before.receipts.map(({ signature }) => signature));
  });

  it("si la cadena no se puede leer, el error es el de la lectura", async () => {
    const service = fakeService({
      pocketStatus: async () => {
        throw new RelayerError("RPC_UNREACHABLE", "No se pudo contactar el RPC de Soroban.");
      },
    });
    const v2 = deploymentV2();
    const app = await makeApp({
      env: {
        DEPLOYMENTS_FILE: writeDeployments(v2.json),
        POCKET_DEPLOYMENT_FILE: writePocketDeployment(pocketDeployment(v2.json, POCKET.contract)),
        RECEIPT_SIGNING_SECRET: VECTORS_OPERATOR.secret(),
      },
      service,
      receiptKeypair: VECTORS_OPERATOR,
    });
    const response = await post(app, URL_OF(POCKET.pocketId), { bundle: "AAAA" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: { code: "RPC_UNREACHABLE", retryable: true } });
  });

  it("valida la petición antes de leer la cadena", async () => {
    const { app, chain } = await relayer(undefined);
    chain.pocket = pocketOf(bundleOf("two_levels"));
    const good = bundleOf("two_levels").toString("base64");
    for (const [what, id, body] of [
      ["un identificador corto", "ab".repeat(31), { bundle: good }],
      ["un identificador que no es hexadecimal", "zz".repeat(32), { bundle: good }],
      ["sin paquete", POCKET.pocketId, {}],
      ["un paquete vacío", POCKET.pocketId, { bundle: "" }],
      ["un paquete que no es base64", POCKET.pocketId, { bundle: "no es base64" }],
      ["un campo de más", POCKET.pocketId, { bundle: good, level: "A" }],
    ] as const) {
      const response = await post(app, URL_OF(id), body);
      expect(response.statusCode, what).toBe(400);
      expect(response.json(), what).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    }
    expect((await post(app, URL_OF(POCKET.pocketId.toUpperCase()), { bundle: good })).json()).toMatchObject({ ok: true, pocketId: POCKET.pocketId });
  });

  it("cabe un bolsillo de 16 llaves con las cadenas de cualquiera de los teléfonos de prueba", async () => {
    const { ask } = await relayer(pocketOf(bundleOf("two_levels")));
    for (const name of ["moto-g04", "oppo-cph2759", "samsung-tab-s10-fe"]) {
      const chain = phoneOf(name).keys.singleUse.chain.map((certificate) => Buffer.from(certificate, "base64"));
      expect((await ask(packed(Array.from({ length: 16 }, () => chain)))).json(), name).toMatchObject(refusal("wrong_bundle"));
    }
  });

  it("el tope cuenta el cuerpo entero: con él se lee, y con un poco más, 413", async () => {
    const { app } = await relayer(pocketOf(bundleOf("two_levels")));
    const room = RECEIPTS_BODY_LIMIT_BYTES - JSON.stringify({ bundle: "" }).length;
    const bundle = "A".repeat(room - (room % 4));
    expect((await post(app, URL_OF(POCKET.pocketId), { bundle })).json()).toMatchObject(refusal("wrong_bundle"));
    expect((await post(app, URL_OF(POCKET.pocketId), { bundle: `${bundle}AAAA` })).statusCode).toBe(413);
  });

  it("[TM-LOG-01] el identificador del bolsillo no sale en el log: esa línea lleva el seudónimo de quien pide", async () => {
    const bundle = bundleOf("two_levels");
    const { ask, logs, chain } = await relayer(pocketOf(bundle));
    await ask(bundle);
    await ask(bundleOf("hardware_enforced"));
    chain.pocket = undefined;
    await ask(bundle);
    // Tan largo que lo rechaza el router, antes de llegar a la ruta.
    expect((await ask(bundle, `${POCKET.pocketId}${"0".repeat(64)}`)).json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect(logs.lines().filter((line) => line["res"] !== undefined)).toHaveLength(4);
    expect(logs.text()).not.toContain(POCKET.pocketId);
    expect(logs.text()).toContain('"route":"/v1/pockets/:id/receipts"');
  });

  it("la ruta solo existe con un `pocket` y una llave que firme", async () => {
    const v2 = deploymentV2();
    const DEPLOYMENTS_FILE = writeDeployments(v2.json);
    const POCKET_DEPLOYMENT_FILE = writePocketDeployment(pocketDeployment(v2.json, POCKET.contract));
    for (const app of [await makeApp(), await makeApp({ env: { DEPLOYMENTS_FILE } }), await makeApp({ env: { DEPLOYMENTS_FILE, POCKET_DEPLOYMENT_FILE } })]) {
      const response = await post(app, URL_OF(POCKET.pocketId), { bundle: "AAAA" });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    }
  });
});
