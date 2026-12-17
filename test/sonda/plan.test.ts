/**
 * La sonda vigila dos despliegues mientras conviven (D-39): el de v1, del que
 * depende la demo pública hasta el 22-ene-2027, y el de v2. Aquí, lo que la
 * sonda decide sin tocar la red: qué despliegues mira y cuál se salta, qué
 * espera de cada esquema, cuándo salta la alarma de TTL y cómo dice qué
 * esquema avisó. Lo que hace contra la red lo prueba test/sonda/canje.test.ts
 * con la red de mentira, y `npm run sonda` contra testnet.
 */
import { describe, expect, it } from "vitest";
import { type Check, V1_DEPLOYMENTS_FILE, V2_DEPLOYMENTS_FILE, annotationLine, controlSource, exitCodeOf, expectationsFor, planTargets, skipAnnotation, summaryMarkdown, summaryText, ttlStatus } from "../../scripts/sonda/plan.js";
import { DEFAULT_DEPLOYMENTS_FILE } from "../../src/config.js";
import { mapContractError } from "../../src/errors.js";

const exists =
  (...files: string[]) =>
  (path: string): boolean =>
    files.includes(path);
const ok = (id: string): Check => ({ id, title: `título de ${id}`, status: "ok", detail: "bien" });
const warn = (id: string): Check => ({ id, title: `título de ${id}`, status: "aviso", detail: "quedan 10 días" });
const fail = (id: string): Check => ({ id, title: `título de ${id}`, status: "fallo", detail: "responde otra cosa" });

describe("qué despliegues mira la sonda", () => {
  it("por defecto, los dos: v1 con el archivo de la imagen y v2 con config/deployments.v2.testnet.json", () => {
    expect(V1_DEPLOYMENTS_FILE).toBe(DEFAULT_DEPLOYMENTS_FILE);
    expect(V2_DEPLOYMENTS_FILE).toBe("config/deployments.v2.testnet.json");
    const plan = planTargets({}, exists(V1_DEPLOYMENTS_FILE, V2_DEPLOYMENTS_FILE));
    expect(plan.run).toEqual([
      { label: "v1", schema: 1, file: V1_DEPLOYMENTS_FILE },
      { label: "v2", schema: 2, file: V2_DEPLOYMENTS_FILE },
    ]);
    expect(plan.skipped).toEqual([]);
  });

  it("sin despliegue de v2 en el repo, la parte de v2 se salta y dice por qué y de dónde llegará; no es un fallo", () => {
    const plan = planTargets({}, exists(V1_DEPLOYMENTS_FILE));
    expect(plan.run).toEqual([{ label: "v1", schema: 1, file: V1_DEPLOYMENTS_FILE }]);
    expect(plan.skipped).toHaveLength(1);
    const [skipped] = plan.skipped;
    expect(skipped).toMatchObject({ label: "v2", schema: 2, file: V2_DEPLOYMENTS_FILE });
    expect(skipped?.reason).toContain(V2_DEPLOYMENTS_FILE);
    expect(skipped?.reason).toContain("deploy-testnet");
    expect(exitCodeOf([{ label: "v1", schema: 1, file: V1_DEPLOYMENTS_FILE, outcome: "ran", checks: [ok("rpc.getHealth")] }, { ...skipped!, outcome: "skipped", checks: [] }])).toBe(0);
  });

  it("v1 no se salta nunca: si su archivo no está, se corre igual y falla al leerlo", () => {
    const v1 = { label: "v1", schema: 1, file: V1_DEPLOYMENTS_FILE };
    for (const env of [{}, { SONDA_ESQUEMA: "1" }]) {
      const plan = planTargets(env, exists());
      expect(plan.run).toEqual([v1]);
      expect(plan.skipped.map((s) => s.label)).not.toContain("v1");
    }
  });

  it("con SONDA_V1_DEPLOYMENTS_FILE o SONDA_V2_DEPLOYMENTS_FILE la ruta es esa, y si no existe no se salta: se corre y falla al leerla", () => {
    const plan = planTargets({ SONDA_V1_DEPLOYMENTS_FILE: "/tmp/v1.json", SONDA_V2_DEPLOYMENTS_FILE: "/tmp/no-esta.json" }, exists("/tmp/v1.json"));
    expect(plan.run).toEqual([
      { label: "v1", schema: 1, file: "/tmp/v1.json" },
      { label: "v2", schema: 2, file: "/tmp/no-esta.json" },
    ]);
    expect(plan.skipped).toEqual([]);
  });

  it("SONDA_ESQUEMA=1 o 2 mira solo ese; vacío, los dos; cualquier otro valor no se acepta", () => {
    const both = exists(V1_DEPLOYMENTS_FILE, V2_DEPLOYMENTS_FILE);
    expect(planTargets({ SONDA_ESQUEMA: "1" }, both).run.map((t) => t.label)).toEqual(["v1"]);
    expect(planTargets({ SONDA_ESQUEMA: "2" }, both).run.map((t) => t.label)).toEqual(["v2"]);
    expect(planTargets({ SONDA_ESQUEMA: "" }, both).run.map((t) => t.label)).toEqual(["v1", "v2"]);
    // Solo v2, y sin su archivo: se salta igual, sin fallar.
    expect(planTargets({ SONDA_ESQUEMA: "2" }, exists(V1_DEPLOYMENTS_FILE))).toMatchObject({ run: [], skipped: [{ label: "v2" }] });
    expect(() => planTargets({ SONDA_ESQUEMA: "3" }, both)).toThrow(/SONDA_ESQUEMA/);
    expect(() => planTargets({ SONDA_ESQUEMA: "v2" }, both)).toThrow(/SONDA_ESQUEMA/);
  });
});

describe("la alarma de TTL: la misma regla para v1 y para v2", () => {
  it("sin umbral (SONDA_TTL_MIN_DIAS=0) nunca falla: aviso por debajo de 14 días, ok desde 14", () => {
    expect(ttlStatus(42.8, 0)).toBe("ok");
    expect(ttlStatus(14, 0)).toBe("ok");
    expect(ttlStatus(13.9, 0)).toBe("aviso");
    expect(ttlStatus(0, 0)).toBe("aviso");
  });

  it("con umbral, falla por debajo de él: así el job programado (7 días) avisa antes de que el estado se archive", () => {
    expect(ttlStatus(6.9, 7)).toBe("fallo");
    expect(ttlStatus(0, 7)).toBe("fallo");
    expect(ttlStatus(7, 7)).toBe("aviso");
    expect(ttlStatus(30, 7)).toBe("ok");
    expect(ttlStatus(29, 30)).toBe("fallo");
  });
});

describe("lo que espera de cada esquema, con los números de las tablas de errores", () => {
  it("v1: canje con Governance.mint_resident sobre Pool.list_barrios; los códigos son los de la 0.4.0", () => {
    const v1 = expectationsFor(1);
    expect(v1).toMatchObject({ canjeCall: "Governance.mint_resident", listMethod: "list_barrios", residentEnv: "SONDA_RESIDENTE" });
    const ctx = { schema: 1, assetCode: "USDC" } as const;
    expect(mapContractError("governance", v1.missingTerritory.contractCode, undefined, ctx).code).toBe(v1.missingTerritory.code);
    expect(v1.missingTerritory).toMatchObject({ code: "BARRIO_ADMIN_NOT_SET", contract: "governance" });
    expect(mapContractError("governance", v1.alreadyResident.contractCode, undefined, ctx).code).toBe("ALREADY_RESIDENT");
    expect(mapContractError("pool", v1.merchantNotFound, undefined, ctx).details?.["name"]).toBe("MerchantNotFound");
  });

  it("v2: canje con Governance.issue_credential sobre Pool.list_territories; el territorio que no existe lo dice el Pool", () => {
    const v2 = expectationsFor(2);
    expect(v2).toMatchObject({ canjeCall: "Governance.issue_credential", listMethod: "list_territories", residentEnv: "SONDA_RESIDENTE_V2" });
    const ctx = { schema: 2, assetCode: "USDC" } as const;
    expect(v2.missingTerritory).toMatchObject({ code: "TERRITORY_NOT_FOUND", contract: "pool" });
    expect(mapContractError("pool", v2.missingTerritory.contractCode, undefined, ctx).details?.["name"]).toBe("TerritoryNotFound");
    expect(mapContractError("governance", v2.alreadyResident.contractCode, undefined, ctx).code).toBe("ALREADY_RESIDENT");
    expect(mapContractError("pool", v2.merchantNotFound, undefined, ctx).details?.["name"]).toBe("MerchantNotFound");
  });

  it("el remedio del TTL de cada esquema: ttl-demo es de v1; para v2 lo dice sin mandar a ttl-demo", () => {
    expect(expectationsFor(1).ttlRemedy).toContain("ttl-demo");
    expect(expectationsFor(2).ttlRemedy).not.toMatch(/corre .*ttl-demo/);
    expect(expectationsFor(2).ttlRemedy).toContain("ExtendFootprintTTL");
  });

  it("los eventos de control (transfer del contrato del activo) se leen con el decodificador de pagos del esquema", () => {
    const asset = { contract: "CASSET", code: "USDC", issuer: "GISSUER" };
    expect(controlSource({ deploymentsSchema: 1, asset })).toEqual({ contractId: "CASSET", kind: "payment", schemaVersion: 1, topic: "transfer" });
    expect(controlSource({ deploymentsSchema: 2, asset })).toEqual({ contractId: "CASSET", kind: "payment", schemaVersion: 2, topic: "transfer" });
  });
});

describe("el resumen dice qué esquema avisó", () => {
  it("cada anotación de Actions lleva el esquema en el título; lo que está bien no se anota", () => {
    expect(annotationLine("v2", warn("ttl.contratos"))).toBe("::warning title=sonda v2 ttl.contratos::título de ttl.contratos — quedan 10 días");
    expect(annotationLine("v1", fail("canje.lecturaPrevia"))).toBe("::error title=sonda v1 canje.lecturaPrevia::título de canje.lecturaPrevia — responde otra cosa");
    expect(annotationLine("v1", ok("rpc.getHealth"))).toBeUndefined();
    const multiline = { ...warn("ttl.contratos"), detail: "primera\nsegunda" };
    expect(annotationLine("v1", multiline)).toBe("::warning title=sonda v1 ttl.contratos::título de ttl.contratos — primera · segunda");
  });

  it("saltarse v2 se anota como aviso informativo (notice), con el motivo", () => {
    const [skipped] = planTargets({}, exists(V1_DEPLOYMENTS_FILE)).skipped;
    expect(skipAnnotation(skipped!)).toMatch(/^::notice title=sonda v2::/);
    expect(skipAnnotation(skipped!)).toContain("deploy-testnet");
  });

  it("el resumen separa los esquemas, cuenta cada uno y nombra lo que avisó o falló", () => {
    const results = [
      { label: "v1", schema: 1, file: V1_DEPLOYMENTS_FILE, outcome: "ran", checks: [ok("rpc.getHealth"), warn("ttl.contratos")] },
      { label: "v2", schema: 2, file: "/tmp/ensayo.json", outcome: "ran", checks: [ok("rpc.getHealth"), fail("canje.lecturaPrevia")] },
    ] as const;
    const text = summaryText([...results], 30);
    expect(text).toContain(`v1 (esquema 1, ${V1_DEPLOYMENTS_FILE}): 1 ok · 1 aviso · 0 fallos — aviso: ttl.contratos`);
    expect(text).toContain("v2 (esquema 2, /tmp/ensayo.json): 1 ok · 0 avisos · 1 fallo — fallo: canje.lecturaPrevia");
    expect(text).toContain("red en protocolo 30");
    const markdown = summaryMarkdown([...results]);
    expect(markdown).toContain("| v1 (esquema 1) | `config/deployments.testnet.json` | 1 ok · 1 aviso · 0 fallos | aviso: `ttl.contratos` |");
    expect(markdown).toContain("| v2 (esquema 2) | `/tmp/ensayo.json` | 1 ok · 0 avisos · 1 fallo | fallo: `canje.lecturaPrevia` |");
    expect(exitCodeOf([...results])).toBe(1);
  });

  it("un esquema saltado sale en el resumen con su motivo; solo avisos no cambian el código de salida", () => {
    const [skipped] = planTargets({}, exists(V1_DEPLOYMENTS_FILE)).skipped;
    const results = [
      { label: "v1", schema: 1, file: V1_DEPLOYMENTS_FILE, outcome: "ran", checks: [warn("ttl.contratos")] },
      { ...skipped!, outcome: "skipped", checks: [] },
    ] as const;
    expect(summaryText([...results])).toContain(`v2 (esquema 2, ${V2_DEPLOYMENTS_FILE}): saltada — ${skipped?.reason}`);
    expect(summaryMarkdown([...results])).toContain(`| v2 (esquema 2) | \`${V2_DEPLOYMENTS_FILE}\` | saltada | ${skipped?.reason} |`);
    expect(exitCodeOf([...results])).toBe(0);
  });
});
