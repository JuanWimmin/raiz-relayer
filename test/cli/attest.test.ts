/** `raiz-relayer attest verify`, con la cadena de un teléfono de verdad. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AttestationReport } from "../../src/attest/verify.js";
import { type CliIo, runCli, runCliAsync } from "../../src/cli/run.js";
import { CHALLENGE, POCKET } from "../helpers/attestVectors.js";
import { CAPTURED_AT, phoneBundle, phoneOf } from "../helpers/phones.js";
import { tmpDir } from "../helpers/tmp.js";

const LIST = JSON.stringify({ entries: { a1b2: { status: "REVOKED" } } });
const phone = phoneOf("moto-g04");
const { singleUse } = phone.keys;
const APP = ["--app", `${phone.app.packageName}:${phone.app.signingDigest.toUpperCase()}`];
const AT = ["--at", "2026-12-27T01:00:00Z"];

/** Corre la orden sobre un archivo con esos bytes. */
async function run(args: string[], io: Partial<CliIo> = {}, bytes: Uint8Array = phoneBundle(singleUse)) {
  const file = join(tmpDir(), "paquete.bin");
  writeFileSync(file, bytes);
  const [out, err]: [string[], string[]] = [[], []];
  const online = (async () => new Response(LIST)) as typeof fetch;
  const code = await runCliAsync(["attest", "verify", file, ...args], { env: {}, out: (l) => out.push(l), err: (l) => err.push(l), fetch: online, ...io });
  return { code, report: (out.length > 0 ? JSON.parse(out.join("\n")) : undefined) as (AttestationReport & { live: boolean }) | undefined, err: err.join("\n") };
}

describe("attest verify", () => {
  it("una llave de nivel B: sale con 0, el informe en JSON y el resumen aparte", async () => {
    const { code, report, err } = await run(["--challenge", singleUse.challenge, ...APP], { now: () => CAPTURED_AT.getTime() });
    expect(code).toBe(0);
    expect(report).toMatchObject({ format: "raiz-attest/1", accepted: true, live: true, date: "2026-12-27T01:00:00.000Z", keys: [{ result: "B" }], revocationList: { size: 1 } });
    expect(err).toBe("Llave 0: nivel B: que firme una sola vez lo impone Android.\nEl bolsillo puede recibir recibos.");
  });

  it("por defecto exige la app de RAÍZ: la de ensayo sale rechazada, con 1 y con el motivo", async () => {
    const { code, report, err } = await run(["--challenge", singleUse.challenge, ...AT]);
    expect(code).toBe(1);
    expect(report).toMatchObject({ accepted: false, app: { packageName: "com.raiz.app" }, keys: [{ result: "rejected", reasons: [{ code: "wrong_app" }] }] });
    expect(err).toContain("Llave 0: rechazada.\n  La llave no es de com.raiz.app");
    expect(err).toContain("El bolsillo no puede recibir ningún recibo.");
  });

  it("saca el reto del bolsillo, en testnet o en otra red", async () => {
    const pocket = ["--contract", POCKET.contract, "--pocket", POCKET.pocketId];
    expect((await run(pocket)).report?.challenge).toBe(CHALLENGE.toString("hex"));
    expect((await run([...pocket, "--passphrase", POCKET.networkPassphrase])).report?.challenge).toBe(CHALLENGE.toString("hex"));
    expect((await run([...pocket, "--passphrase", "Otra red"])).report?.challenge).not.toBe(CHALLENGE.toString("hex"));
  });

  it("repite una verificación de otro día, y lo dice", async () => {
    const list = join(tmpDir(), "lista.json");
    writeFileSync(list, LIST);
    const offline = (() => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
    const args = ["--challenge", singleUse.challenge, ...APP];
    const { code, report, err } = await run([...args, ...AT, "--revocation-list", list], { fetch: offline });
    expect(code).toBe(0);
    expect(report).toMatchObject({ accepted: true, live: false });
    expect(err).toContain("Repetición:");
    // Basta una de las dos para que no sea una verificación de ahora.
    expect((await run([...args, ...AT])).report?.live).toBe(false);
    expect((await run([...args, "--revocation-list", list], { fetch: offline, now: () => CAPTURED_AT.getTime() })).report?.live).toBe(false);
  });

  it.each(["moto-g04", "samsung-tab-s10-fe", "oppo-cph2759"])("la salida publicada de %s se repite con su fecha y su lista: solo cambia `live`", async (name) => {
    const evidence = (file: string): string => fileURLToPath(new URL(`../../docs/evidencia/attest_2026-12-26/${file}`, import.meta.url));
    const published = JSON.parse(readFileSync(evidence(`${name}.json`), "utf8")) as AttestationReport & { live: boolean };
    const { packageName, signingDigest } = published.app;
    const args = ["--challenge", published.challenge, "--app", `${packageName}:${signingDigest}`, "--at", published.date, "--revocation-list", evidence("revocation-list.json")];
    const { code, report } = await run(args, {}, readFileSync(evidence(`${name}.bundle`)));
    expect(code).toBe(0);
    expect(published.live).toBe(true);
    expect(report).toEqual({ ...published, live: false });
  });

  it("sin la lista de revocación, sale rechazado y con 1", async () => {
    const { code, report, err } = await run(["--challenge", singleUse.challenge, ...APP, ...AT], { fetch: (() => Promise.reject(new TypeError("fetch failed"))) as typeof fetch });
    expect(code).toBe(1);
    expect(report).toMatchObject({ accepted: false, keys: [], reasons: [{ code: "revocation_list_unavailable" }] });
    expect(err).toContain("No hay lista de revocación de Google");
  });

  it("si no puede leer un archivo sale con 4 y no escribe ningún informe", async () => {
    const list = join(tmpDir(), "lista.json");
    writeFileSync(list, "<html>");
    for (const args of [["--revocation-list", join(tmpDir(), "no-existe.json")], ["--revocation-list", list]]) {
      const { code, report, err } = await run(["--challenge", singleUse.challenge, ...args]);
      expect([code, report]).toEqual([4, undefined]);
      expect(err).toMatch(/^Error: /);
    }
  });

  it.each([
    ["sin decir de qué bolsillo", "necesita --contract y --pocket, o --challenge", []],
    ["con medio bolsillo", "necesita --contract y --pocket, o --challenge", ["--contract", POCKET.contract]],
    ["con el bolsillo y el reto a la vez", "--challenge va solo", ["--challenge", singleUse.challenge, "--pocket", POCKET.pocketId]],
    ["con el reto y otra red", "--challenge va solo", ["--challenge", singleUse.challenge, "--passphrase", "Otra red"]],
    ["con un reto corto", "--challenge son 64", ["--challenge", "abcd"]],
    ["con una cuenta en vez de un contrato", "empieza por C", ["--contract", "GBQ5EGCMRZPGRGTCFF7AMNDKKJJDAB3NMO6KUAQVLN6OYIKZB7YP25UP", "--pocket", POCKET.pocketId]],
    ["con un bolsillo corto", "--pocket es el identificador", ["--contract", POCKET.contract, "--pocket", "abcd"]],
    ["con una app sin huella", "--app tiene la forma", ["--challenge", singleUse.challenge, "--app", "com.raiz.app"]],
    ["con una fecha sin hora", "--at es una fecha en UTC", ["--challenge", singleUse.challenge, "--at", "2026-12-26"]],
    ["con un mes que no existe", "--at es una fecha en UTC", ["--challenge", singleUse.challenge, "--at", "2026-13-26T00:00:00Z"]],
    ["con un día que no existe", "--at es una fecha en UTC", ["--challenge", singleUse.challenge, "--at", "2026-02-30T00:00:00Z"]],
    ["con una opción de otra orden", "la opción --json no va con attest verify", ["--challenge", singleUse.challenge, "--json"]],
    ["con dos archivos", "recibe un argumento", ["otro.bin", "--challenge", singleUse.challenge]],
  ])("es un uso incorrecto %s", async (_, message, args) => {
    const { code, report, err } = await run(args);
    expect([code, report]).toEqual([2, undefined]);
    expect(err.split("\n")[0]).toMatch(/^Uso incorrecto: /);
    expect(err.split("\n")[0]).toContain(message);
  });

  it("sin acción, o con otra, es un uso incorrecto; y no corre en modo síncrono", async () => {
    const err: string[] = [];
    const io: CliIo = { env: {}, out: () => {}, err: (line) => err.push(line) };
    for (const args of [["attest"], ["attest", "list"]]) {
      expect(await runCliAsync(args, io)).toBe(2);
      expect(err.splice(0)[0]).toBe("Uso incorrecto: attest recibe una acción: verify.");
    }
    expect(() => runCli(["attest", "verify"], io)).toThrow("es asíncrono");
  });
});
