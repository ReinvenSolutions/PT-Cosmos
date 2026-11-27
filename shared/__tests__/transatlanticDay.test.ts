import { describe, expect, it } from "vitest";
import { dateToYmd } from "../availability";
import { isTransatlanticEveDate, resolveTransatlanticExtraDay, shiftLocalDate } from "../transatlanticDay";

function at(ymd: string): Date {
  const [year, month, day] = ymd.split("-").map(Number);
  return new Date(year, month - 1, day);
}

describe("isTransatlanticEveDate", () => {
  const today = at("2026-12-01");
  const official = new Set(["2026-12-10", "2026-12-16"]);
  const isOfficial = (date: Date) => official.has(dateToYmd(date));

  it("abre el día anterior de una salida que no es salida ella misma", () => {
    expect(isTransatlanticEveDate(at("2026-12-09"), isOfficial, today)).toBe(true);
    expect(isTransatlanticEveDate(at("2026-12-15"), isOfficial, today)).toBe(true);
  });

  it("no marca como vuelo un día que ya es salida oficial", () => {
    expect(isTransatlanticEveDate(at("2026-12-10"), isOfficial, today)).toBe(false);
  });

  it("no abre un día suelto que no antecede a una salida", () => {
    expect(isTransatlanticEveDate(at("2026-12-12"), isOfficial, today)).toBe(false);
  });

  it("no habilita un día pasado", () => {
    expect(isTransatlanticEveDate(at("2026-11-30"), () => true, today)).toBe(false);
  });
});

describe("resolveTransatlanticExtraDay", () => {
  it("usa la decisión de la cotización cuando existe", () => {
    expect(resolveTransatlanticExtraDay(true, false)).toBe(true);
    expect(resolveTransatlanticExtraDay(false, true)).toBe(false);
  });

  it("cae en la marca del plan solo si la cotización no tiene el flag", () => {
    expect(resolveTransatlanticExtraDay(null, true)).toBe(true);
    expect(resolveTransatlanticExtraDay(undefined, false)).toBe(false);
  });
});

describe("shiftLocalDate", () => {
  it("suma un día dentro del mes local", () => {
    expect(dateToYmd(shiftLocalDate(at("2026-12-31"), 1))).toBe("2027-01-01");
  });
});
