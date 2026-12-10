/**
 * El informe de afirmaciones (scripts/claims-report.mjs): cruza las
 * afirmaciones del modelo de amenazas con el reporte JUnit de los tests y falla
 * si una afirmación se queda sin respaldo.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildReport, claimTags, decodeXml, loadClaims, main, parseJunit, renderSummary } from "../../scripts/claims-report.mjs";
import { tmpDir } from "../helpers/tmp.js";

type Status = "passed" | "failed" | "skipped";
const CLAIMS = [
  { id: "TM-AAA-01", group: "uno", claim: "La primera" },
  { id: "TM-AAA-02", group: "uno", claim: "La segunda | con barra" },
  { id: "TM-BBB-01", group: "dos", claim: "La tercera" },
];
const test = (name: string, status: Status = "passed", file = "test/x.test.ts"): { file: string; name: string; status: Status } => ({ file, name, status });
const junitOf = (cases: Array<ReturnType<typeof test>>, declared: number | null = cases.length) => ({
  cases,
  declared: declared === null ? null : { tests: declared, failures: 0, errors: 0 },
});
const ALL_GOOD = [test("a > [TM-AAA-01] uno"), test("a > [TM-AAA-02] dos"), test("b > [TM-BBB-01] tres"), test("b > sin etiqueta")];

/** Un JUnit como el que escribe vitest. */
function xml(cases: string[], attrs = `tests="${cases.length}" failures="0" errors="0"`): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" ?>',
    `<testsuites name="vitest tests" ${attrs} time="1.5">`,
    '    <testsuite name="test/x.test.ts" timestamp="2026-12-09T00:00:00.000Z" hostname="h" tests="1" failures="0" errors="0" skipped="0" time="1">',
    ...cases.map((line) => `        ${line}`),
    "    </testsuite>",
    "</testsuites>",
    "",
  ].join("\n");
}

describe("leer el JUnit", () => {
  it("las entidades de XML vuelven a ser texto", () => {
    expect(decodeXml("a &gt; b &lt; c &amp; d &quot;e&quot; &apos;f&apos; &#241; &#xF1; &#x1F600;")).toBe("a > b < c & d \"e\" 'f' ñ ñ 😀");
    expect(decodeXml("&nada; &#xZZ; &amp;gt;")).toBe("&nada; &#xZZ; &gt;");
  });

  it("un caso que pasa, uno que falla, uno con error y uno saltado", () => {
    const junit = parseJunit(
      xml([
        '<testcase classname="test/a.test.ts" name="suite &gt; [TM-AAA-01] pasa" time="0.01">\n        </testcase>',
        '<testcase classname="test/a.test.ts" name="suite &gt; cerrado en la misma etiqueta" time="0.01"/>',
        '<testcase classname="test/a.test.ts" name="suite &gt; falla" time="0.01">\n            <failure message="expected 1 to be 2" type="AssertionError">\nAssertionError: expected 1 to be 2\n            </failure>\n        </testcase>',
        '<testcase classname="test/b.test.ts" name="suite &gt; revienta" time="0.01"><error message="boom"/></testcase>',
        '<testcase classname="test/b.test.ts" name="suite &gt; saltado" time="0">\n            <skipped/>\n        </testcase>',
      ]),
    );
    expect(junit.cases).toEqual([
      { file: "test/a.test.ts", name: "suite > [TM-AAA-01] pasa", status: "passed" },
      { file: "test/a.test.ts", name: "suite > cerrado en la misma etiqueta", status: "passed" },
      { file: "test/a.test.ts", name: "suite > falla", status: "failed" },
      { file: "test/b.test.ts", name: "suite > revienta", status: "failed" },
      { file: "test/b.test.ts", name: "suite > saltado", status: "skipped" },
    ]);
    expect(junit.declared).toEqual({ tests: 5, failures: 0, errors: 0 });
  });

  it("un `>` dentro de un atributo no cierra la etiqueta, y las comillas escapadas vuelven", () => {
    const junit = parseJunit(xml(['<testcase classname="test/a.test.ts" name="a > b &quot;c&quot; \'d\'" time="0.01"></testcase>']));
    expect(junit.cases).toEqual([{ file: "test/a.test.ts", name: "a > b \"c\" 'd'", status: "passed" }]);
  });

  it("lo que hay dentro de una sección CDATA es texto: ni cierra el caso, ni lo hace fallar, ni cuenta como otro caso", () => {
    const junit = parseJunit(
      xml([
        '<testcase classname="test/a.test.ts" name="imprime XML" time="0.01">\n            <system-out><![CDATA[</testcase> <failure message="no"/> <skipped/> <testcase name="fantasma"/>]]></system-out>\n        </testcase>',
        '<system-out><![CDATA[<testcase classname="x" name="otro fantasma"/>]]></system-out>',
        '<testcase classname="test/a.test.ts" name="el siguiente" time="0.01"></testcase>',
      ], 'tests="2" failures="0" errors="0"'),
    );
    expect(junit.cases).toEqual([
      { file: "test/a.test.ts", name: "imprime XML", status: "passed" },
      { file: "test/a.test.ts", name: "el siguiente", status: "passed" },
    ]);
  });

  it("una etiqueta que solo empieza igual no es un caso, y sin raíz <testsuites> no hay total declarado", () => {
    const junit = parseJunit('<testsuite name="x"><testcases-extra a="1"/><testcase classname="f" name="uno"/></testsuite>');
    expect(junit).toEqual({ cases: [{ file: "f", name: "uno", status: "passed" }], declared: null });
  });

  it("un reporte cortado no se da por bueno", () => {
    expect(() => parseJunit('<testsuites tests="1"><testcase classname="f" name="uno">')).toThrow(/no tiene cierre/);
    expect(() => parseJunit('<testsuites tests="1"><testcase classname="f" name="uno')).toThrow(/no se cierra/);
    expect(() => parseJunit('<testsuites tests="1"><testcase classname="f"/></testsuites>')).toThrow(/no tiene nombre/);
  });
});

describe("las etiquetas en el nombre de un test", () => {
  it("una, varias o repetidas", () => {
    expect(claimTags("suite > [TM-INV-06] dos canjes simultáneos emiten una sola credencial")).toEqual({ ids: ["TM-INV-06"], malformed: [] });
    expect(claimTags("[TM-DUR-02] [TM-EVT-01] muere y [TM-DUR-02] otra vez")).toEqual({ ids: ["TM-DUR-02", "TM-EVT-01"], malformed: [] });
    expect(claimTags("sin etiqueta, con [corchetes] y [TMP] y [tmux]")).toEqual({ ids: [], malformed: [] });
  });

  // Como arriba: la etiqueta va en el cuerpo, no en el nombre del test.
  it("el grupo puede llevar cifras detrás de su primera letra, como el de la interfaz v2", () => {
    expect(claimTags("suite > [TM-V2-06] la clave del admin no arranca")).toEqual({ ids: ["TM-V2-06"], malformed: [] });
    expect(claimTags("suite > [TM-2V-06] algo")).toEqual({ ids: [], malformed: ["[TM-2V-06]"] });
    expect(claimTags("suite > [TM-V2-6] algo")).toEqual({ ids: [], malformed: ["[TM-V2-6]"] });
  });

  // El nombre de estos tests no lleva la etiqueta: el informe de verdad lee los nombres del JUnit y la señalaría.
  it.each(["[TM-INV-6]", "[TM-INV-006]", "[tm-inv-06]", "[TM INV 06]", "[TM-INV06]", "[TM_INV_06]", "[ TM-INV-06 ]", "[TM-inv-06]", "[TM]"])(
    "lo que parece una etiqueta y está mal escrita se señala (caso %#)",
    (tag) => {
      expect(claimTags(`suite > ${tag} algo`)).toEqual({ ids: [], malformed: [tag] });
    },
  );
});

describe("el archivo de afirmaciones", () => {
  it("devuelve la lista tal cual", () => {
    expect(loadClaims({ schema: 1, claims: CLAIMS })).toEqual(CLAIMS);
  });

  it("un id con cifras en el grupo vale si el grupo empieza por una letra", () => {
    const v2 = [{ id: "TM-V2-06", group: "interfaz v2", claim: "c" }];
    expect(loadClaims({ schema: 1, claims: v2 })).toEqual(v2);
    expect(() => loadClaims({ schema: 1, claims: [{ id: "TM-2V-06", group: "g", claim: "c" }] })).toThrow(/id que no vale: "TM-2V-06"/);
  });

  it.each<[string, unknown, RegExp]>([
    ["no es un objeto", null, /no tiene una lista/],
    ["no trae la lista", { claims: "x" }, /no tiene una lista/],
    ["la lista está vacía", { claims: [] }, /está vacío/],
    ["un id no tiene la forma", { claims: [{ id: "TM-AAA-1", group: "g", claim: "c" }] }, /id que no vale: "TM-AAA-1"/],
    ["un id falta", { claims: [{ group: "g", claim: "c" }] }, /id que no vale/],
    ["un id se repite", { claims: [CLAIMS[0], CLAIMS[0]] }, /repetida: TM-AAA-01/],
    ["una afirmación no tiene texto", { claims: [{ id: "TM-AAA-01", group: "g", claim: "  " }] }, /TM-AAA-01 no tiene texto/],
    ["una afirmación no tiene grupo", { claims: [{ id: "TM-AAA-01", claim: "c" }] }, /TM-AAA-01 no tiene grupo/],
    ["una entrada es null", { claims: [null] }, /id que no vale/],
  ])("si %s, no vale", (_what, json, failure) => {
    expect(() => loadClaims(json)).toThrow(failure);
  });
});

describe("cruzar afirmaciones y tests", () => {
  it("todas con un test que pasa: bien", () => {
    const report = buildReport(CLAIMS, junitOf(ALL_GOOD), { generatedAt: "2026-12-09T00:00:00.000Z", commit: "c".repeat(40) });
    expect(report.ok).toBe(true);
    expect(report.problems).toEqual([]);
    expect(report.totals).toEqual({ claims: 3, claimsPassed: 3, tests: 4, passed: 4, failed: 0, skipped: 0, tagged: 3 });
    expect(report.claims.map((row) => [row.id, row.status, row.passed])).toEqual([
      ["TM-AAA-01", "passed", 1],
      ["TM-AAA-02", "passed", 1],
      ["TM-BBB-01", "passed", 1],
    ]);
    expect(report.claims[0]?.tests).toEqual([{ file: "test/x.test.ts", name: "a > [TM-AAA-01] uno", status: "passed" }]);
    expect(report).toMatchObject({ generatedAt: "2026-12-09T00:00:00.000Z", commit: "c".repeat(40), ref: null, run: null, sources: null });
  });

  it("un test que cita dos afirmaciones cuenta para las dos", () => {
    const report = buildReport(CLAIMS, junitOf([test("[TM-AAA-01] [TM-AAA-02] dos a la vez"), test("[TM-BBB-01] tres")]));
    expect(report.ok).toBe(true);
    expect(report.claims.map((row) => row.passed)).toEqual([1, 1, 1]);
    expect(report.totals.tagged).toBe(2);
  });

  it("una afirmación sin ningún test: falla", () => {
    const report = buildReport(CLAIMS, junitOf(ALL_GOOD.filter((t) => !t.name.includes("TM-BBB-01"))));
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual([{ kind: "no-passing-test", claim: "TM-BBB-01", message: "TM-BBB-01 no tiene ningún test que pase" }]);
    expect(report.claims[2]).toMatchObject({ status: "failed", passed: 0 });
    expect(report.totals.claimsPassed).toBe(2);
  });

  it("un test etiquetado que está saltado: falla, aunque otro de la misma afirmación pase", () => {
    const report = buildReport(CLAIMS, junitOf([...ALL_GOOD, test("a > [TM-AAA-01] el que no corre", "skipped", "test/y.test.ts")]));
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual([
      { kind: "tagged-test-skipped", claim: "TM-AAA-01", file: "test/y.test.ts", test: "a > [TM-AAA-01] el que no corre", message: "Un test de TM-AAA-01 está saltado" },
    ]);
    expect(report.claims[0]).toMatchObject({ status: "failed", passed: 1, skipped: 1 });
  });

  it("una afirmación cuyo único test está saltado: dos problemas", () => {
    const report = buildReport(CLAIMS, junitOf([test("[TM-AAA-01] x", "skipped"), test("[TM-AAA-02] y"), test("[TM-BBB-01] z")]));
    expect(report.problems.map((p) => p.kind)).toEqual(["tagged-test-skipped", "no-passing-test"]);
  });

  it("un test etiquetado que falla: falla", () => {
    const report = buildReport(CLAIMS, junitOf([...ALL_GOOD, test("a > [TM-AAA-02] roto", "failed")]));
    expect(report.ok).toBe(false);
    expect(report.problems.map((p) => [p.kind, p.claim])).toEqual([["tagged-test-failed", "TM-AAA-02"]]);
    expect(report.claims[1]).toMatchObject({ status: "failed", passed: 1, failed: 1 });
  });

  it("un test que cita una afirmación que no existe: falla, y no cuenta para ninguna", () => {
    const report = buildReport(CLAIMS, junitOf([...ALL_GOOD, test("a > [TM-ZZZ-09] inventada")]));
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual([
      { kind: "unknown-claim", claim: "TM-ZZZ-09", file: "test/x.test.ts", test: "a > [TM-ZZZ-09] inventada", message: "Un test cita TM-ZZZ-09, que no está en el modelo de amenazas" },
    ]);
    expect(report.claims.every((row) => row.status === "passed")).toBe(true);
  });

  it("una etiqueta mal escrita: falla", () => {
    const report = buildReport(CLAIMS, junitOf([...ALL_GOOD, test("a > [TM-AAA-1] casi")]));
    expect(report.problems).toEqual([{ kind: "malformed-tag", file: "test/x.test.ts", test: "a > [TM-AAA-1] casi", message: "La etiqueta [TM-AAA-1] no tiene la forma [TM-XXX-NN]" }]);
  });

  it("un test sin etiqueta puede estar saltado o fallar: eso no es cosa de este informe", () => {
    const report = buildReport(CLAIMS, junitOf([...ALL_GOOD, test("x > saltado", "skipped"), test("x > roto", "failed")]));
    expect(report.ok).toBe(true);
    expect(report.totals).toMatchObject({ tests: 6, passed: 4, failed: 1, skipped: 1 });
  });

  it("si el JUnit declara más tests de los que trae, el informe no vale", () => {
    const report = buildReport(CLAIMS, junitOf(ALL_GOOD, 10));
    expect(report.ok).toBe(false);
    expect(report.problems.map((p) => p.kind)).toEqual(["junit-count-mismatch"]);
    expect(report.problems[0]?.message).toContain("declara 10 tests y trae 4");
    expect(buildReport(CLAIMS, junitOf(ALL_GOOD, null)).ok).toBe(true);
  });
});

describe("el resumen", () => {
  it("una fila por afirmación, con la barra escapada", () => {
    const summary = renderSummary(buildReport(CLAIMS, junitOf(ALL_GOOD), { commit: "abcdef0123456789" }));
    expect(summary).toContain("**3 de 3 afirmaciones** tienen al menos un test con nombre que pasa, y ninguno saltado ni fallando. Sin problemas.");
    expect(summary).toContain("Tests: 4 (4 pasan, 0 fallan, 0 saltados); 3 citan alguna afirmación. Commit `abcdef012345`.");
    expect(summary).toContain("| TM-AAA-02 | La segunda \\| con barra | 1 | bien |");
    expect(summary).not.toContain("#### Problemas");
  });

  it("dice qué falla y dónde", () => {
    const summary = renderSummary(buildReport(CLAIMS, junitOf([test("[TM-AAA-01] x"), test("[TM-AAA-02] y", "failed"), test("[TM-ZZZ-01] z")])));
    // Cuatro: el test que falla, el que cita una afirmación inventada, y las dos que se quedan sin ninguno que pase.
    expect(summary).toContain("**4 problemas.**");
    expect(summary).toContain("- TM-AAA-02 no tiene ningún test que pase");
    expect(summary).toContain("| TM-AAA-02 | La segunda \\| con barra | 0 | **FALLA** (1 fallan) |");
    expect(summary).toContain("| TM-BBB-01 | La tercera | 0 | **FALLA** |");
    expect(summary).toContain("#### Problemas");
    expect(summary).toContain("- Un test de TM-AAA-02 falla: `test/x.test.ts` · [TM-AAA-02] y");
    expect(summary).toContain("- Un test cita TM-ZZZ-01, que no está en el modelo de amenazas: `test/x.test.ts` · [TM-ZZZ-01] z");
    expect(summary).toContain("- TM-BBB-01 no tiene ningún test que pase");
  });
});

describe("el comando", () => {
  function files(cases: string[], claims: unknown = { schema: 1, claims: CLAIMS }): { dir: string; args: string[]; out: string; summary: string; junit: string; claims: string } {
    const dir = tmpDir();
    const paths = { claims: join(dir, "claims.json"), junit: join(dir, "junit.xml"), out: join(dir, "salida", "claims-report.json"), summary: join(dir, "resumen.md") };
    writeFileSync(paths.claims, JSON.stringify(claims));
    writeFileSync(paths.junit, xml(cases));
    return { dir, ...paths, args: ["--claims", paths.claims, "--junit", paths.junit, "--out", paths.out, "--summary", paths.summary] };
  }
  const passing = (id: string): string => `<testcase classname="test/a.test.ts" name="s &gt; [${id}] algo" time="0.01"></testcase>`;

  it("todo respaldado: sale con 0, escribe el informe y añade el resumen", () => {
    const f = files([passing("TM-AAA-01"), passing("TM-AAA-02"), passing("TM-BBB-01")]);
    writeFileSync(f.summary, "lo que ya había\n");
    const lines: string[] = [];
    const code = main(f.args, { GITHUB_SHA: "c".repeat(40), GITHUB_REF_NAME: "v0.4.0", GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "alguien/raiz-relayer", GITHUB_RUN_ID: "7" }, (line) => void lines.push(line));
    expect(code).toBe(0);

    const report = JSON.parse(readFileSync(f.out, "utf8")) as { ok: boolean; commit: string; ref: string; run: string; version: string; sources: { claims: { sha256: string }; junit: { sha256: string } }; claims: unknown[] };
    expect(report).toMatchObject({ ok: true, commit: "c".repeat(40), ref: "v0.4.0", run: "https://github.com/alguien/raiz-relayer/actions/runs/7" });
    expect(report.version).toBe((JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version);
    expect(report.claims).toHaveLength(3);
    // El informe dice de qué archivos salió: quien lo recibe puede comprobar que el JUnit adjunto es ese.
    expect(report.sources.junit.sha256).toBe(createHash("sha256").update(readFileSync(f.junit)).digest("hex"));
    expect(report.sources.claims.sha256).toBe(createHash("sha256").update(readFileSync(f.claims)).digest("hex"));

    const summary = readFileSync(f.summary, "utf8");
    expect(summary.startsWith("lo que ya había\n### Informe de afirmaciones")).toBe(true);
    expect(lines[lines.length - 1]).toContain("3 de 3 afirmaciones respaldadas; 3 tests (3 pasan, 0 fallan, 0 saltados).");
  });

  it("sin --summary usa GITHUB_STEP_SUMMARY, y sin ninguno no escribe resumen", () => {
    const f = files([passing("TM-AAA-01"), passing("TM-AAA-02"), passing("TM-BBB-01")]);
    const args = f.args.slice(0, 6);
    const step = join(f.dir, "step.md");
    expect(main(args, { GITHUB_STEP_SUMMARY: step }, () => undefined)).toBe(0);
    expect(readFileSync(step, "utf8")).toContain("### Informe de afirmaciones");
    expect(main(args, {}, () => undefined)).toBe(0);
    expect(readdirSync(f.dir).sort()).toEqual(["claims.json", "junit.xml", "salida", "step.md"]);
  });

  it("una afirmación sin test: sale con 1, y el informe queda escrito y lo dice", () => {
    const f = files([passing("TM-AAA-01"), passing("TM-AAA-02")]);
    const lines: string[] = [];
    expect(main(f.args, {}, (line) => void lines.push(line))).toBe(1);
    expect(JSON.parse(readFileSync(f.out, "utf8"))).toMatchObject({ ok: false, problems: [{ kind: "no-passing-test", claim: "TM-BBB-01" }] });
    expect(lines.some((line) => line.includes("FALLA TM-BBB-01"))).toBe(true);
    expect(lines.some((line) => line.includes("problema: TM-BBB-01 no tiene ningún test que pase"))).toBe(true);
  });

  it.each<[string, (f: ReturnType<typeof files>) => string[], RegExp]>([
    ["falta el JUnit", (f) => f.args.map((arg) => (arg === f.junit ? join(f.dir, "no-existe.xml") : arg)), /ENOENT/],
    ["el archivo de afirmaciones no es JSON", (f) => (writeFileSync(f.claims, "{"), f.args), /JSON/],
    ["una opción no existe", (f) => [...f.args, "--otra", "x"], /Opción desconocida: --otra/],
    ["a una opción le falta el valor", (f) => [...f.args.slice(0, 6), "--summary"], /A --summary le falta su valor/],
  ])("si %s, sale con 2 y no escribe ningún informe", (_what, change, message) => {
    const f = files([passing("TM-AAA-01"), passing("TM-AAA-02"), passing("TM-BBB-01")]);
    const lines: string[] = [];
    expect(main(change(f), {}, (line) => void lines.push(line))).toBe(2);
    expect(lines.join("\n")).toMatch(message);
    expect(readdirSync(f.dir)).not.toContain("salida");
  });
});
