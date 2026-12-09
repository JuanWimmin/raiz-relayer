import { describe, expect, it } from "vitest";
import { loadConfig, redactConfig } from "../../src/config.js";
import { testEnv } from "../helpers/app.js";

const eventIndex = (extra: Record<string, string> = {}) => loadConfig(testEnv(extra)).config.eventIndex;

describe("configuración del índice de eventos", () => {
  it("por defecto: encendido, una pasada cada 10 s y sin punto de partida fijo", () => {
    expect(eventIndex()).toEqual({ enabled: true, pollMs: 10_000, startLedger: undefined });
  });

  it("EVENT_INDEX_ENABLED, EVENT_INDEX_POLL_MS y EVENT_INDEX_START_LEDGER se leen del entorno y salen en la configuración que se loguea", () => {
    const { config } = loadConfig(testEnv({ EVENT_INDEX_ENABLED: "false", EVENT_INDEX_POLL_MS: "2500", EVENT_INDEX_START_LEDGER: "5393540" }));
    expect(config.eventIndex).toEqual({ enabled: false, pollMs: 2_500, startLedger: 5_393_540 });
    expect(redactConfig(config)["eventIndex"]).toEqual({ enabled: false, pollMs: 2_500, startLedger: 5_393_540 });
  });

  it.each([
    ["true", true],
    ["1", true],
    ["on", true],
    ["TRUE", true],
    ["false", false],
    ["0", false],
    ["no", false],
    ["off", false],
  ])("EVENT_INDEX_ENABLED=%s", (value, enabled) => {
    expect(eventIndex({ EVENT_INDEX_ENABLED: value }).enabled).toBe(enabled);
  });

  it("vacías, las tres variables son lo mismo que no ponerlas; el índice no se apaga por una línea sin valor", () => {
    expect(eventIndex({ EVENT_INDEX_ENABLED: "", EVENT_INDEX_START_LEDGER: "" })).toEqual({ enabled: true, pollMs: 10_000, startLedger: undefined });
  });

  it("el punto de partida admite cualquier ledger que quepa en un cursor", () => {
    expect(eventIndex({ EVENT_INDEX_START_LEDGER: "1" }).startLedger).toBe(1);
    expect(eventIndex({ EVENT_INDEX_START_LEDGER: "2147483647" }).startLedger).toBe(2_147_483_647);
  });

  it.each(["0", "-5", "1.5", "abc", " ", "2147483648", "99999999999", "1e3", "0x10", "+7", "007", "5393540 "])(
    "rechaza el punto de partida %j: tiene que ser un número de ledger escrito con dígitos",
    (value) => {
      expect(() => eventIndex({ EVENT_INDEX_START_LEDGER: value })).toThrow(/EVENT_INDEX_START_LEDGER debe ser un número de ledger/);
    },
  );

  it.each(["999", "0", "-1", "1.5", "abc"])("rechaza un intervalo de %j ms: el mínimo es un segundo", (value) => {
    expect(() => eventIndex({ EVENT_INDEX_POLL_MS: value })).toThrow(/EVENT_INDEX_POLL_MS/);
  });
});
