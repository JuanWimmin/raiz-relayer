import { describe, expect, it } from "vitest";
import { eventIndexOf, isEventId, parseCursor, scannedThrough } from "../../src/events/cursor.js";
import { endOfLedger, eventId } from "../helpers/events.js";

describe("el cursor de getEvents", () => {
  it("un cursor medido contra testnet: el final del ledger 6154599, que ya está leído entero", () => {
    // Lo devolvió el RPC 30.0.1 de testnet el 2026-12-09 para una página que no se llenó.
    const position = parseCursor("0026433805719961599-4294967295");
    expect(position).toEqual({ ledger: 6_154_599, endOfLedger: true });
    expect(scannedThrough(position!)).toBe(6_154_599);
  });

  it("el id de un evento apunta a su ledger, y ese ledger puede tener más: lo leído entero es hasta el anterior", () => {
    const id = eventId(5_393_540, 12, 3);
    const position = parseCursor(id);
    expect(position).toEqual({ ledger: 5_393_540, endOfLedger: false });
    expect(scannedThrough(position!)).toBe(5_393_539);
    expect(eventIndexOf(id)).toBe(3);
    expect(isEventId(id)).toBe(true);
  });

  it("solo es final de ledger con todos los bits bajos a uno Y la última posición", () => {
    expect(parseCursor(endOfLedger(1_000))).toEqual({ ledger: 1_000, endOfLedger: true });
    const [packed] = endOfLedger(1_000).split("-") as [string];
    // Mismos bits bajos, otra posición: es un evento cualquiera de ese ledger.
    expect(parseCursor(`${packed}-0000000000`)).toEqual({ ledger: 1_000, endOfLedger: false });
    // La última posición, pero no al final del ledger.
    expect(parseCursor(`${eventId(1_000).split("-")[0]}-4294967295`)).toEqual({ ledger: 1_000, endOfLedger: false });
  });

  it("los ids ordenan como texto igual que en la cadena: por ledger, transacción y posición", () => {
    const ids = [eventId(1_001, 0, 0), eventId(1_000, 2, 1), eventId(1_000, 2, 0), endOfLedger(1_000), eventId(1_000, 1, 5), eventId(999, 9, 9)];
    expect([...ids].sort()).toEqual([
      eventId(999, 9, 9),
      eventId(1_000, 1, 5),
      eventId(1_000, 2, 0),
      eventId(1_000, 2, 1),
      endOfLedger(1_000),
      eventId(1_001, 0, 0),
    ]);
  });

  it.each([
    ["vacío", ""],
    ["sin guion", "00264338057199615994294967295"],
    ["18 dígitos", "002643380571996159-4294967295"],
    ["20 dígitos", "00026433805719961599-4294967295"],
    ["9 dígitos de posición", "0026433805719961599-429496729"],
    ["con espacios", " 0026433805719961599-4294967295"],
    ["con un salto de línea al final", "0026433805719961599-4294967295\n"],
    ["con letras", "00264338057199615ab-4294967295"],
    ["negativo", "-026433805719961599-4294967295"],
    ["ledger cero", "0000000000000000001-0000000000"],
    ["otro formato", "ledger:6154599"],
  ])("lo que no tiene la forma esperada no se interpreta: %s", (_name, cursor) => {
    expect(parseCursor(cursor)).toBeUndefined();
    expect(isEventId(cursor)).toBe(false);
  });
});
