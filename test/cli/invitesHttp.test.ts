/**
 * `raiz-relayer invites …` por HTTP de verdad.
 *
 * test/cli/invites.test.ts entrega las peticiones del CLI a la app con
 * `inject`. Aquí la app escucha en un puerto de esta máquina y el CLI usa el
 * `fetch` de Node: se comprueba lo que `inject` no ve. Que la firma sobrevive
 * al viaje (las cabeceras y los bytes del cuerpo llegan como se firmaron), que
 * el CLI no sigue una redirección, y que el binario —src/cli.ts, en otro
 * proceso— escribe los códigos por la salida estándar y todo lo demás por la de
 * error.
 */
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it, onTestFinished } from "vitest";
import { type CliIo, runCliAsync } from "../../src/cli/run.js";
import { operatorAudience } from "../../src/operator/auth.js";
import { sqliteState } from "../../src/state.js";
import { BARRIO, TX, fakeService, freshAddr, makeApp, testConfig } from "../helpers/app.js";
import { freshDatabase } from "../helpers/db.js";
import { KEY_ID, OPERATOR_ENV, VECTOR_KEYPAIR } from "../helpers/operator.js";
import { tmpDir } from "../helpers/tmp.js";

const SECRET = VECTOR_KEYPAIR.secret();
const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/;
const CLI_ENTRY = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const ISSUE = ["invites", "issue", "--territory", BARRIO, "--expires-in", "7d", "--count"];

interface InviteRow {
  id: number;
  status: string;
  residentAddress: string | null;
  txHash: string | null;
}

/** Un relayer que escucha en un puerto libre de esta máquina. */
async function listening() {
  const db = freshDatabase();
  const state = sqliteState(db);
  const config = testConfig(OPERATOR_ENV);
  state.operatorKeys.sync(config.operatorKeys);
  const app = await makeApp({ config, state, service: fakeService() });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const audience = operatorAudience(config.network, config.adminPublicKey);
  const connection: NodeJS.ProcessEnv = {
    RAIZ_RELAYER_URL: origin,
    RAIZ_OPERATOR_KEY_ID: KEY_ID,
    RAIZ_OPERATOR_AUDIENCE: audience,
    RAIZ_OPERATOR_SECRET: SECRET,
  };

  /** El CLI en este proceso, con el `fetch` de Node. Las esperas entre reintentos no se esperan. */
  const cli = async (args: string[], env: NodeJS.ProcessEnv = connection) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { env, out: (line) => out.push(line), err: (line) => err.push(line), sleep: async () => {} };
    const code = await runCliAsync(args, io);
    expect([...out, ...err].join("\n")).not.toContain(SECRET);
    return { code, out, err };
  };

  /** Lo que haría la app: canjear un código por la red. */
  const redeem = async (code: string, address: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await fetch(`${origin}/v1/invites/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, address }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  return { state, origin, audience, connection, cli, redeem };
}

/** Un servidor que contesta a todo con una redirección a `target`, y cuenta lo que recibe. */
async function redirector(target: string): Promise<{ origin: string; hits: () => number }> {
  let hits = 0;
  const server: Server = createServer((req, res) => {
    hits += 1;
    req.resume();
    res.writeHead(307, { location: `${target}${req.url ?? ""}` }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => void server.close(() => resolve())));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits: () => hits };
}

/** El binario en otro proceso. Devuelve sus dos salidas por separado. */
function binary(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", CLI_ENTRY, ...args],
      { cwd: REPO_ROOT, env: { ...process.env, ...env }, timeout: 60_000, windowsHide: true },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : -1;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

const lines = (text: string): string[] => text.split(/\r?\n/).filter((line) => line !== "");

describe("raiz-relayer invites contra un relayer que escucha en un puerto", () => {
  it("[TM-INV-12] emite, lista, y revoca con peticiones firmadas que viajan por la red; lo emitido se canjea", async () => {
    const { state, cli, redeem } = await listening();

    const issued = await cli([...ISSUE, "3"]);
    expect(issued.code).toBe(0);
    expect(issued.out).toHaveLength(3);
    for (const code of issued.out) expect(code).toMatch(CODE_RE);
    const batchId = /^Lote ([0-9a-f]{16}): 3 códigos emitidos/.exec(issued.err[0] ?? "")?.[1] ?? "";
    expect(batchId).not.toBe("");

    // La app canjea el primero.
    const address = freshAddr();
    expect(await redeem(issued.out[0] ?? "", address)).toEqual({
      status: 200,
      body: { ok: true, txHash: TX.txHash, ledger: TX.ledger, territoryId: BARRIO },
    });

    // La consulta lleva su query dentro de lo firmado.
    const listed = await cli(["invites", "list", "--batch", batchId, "--json"]);
    expect(listed.code).toBe(0);
    const page = JSON.parse(listed.out.join("\n")) as { invites: InviteRow[]; counts: Record<string, number> };
    expect(page.invites.map((invite) => invite.status)).toEqual(["redeemed", "issued", "issued"]);
    expect(page.invites[0]).toMatchObject({ residentAddress: address, txHash: TX.txHash });
    expect(page.counts).toMatchObject({ issued: 2, redeemed: 1 });
    expect(listed.out.join("\n")).not.toMatch(/codeHash|code_hash/);

    const revoked = await cli(["invites", "revoke", "--batch", batchId]);
    expect(revoked).toMatchObject({ code: 0, out: ["Revocadas: 2."] });
    expect((await redeem(issued.out[1] ?? "", freshAddr())).body).toMatchObject({ ok: false, error: { code: "INVITE_REVOKED" } });

    // Tres peticiones firmadas, tres nonces guardados: ninguna se rechazó por el camino.
    expect(state.audit.tail(10).map((event) => event.kind)).toEqual([
      "operator_key.added",
      "invites.issued",
      "invite.reserved",
      "invite.redeemed",
      "invites.revoked",
      "invite.rejected",
    ]);
  });

  it("[TM-OP-03] una firma para otra audiencia se rechaza, y el CLI lo explica con lo que el relayer publica", async () => {
    const { state, audience, connection, cli } = await listening();
    const other = `testnet:${Keypair.random().publicKey()}`;

    const refused = await cli([...ISSUE, "2"], { ...connection, RAIZ_OPERATOR_AUDIENCE: other });
    expect(refused.code).toBe(1);
    expect(refused.out).toEqual([]);
    expect(refused.err[0]).toBe("Error [OPERATOR_UNAUTHORIZED] (HTTP 401): Petición de operador no autorizada.");
    expect(refused.err).toContain(`  Ese relayer firma para la audiencia ${audience} y tú indicaste ${other}. Si no es el relayer que esperabas, no sigas.`);
    // El reloj es el mismo: la cabecera Date de verdad no da pie a hablar de desfase.
    expect(refused.err.join("\n")).not.toContain("El reloj de esta máquina");
    expect(state.invites.list({}).length).toBe(0);
  });

  it("no sigue una redirección: la petición firmada no llega al sitio al que la mandan", async () => {
    const { state, origin, connection, cli } = await listening();
    const detour = await redirector(origin);

    const sent = await cli([...ISSUE, "2"], { ...connection, RAIZ_RELAYER_URL: detour.origin });
    expect(sent.code).toBe(1);
    expect(sent.out).toEqual([]);
    // Para el CLI una redirección es no tener respuesta: lo dice, y no enseña ningún código.
    expect(sent.err.filter((line) => line.includes("unexpected redirect"))).toHaveLength(3);
    expect(sent.err.some((line) => line.startsWith("Error: el relayer no contestó ("))).toBe(true);
    expect(sent.err.some((line) => line.startsWith("No se sabe si el lote quedó emitido."))).toBe(true);
    // Lo intentó las tres veces contra quien redirige, y el relayer de verdad no recibió nada.
    expect(detour.hits()).toBe(3);
    expect(state.invites.list({}).length).toBe(0);
    expect(state.audit.head().count).toBe(1);
  });
});

describe("el binario raiz-relayer, en otro proceso", () => {
  it("[TM-INV-12] invites issue: los códigos por la salida estándar y nada más; el resumen, por la de error; la clave, de un archivo", async () => {
    const { origin, audience, redeem } = await listening();
    const secretFile = join(tmpDir(), "operador.secret");
    writeFileSync(secretFile, `${SECRET}\n`);
    const env = {
      RAIZ_RELAYER_URL: origin,
      RAIZ_OPERATOR_KEY_ID: KEY_ID,
      RAIZ_OPERATOR_AUDIENCE: audience,
      RAIZ_OPERATOR_SECRET_FILE: secretFile,
      RAIZ_OPERATOR_SECRET: "",
    };

    const issued = await binary([...ISSUE, "2"], env);
    expect(issued.stderr).toMatch(/^Lote [0-9a-f]{16}: 2 códigos emitidos/);
    expect(issued.code).toBe(0);
    const codes = lines(issued.stdout);
    expect(codes).toHaveLength(2);
    for (const code of codes) expect(code).toMatch(CODE_RE);
    expect(issued.stdout + issued.stderr).not.toContain(SECRET);
    // Lo que escribió vale: se canjea.
    expect((await redeem(codes[0] ?? "", freshAddr())).status).toBe(200);

    // Una orden mal escrita: sale con 2 y no escribe nada por la salida estándar.
    const wrong = await binary([...ISSUE, "0"], env);
    expect(wrong.code).toBe(2);
    expect(wrong.stdout).toBe("");
    expect(wrong.stderr).toContain("entre 1 y 500");
  }, 120_000);
});
