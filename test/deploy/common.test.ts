/**
 * Las piezas que comparten los scripts del despliegue de referencia
 * (scripts/deploy/common.ts): lo que escriben en disco, cómo esperan y qué
 * dan por bueno.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CheckFailed,
  Checklist,
  at,
  fundWithFriendbot,
  http,
  imageDigest,
  parseJsonLines,
  relayerEnvFile,
  waitFor,
  writeNewFile,
} from "../../scripts/deploy/common.js";
import { tmpDir } from "../helpers/tmp.js";

const DIGEST = `sha256:${"ab".repeat(32)}`;
const noSleep = async (): Promise<void> => undefined;

/** Un `fetch` que contesta, en orden, lo que se le diga. Lo que sea un Error, lo lanza. */
function scriptedFetch(replies: Array<{ status: number; body: string } | Error>): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fake = (async (input: Parameters<typeof fetch>[0]) => {
    calls.push(String(input));
    const next = replies.shift();
    if (next === undefined) throw new Error("scriptedFetch: no quedan respuestas");
    if (next instanceof Error) throw next;
    return new Response(next.body, { status: next.status });
  }) as typeof fetch;
  return { fetch: fake, calls };
}

describe("lista de comprobaciones", () => {
  it("anota cada comprobación y corta en la primera que no se cumple", () => {
    const printed: string[] = [];
    const checks = new Checklist((line) => void printed.push(line));
    checks.expect("uno", true, "bien");
    checks.warn("mira esto");
    expect(() => checks.expect("dos", false, "se vio otra cosa")).toThrow(CheckFailed);
    expect(checks.results).toEqual([
      { name: "uno", ok: true, detail: "bien" },
      { name: "dos", ok: false, detail: "se vio otra cosa" },
    ]);
    expect(checks.warnings).toEqual(["mira esto"]);
    expect(printed).toHaveLength(3);
    expect(printed[2]).toContain("FALLO");
  });
});

describe("el .env de Compose", () => {
  it("escribe los valores sin comillas, y la entrada de OPERATOR_KEYS pasa tal cual", () => {
    const entry = '{"id":"op-ci","publicKey":"GB43KVROR7TFJ6KAPCYRF2FJROTZAH4FHLTJLPWX4DRZCC5NASLGITR6","purpose":"invites","status":"active"}';
    const text = relayerEnvFile({ NETWORK: "testnet", OPERATOR_KEYS: `[${entry}]`, RELAYER_IMAGE: `ghcr.io/x/raiz-relayer@${DIGEST}` });
    expect(text).toBe(`NETWORK=testnet\nOPERATOR_KEYS=[${entry}]\nRELAYER_IMAGE=ghcr.io/x/raiz-relayer@${DIGEST}\n`);
  });

  it.each([
    ["un salto de línea", "a\nb"],
    ["un comentario en línea", "valor # comentario"],
    ["comillas al principio", '"valor"'],
    ["un signo de dólar", "a$HOME"],
  ])("se niega a escribir un valor con %s: Compose lo leería distinto", (_what, value) => {
    expect(() => relayerEnvFile({ CLAVE: value })).toThrow(/no se puede escribir sin comillas/);
  });

  it("el mensaje de ese error no repite el valor", () => {
    try {
      relayerEnvFile({ RELAYER_ADMIN_SECRET: "valor-secreto$" });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).toContain("RELAYER_ADMIN_SECRET");
      expect((e as Error).message).not.toContain("valor-secreto");
    }
  });

  it("un archivo que ya existe no se pisa", () => {
    const file = join(tmpDir(), ".env");
    writeFileSync(file, "MIO=1\n");
    expect(() => writeNewFile(file, "OTRO=2\n", 0o600)).toThrow(/ya existe y no se sobrescribe/);
    expect(readFileSync(file, "utf8")).toBe("MIO=1\n");
    const fresh = join(tmpDir(), ".env");
    writeNewFile(fresh, "OTRO=2\n", 0o600);
    expect(readFileSync(fresh, "utf8")).toBe("OTRO=2\n");
  });
});

describe("lecturas", () => {
  it("`at` sigue una ruta y devuelve undefined si algún tramo no existe", () => {
    const value = { events: { throughLedger: 7, sources: [1] } };
    expect(at(value, "events.throughLedger")).toBe(7);
    expect(at(value, "events.nada.mas")).toBeUndefined();
    expect(at(value, "events.sources.0")).toBeUndefined();
    expect(at(null, "x")).toBeUndefined();
  });

  it("del log se leen las líneas JSON y se salta lo demás", () => {
    const text = ['{"level":30,"msg":"base de datos lista","schemaVersion":3}', "relayer-1  | texto suelto", "", '{"cortada":', "[1,2]", '{"level":60,"msg":"x"}'].join("\n");
    expect(parseJsonLines(text)).toEqual([
      { level: 30, msg: "base de datos lista", schemaVersion: 3 },
      { level: 60, msg: "x" },
    ]);
  });

  it("una respuesta que no es JSON no lanza: queda el texto", async () => {
    const { fetch } = scriptedFetch([{ status: 502, body: "<html>Bad Gateway</html>" }]);
    expect(await http("GET", "http://127.0.0.1:1/x", { fetch })).toEqual({ status: 502, body: undefined, text: "<html>Bad Gateway</html>" });
  });
});

describe("el digest de la imagen", () => {
  it("si la referencia lo trae, es ese", () => {
    expect(imageDigest(`ghcr.io/x/raiz-relayer@${DIGEST}`, { Id: "sha256:otro", RepoDigests: [] })).toEqual({ digest: DIGEST, fromRegistry: true });
  });

  it("si vino de un registro por su tag, el de RepoDigests", () => {
    expect(imageDigest("ghcr.io/x/raiz-relayer:0.4.0", { Id: "sha256:otro", RepoDigests: [`ghcr.io/x/raiz-relayer@${DIGEST}`] })).toEqual({
      digest: DIGEST,
      fromRegistry: true,
    });
  });

  it("si se construyó aquí no hay digest de registro: queda su id local, y se dice", () => {
    const id = `sha256:${"cd".repeat(32)}`;
    expect(imageDigest("raiz-relayer:e2e", { Id: id, RepoDigests: [] })).toEqual({ digest: id, fromRegistry: false });
    expect(imageDigest("raiz-relayer:e2e", {})).toEqual({ digest: null, fromRegistry: false });
  });
});

describe("esperas", () => {
  it("un fallo de red cuenta como «todavía no», y devuelve lo que la sonda acabe dando", async () => {
    let n = 0;
    const value = await waitFor(
      "algo",
      async () => {
        n += 1;
        if (n === 1) throw new Error("ECONNREFUSED");
        return n === 3 ? "listo" : undefined;
      },
      { timeoutMs: 10_000, everyMs: 1, sleep: noSleep },
    );
    expect(value).toBe("listo");
    expect(n).toBe(3);
  });

  it("al vencer el plazo falla con lo último que se vio", async () => {
    let clock = 0;
    const pending = waitFor(
      "GET /v1/live",
      async () => {
        throw new Error("ECONNREFUSED 127.0.0.1:8080");
      },
      { timeoutMs: 3_000, everyMs: 1_000, now: () => clock, sleep: async (ms) => void (clock += ms) },
    );
    await expect(pending).rejects.toThrow("GET /v1/live: no se cumplió en 3 s (lo último: ECONNREFUSED 127.0.0.1:8080)");
  });
});

describe("friendbot", () => {
  const ACCOUNT = "GB43KVROR7TFJ6KAPCYRF2FJROTZAH4FHLTJLPWX4DRZCC5NASLGITR6";

  it("reintenta cuando friendbot falla o no contesta", async () => {
    const { fetch, calls } = scriptedFetch([{ status: 503, body: "" }, new Error("timeout"), { status: 200, body: "{}" }]);
    await fundWithFriendbot(ACCOUNT, { fetch, sleep: noSleep, url: "https://friendbot.example" });
    expect(calls).toEqual(Array.from({ length: 3 }, () => `https://friendbot.example/?addr=${ACCOUNT}`));
  });

  it("«ya estaba fondeada» cuenta como bien: es un reintento después de una respuesta perdida", async () => {
    const { fetch } = scriptedFetch([{ status: 400, body: '{"detail":"account already funded to starting balance"}' }]);
    await expect(fundWithFriendbot(ACCOUNT, { fetch, sleep: noSleep })).resolves.toBeUndefined();
  });

  it("se rinde después de los intentos que se le dan, y lo dice", async () => {
    const { fetch, calls } = scriptedFetch([{ status: 500, body: "" }, { status: 500, body: "" }]);
    await expect(fundWithFriendbot(ACCOUNT, { fetch, sleep: noSleep, attempts: 2 })).rejects.toThrow(/friendbot: no fondeó la cuenta .* en 2 intentos \(lo último: HTTP 500\)/);
    expect(calls).toHaveLength(2);
  });
});
