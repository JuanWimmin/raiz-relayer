/**
 * La documentación no promete lo que no existe:
 *  - cada enlace interno de un `.md` del repositorio lleva a un archivo que
 *    está ahí y, si nombra una sección, a un encabezado de ese archivo;
 *  - están los siete documentos que deja el E1, y el README los enlaza;
 *  - cada ruta que registra la app, con un despliegue de esquema 1 y con uno
 *    de esquema 2 y `pocket`, está en docs/api.md y en el README;
 *  - los vectores del código de invitación que copia su documento son los del
 *    archivo de vectores;
 *  - cada comando `npm run …` que cita la documentación existe en package.json;
 *  - cada script, workflow o archivo que cita existe, salvo los que todavía no
 *    han llegado (`PENDING`, con su porqué).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { makeApp } from "../helpers/app.js";
import { deploymentV2, newContract, writeDeployments } from "../helpers/deployments.js";
import { VECTORS_OPERATOR, pocketDeployment, writePocketDeployment } from "../helpers/pocket.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8").replace(/\r\n/g, "\n");

/** Los `.md` del repositorio, sin lo que no es suyo. */
function markdownFiles(dir = ""): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) return ["node_modules", ".git", "dist", "coverage", "reports", "data"].includes(entry.name) ? [] : markdownFiles(path);
    return entry.name.endsWith(".md") ? [path] : [];
  });
}

/** Las líneas de un documento que no están dentro de un bloque de código. */
function prose(text: string): string[] {
  let fenced = false;
  return text.split("\n").filter((line) => {
    if (line.startsWith("```")) {
      fenced = !fenced;
      return false;
    }
    return !fenced;
  });
}

/** El ancla que GitHub le da a un encabezado: minúsculas, sin puntuación, espacios por guiones. */
function slug(title: string): string {
  return title
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/ /g, "-");
}

/** Las anclas de un documento, en orden; un título repetido lleva `-1`, `-2`… */
function anchors(text: string): string[] {
  const seen = new Map<string, number>();
  return prose(text).flatMap((line) => {
    const heading = /^#{1,6} (.*)$/.exec(line);
    if (heading?.[1] === undefined) return [];
    const base = slug(heading[1].trim());
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return [n === 0 ? base : `${base}-${n}`];
  });
}

/** Los destinos de los enlaces de un documento, sin los de dentro de un trozo de código. */
function links(text: string): string[] {
  return prose(text).flatMap((line) => [...line.replace(/`[^`]*`/g, "").matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1] as string));
}

/** Las rutas de `app.printRoutes()`, que las da en árbol: `METHOD /ruta/completa`. */
function routesOf(tree: string): string[] {
  const path: string[] = [];
  const routes: string[] = [];
  for (const line of tree.split("\n")) {
    const node = /^((?:[│ ] {3})*)[├└]── (\S+)(?: \(([A-Z, ]+)\))?$/.exec(line);
    if (node === null) continue;
    path.length = (node[1] as string).length / 4;
    path.push(node[2] as string);
    for (const method of (node[3] ?? "").split(", ")) {
      if (method !== "" && method !== "HEAD" && method !== "OPTIONS") routes.push(`${method} ${path.join("")}`);
    }
  }
  return routes;
}

const FILES = markdownFiles();
const ANCHORS = new Map(FILES.map((file) => [file, new Set(anchors(read(file)))]));

describe("los enlaces internos de la documentación", () => {
  it("el ancla de un encabezado se calcula como lo hace GitHub", () => {
    expect(slug("Modelo de amenazas (testnet, honesto)")).toBe("modelo-de-amenazas-testnet-honesto");
    expect(slug("`GET /v1/live` (público, sin red)")).toBe("get-v1live-público-sin-red");
    expect(slug("HTTP ↔ `error.code`")).toBe("http--errorcode");
    expect(slug("Runbook: rotación de la clave del admin")).toBe("runbook-rotación-de-la-clave-del-admin");
    expect(slug("`POST /v1/register-merchant` → `Pool.register_merchant(MerchantData)`")).toBe("post-v1register-merchant--poolregister_merchantmerchantdata");
    expect(slug("1. El tag")).toBe("1-el-tag");
    expect(anchors("# A\n\n## Lo mismo\n\n```\n# no es un encabezado\n```\n\n## Lo mismo\n\n### Lo mismo\n")).toEqual(["a", "lo-mismo", "lo-mismo-1", "lo-mismo-2"]);
  });

  it("hay documentos que revisar, y entre ellos los del E1", () => {
    for (const doc of ["README.md", "docs/api.md", "docs/build.md", "docs/data-inventory.md", "docs/deployment.md", "docs/invite-code.md", "docs/operations.md", "docs/threat-model.md"]) {
      expect(FILES, doc).toContain(doc);
    }
  });

  it("cada enlace lleva a un archivo que existe y, si nombra una sección, a un encabezado que está ahí", () => {
    const broken: string[] = [];
    let checked = 0;
    for (const file of FILES) {
      for (const target of links(read(file))) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // https:, mailto:…
        checked += 1;
        const [path = "", fragment] = target.split("#", 2);
        const resolved = path === "" ? file : posix.normalize(posix.join(posix.dirname(file), decodeURIComponent(path)));
        if (resolved.startsWith("..") || !existsSync(join(ROOT, resolved))) {
          broken.push(`${file}: ${target} → no existe ${resolved}`);
          continue;
        }
        if (fragment === undefined || fragment === "") continue;
        const known = ANCHORS.get(resolved);
        if (known === undefined) {
          if (statSync(join(ROOT, resolved)).isFile() && !resolved.endsWith(".md")) continue; // un ancla de línea en un archivo de código
          broken.push(`${file}: ${target} → ${resolved} no es un documento`);
        } else if (!known.has(decodeURIComponent(fragment))) {
          broken.push(`${file}: ${target} → ${resolved} no tiene la sección #${fragment}`);
        }
      }
    }
    expect(broken).toEqual([]);
    expect(checked).toBeGreaterThan(150);
  });

  it("el README enlaza cada documento de docs/ que deja el E1", () => {
    const fromReadme = new Set(links(read("README.md")).map((target) => target.split("#")[0]));
    for (const doc of ["docs/api.md", "docs/build.md", "docs/data-inventory.md", "docs/deployment.md", "docs/invite-code.md", "docs/operations.md", "docs/threat-model.md"]) {
      expect(fromReadme, doc).toContain(doc);
    }
  });

  it("cada documento del E1 abre diciendo que es solo testnet", () => {
    for (const doc of ["docs/api.md", "docs/build.md", "docs/data-inventory.md", "docs/deployment.md", "docs/invite-code.md", "docs/operations.md", "docs/threat-model.md"]) {
      expect(read(doc).split("\n").slice(0, 4).join("\n"), doc).toContain("> **Solo testnet, sin auditoría de seguridad, no apto para dinero real.**");
    }
  });
});

describe("lo que la documentación cita existe", () => {
  it("cada ruta que registra la app está en docs/api.md y en el README", async () => {
    const app = await makeApp();
    const routes = routesOf(app.printRoutes({ commonPrefix: false }));
    await app.close();
    expect(routes.sort()).toEqual([
      "GET /v1/events",
      "GET /v1/health",
      "GET /v1/live",
      "GET /v1/operator/invites",
      "POST /v1/faucet",
      "POST /v1/invites/redeem",
      "POST /v1/mint-resident",
      "POST /v1/operator/invites",
      "POST /v1/operator/invites/revoke",
      "POST /v1/register-merchant",
      "POST /v1/vault/deposit",
      "POST /v1/vault/redeem",
    ]);
    for (const doc of ["docs/api.md", "README.md"]) {
      const text = read(doc);
      for (const route of routes) expect(text, `${doc}: ${route}`).toContain(`\`${route}\``);
    }
  });

  it("los vectores que copia docs/invite-code.md son los de docs/vectors/raiz-invite-v1.json", () => {
    const doc = read("docs/invite-code.md");
    const reference = JSON.parse(read("docs/vectors/raiz-invite-v1.json")) as {
      alphabet: string;
      vectors: Array<{ entropyHex: string; code: string; sha256: string }>;
      equivalents: Array<{ typed: string; normalized: string }>;
    };
    expect(doc).toContain(`\`${reference.alphabet}\``);
    expect(reference.vectors.length).toBeGreaterThan(0);
    for (const vector of reference.vectors) expect(doc).toContain(`| \`${vector.entropyHex}\` | \`${vector.code}\` | \`${vector.sha256}\` |`);
    for (const pair of reference.equivalents) expect(doc).toContain(`| \`${pair.typed}\` | \`${pair.normalized}\` |`);
    // Y no trae ninguno de más.
    expect([...doc.matchAll(/^\| `[0-9a-f]{24}` \|/gm)]).toHaveLength(reference.vectors.length);
  });

  it("cada `npm run …` que cita la documentación es un script de package.json", () => {
    const scripts = Object.keys((JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts);
    const cited = new Map<string, string>();
    for (const file of FILES) {
      for (const match of read(file).matchAll(/npm run ([a-z][\w:-]*)/g)) cited.set(match[1] as string, file);
    }
    expect(cited.size).toBeGreaterThan(5);
    expect([...cited].filter(([script]) => !scripts.includes(script)).map(([script, file]) => `${file}: npm run ${script}`)).toEqual([]);
  });

  it("cada script y cada workflow que cita la documentación del E1 está en el repositorio, salvo lo que se cita porque todavía no ha llegado", () => {
    const missing: string[] = [];
    const pendingCited = new Set<string>();
    for (const doc of ["README.md", "docs/api.md", "docs/build.md", "docs/data-inventory.md", "docs/deployment.md", "docs/invite-code.md", "docs/operations.md", "docs/threat-model.md"]) {
      for (const match of read(doc).matchAll(/(?<![\w./-])((?:scripts|src|test|config|\.github\/workflows)\/[\w./-]+\.(?:ts|mjs|sh|yml|yaml|json|db))(?![\w/-])/g)) {
        const path = match[1] as string;
        if (PENDING.has(path)) pendingCited.add(path);
        else if (!existsSync(join(ROOT, path))) missing.push(`${doc}: ${path}`);
      }
    }
    expect(missing).toEqual([]);
    // La excepción vale mientras el archivo no está. Cuando llegue, sobra: quítalo de PENDING.
    for (const path of PENDING.keys()) {
      expect(existsSync(join(ROOT, path)), `${path} ya está en el repositorio: quítalo de PENDING`).toBe(false);
      expect(pendingCited.has(path), `${path} ya no se cita: quítalo de PENDING`).toBe(true);
    }
  });

  it("cada ruta que registra la app con un despliegue de esquema 2 y el pago diferido está en docs/api.md y en el README", async () => {
    const v2 = deploymentV2();
    const app = await makeApp({
      env: {
        DEPLOYMENTS_FILE: writeDeployments(v2.json),
        RELAYER_SIGNER_SECRET: v2.operator.secret(),
        POCKET_DEPLOYMENT_FILE: writePocketDeployment(pocketDeployment(v2.json, newContract())),
      },
      receiptKeypair: VECTORS_OPERATOR,
    });
    const routes = routesOf(app.printRoutes({ commonPrefix: false }));
    await app.close();
    expect(routes.sort()).toEqual([
      "GET /v1/events",
      "GET /v1/health",
      "GET /v1/live",
      "GET /v1/metrics/contribution",
      "GET /v1/operator/invites",
      "POST /v1/envelopes",
      "POST /v1/faucet",
      "POST /v1/invites/redeem",
      "POST /v1/mint-resident",
      "POST /v1/operator/credentials/revoke",
      "POST /v1/operator/invites",
      "POST /v1/operator/invites/revoke",
      "POST /v1/operator/merchants/deregister",
      "POST /v1/operator/territories",
      "POST /v1/pockets/:id/receipts",
      "POST /v1/register-merchant",
      "POST /v1/vault/deposit",
      "POST /v1/vault/redeem",
    ]);
    for (const doc of ["docs/api.md", "README.md"]) {
      const text = read(doc);
      for (const route of routes) expect(text, `${doc}: ${route}`).toContain(`\`${route}\``);
    }
  });
});

/**
 * Archivos que la documentación cita y que todavía no están en el repositorio,
 * con el porqué. Solo lo que va a llegar con otro trabajo, no lo que se borró.
 */
const PENDING = new Map<string, string>();
