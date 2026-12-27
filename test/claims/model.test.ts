/**
 * El modelo de amenazas y los tests dicen lo mismo, sin esperar al informe:
 * cada etiqueta `[TM-…]` de un test nombra una afirmación que existe, cada
 * afirmación tiene algún test que la cita, y el documento lista las mismas
 * afirmaciones, con las mismas palabras, que el archivo que lee el informe.
 *
 * Que esos tests pasen, y que ninguno esté saltado, lo comprueba
 * `scripts/claims-report.mjs` contra el JUnit, en CI.
 */
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { claimTags, loadClaims } from "../../scripts/claims-report.mjs";

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const claims = loadClaims(JSON.parse(read("docs/threat-model.claims.json")));

/** Los archivos de test, menos los de este mismo informe (sus ejemplos llevan etiquetas inventadas). */
function testFiles(dir = "test"): string[] {
  return readdirSync(new URL(`../../${dir}/`, import.meta.url), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return path === "test/claims" ? [] : testFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

describe("el archivo de afirmaciones", () => {
  it("trae las 24 del plan del SOW 2, las 3 del índice de eventos, las de la interfaz v2 (las del R3, la de la conciliación del R7, la del arranque, las del R6 y las del R4) y las del pago diferido, en ese orden", () => {
    const numbered = (prefix: string, upTo: number): string[] => Array.from({ length: upTo }, (_, i) => `${prefix}-${String(i + 1).padStart(2, "0")}`);
    expect(claims.map((claim) => claim.id)).toEqual([
      ...numbered("TM-INV", 12),
      ...numbered("TM-OP", 4),
      ...numbered("TM-DUR", 5),
      "TM-LIM-01",
      "TM-LOG-01",
      "TM-DB-01",
      ...numbered("TM-EVT", 3),
      "TM-V2-01",
      "TM-V2-02",
      "TM-V2-03",
      "TM-V2-04",
      "TM-V2-06",
      "TM-V2-11",
      "TM-V2-12",
      "TM-V2-13",
      "TM-V2-14",
      "TM-V2-15",
      ...Array.from({ length: 5 }, (_, i) => `TM-V2-${21 + i}`),
      ...Array.from({ length: 11 }, (_, i) => `TM-PKT-${20 + i}`),
    ]);
  });
});

/** Qué archivos de test citan cada afirmación, y las etiquetas mal escritas. */
const cited = new Map<string, string[]>();
const malformed: string[] = [];
for (const file of testFiles()) {
  const tags = claimTags(read(file));
  for (const id of tags.ids) cited.set(id, [...(cited.get(id) ?? []), file]);
  for (const tag of tags.malformed) malformed.push(`${file}: ${tag}`);
}

describe("los tests y las afirmaciones", () => {
  it("ninguna etiqueta está mal escrita", () => {
    expect(malformed).toEqual([]);
  });

  it("toda etiqueta de un test nombra una afirmación que existe", () => {
    const known = new Set(claims.map((claim) => claim.id));
    expect([...cited.keys()].filter((id) => !known.has(id))).toEqual([]);
  });

  it("toda afirmación la cita algún test", () => {
    expect(claims.filter((claim) => !cited.has(claim.id)).map((claim) => claim.id)).toEqual([]);
  });
});

describe("el documento", () => {
  const doc = read("docs/threat-model.md");

  it("lista cada afirmación con su identificador y las mismas palabras", () => {
    for (const claim of claims) expect(doc, claim.id).toContain(`| ${claim.id} | ${claim.claim} |`);
  });

  it("de cada afirmación dice en qué archivos de test se prueba, y son los que la citan", () => {
    for (const claim of claims) {
      const start = `| ${claim.id} | ${claim.claim} |`;
      const row = doc.split("\n").find((line) => line.startsWith(start));
      expect(row, claim.id).toBeDefined();
      const files = [...(row as string).slice(start.length).matchAll(/`(test\/[^`]+)`/g)].map((match) => match[1]);
      expect(files, claim.id).toEqual([...(cited.get(claim.id) ?? [])].sort());
    }
  });

  it("no nombra ninguna afirmación que no esté en el archivo", () => {
    const known = new Set(claims.map((claim) => claim.id));
    const named = [...new Set([...doc.matchAll(/\bTM-[A-Z][A-Z0-9]*-[0-9]+\b/g)].map((match) => match[0]))];
    expect(named.filter((id) => !known.has(id))).toEqual([]);
  });

  it("dice, tal cual, los límites que el plan pide que diga", () => {
    for (const limit of [
      "Solo testnet, sin auditoría de seguridad, no apto para dinero real.",
      "`node:sqlite` está en \"release candidate\" en Node 24.",
      "Una sola instancia por cuenta firmante. Dos instancias con volúmenes distintos no se ven entre sí.",
      "El código de invitación es al portador y no prueba control de la dirección.",
      "La IP se seudonimiza, no se anonimiza.",
      "El índice de eventos puede tener huecos si el relayer estuvo caído más que la retención del RPC; se reportan.",
      "No se afirma reproducibilidad bit a bit de la imagen.",
    ]) {
      expect(doc, limit).toContain(limit);
      expect(read("README.md"), limit).toContain(limit);
    }
  });
});
