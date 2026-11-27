import { dateToYmd } from "./availability";

/** Suma días en calendario local, sin corrimiento por zona horaria. */
export function shiftLocalDate(date: Date, days: number): Date {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  next.setDate(next.getDate() + days);
  return next;
}

export function addDaysYmd(ymd: string, days: number): string {
  const [year, month, day] = ymd.split("-").map(Number);
  return dateToYmd(shiftLocalDate(new Date(year, month - 1, day), days));
}

/**
 * Día anterior a una salida oficial.
 * Si ese día ya es salida oficial, se elige como salida normal y no como vuelo.
 * Un día pasado no se habilita.
 */
export function isTransatlanticEveDate(
  date: Date,
  isOfficialDeparture: (date: Date) => boolean,
  today: Date = new Date(),
): boolean {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (start < startOfToday) return false;
  if (isOfficialDeparture(start)) return false;
  return isOfficialDeparture(shiftLocalDate(start, 1));
}

/**
 * null = cotización guardada antes de este flag: se respeta la marca vieja del plan.
 * true/false es la decisión tomada en el calendario.
 */
export function resolveTransatlanticExtraDay(
  quoteFlag: boolean | null | undefined,
  legacyPlanRequiresExtraDay: boolean,
): boolean {
  if (quoteFlag === true) return true;
  if (quoteFlag === false) return false;
  return legacyPlanRequiresExtraDay;
}
