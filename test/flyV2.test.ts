/**
 * `fly.v2.toml`, la configuración de `raiz-relayer-v2` (docs/deployment.md, "El relayer de v2 en Fly.io").
 * Lo que declara tiene que ser lo que el relayer acepta: si no, se descubriría al desplegar.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { RAIZ_APP } from "../src/attest/policy.js";
import { loadConfig } from "../src/config.js";

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** Los valores de texto de una tabla, con comillas dobles o simples (las que lleva el JSON de las llaves). */
function table(toml: string, name: string): Record<string, string> {
  const body = new RegExp(`^\\[${name}\\]\\n([\\s\\S]*?)(?=^\\[|$(?![\\s\\S]))`, "m").exec(toml)?.[1] ?? "";
  return Object.fromEntries([...body.matchAll(/^\s*([A-Za-z_]+)\s*=\s*(?:"([^"]*)"|'([^']*)')\s*$/gm)].map((m) => [m[1]!, m[2] ?? m[3]!]));
}

const toml = read("fly.v2.toml");
const declared = table(toml, "env");

describe("fly.v2.toml", () => {
  it("es otra app que la de v1, en una sola máquina que no se apaga", () => {
    const app = (text: string): string | undefined => /^app = "([^"]+)"$/m.exec(text)?.[1];
    expect(app(toml)).toBe("raiz-relayer-v2");
    expect(app(read("fly.toml"))).toBe("raiz-relayer");
    expect(toml).toMatch(/^\s*auto_stop_machines = "off"$/m);
    expect(toml).toMatch(/^\s*min_machines_running = 1$/m);
  });

  it("el relayer la acepta sin avisos: contratos v2, pago diferido, bóveda apagada y la IP, de la cabecera de Fly", () => {
    const inRepo = (name: string): string => fileURLToPath(new URL(`../${declared[name]}`, import.meta.url));
    const { config, warnings } = loadConfig({
      ...declared,
      DEPLOYMENTS_FILE: inRepo("DEPLOYMENTS_FILE"),
      POCKET_DEPLOYMENT_FILE: inRepo("POCKET_DEPLOYMENT_FILE"),
      RELAYER_SIGNER_SECRET: Keypair.random().secret(),
      RECEIPT_SIGNING_SECRET: Keypair.random().secret(),
    });
    expect(warnings).toEqual([]);
    expect(config.deploymentsSchema).toBe(2);
    expect(config.pocket).toMatchObject({ contract: "CB3DKXZDCHI4PPX2FOPRXAEOJ3CJMDJ6EPXOURMI7H7ZAYRKWWHCKKZ3", app: RAIZ_APP });
    expect(config.vaultEndpointsEnabled).toBe(false);
    expect(config.faucetAmountStroops).toBeGreaterThanOrEqual(265_200_000n); // con un pedido se abre un sobre de 26 USDC
    expect(config.clientIp).toEqual({ source: "header", header: "fly-client-ip", trustedProxies: ["172.16.0.0/12"] });
  });

  it("lleva una llave activa por cada propósito del operador, todas distintas", () => {
    const keys = JSON.parse(declared["OPERATOR_KEYS"] ?? "[]") as { publicKey: string; purpose: string; status: string }[];
    expect(keys.filter((k) => k.status === "active").map((k) => k.purpose).sort()).toEqual(["credentials", "invites", "registry"]);
    expect(new Set(keys.map((k) => k.publicKey)).size).toBe(keys.length);
  });

  it("la base vive en el volumen y se migra al arrancar", () => {
    const image = /DATABASE_PATH=(\S+)/.exec(read("Dockerfile"))?.[1] ?? "";
    expect(image.startsWith(`${table(toml, "mounts")["destination"]}/`)).toBe(true);
    expect(declared["MIGRATE_ON_START"]).toBe("true");
  });
});
