import { DateTime } from "luxon";

export type ShiftType = "morning" | "midday" | "evening";
export type DayType = "weekday" | "weekend";

/** Local wall-clock hours for each shift. */
export const SHIFT_HOURS: Record<ShiftType, { start: number; end: number }> = {
  morning: { start: 6, end: 14 },
  midday: { start: 10, end: 18 },
  evening: { start: 14, end: 22 },
};

/** Parse a local business date ("YYYY-MM-DD") in the business zone. */
export function localDate(isoDate: string, zone: string): DateTime {
  const dt = DateTime.fromISO(isoDate, { zone });
  if (!dt.isValid) throw new Error(`invalid date: ${isoDate}`);
  return dt.startOf("day");
}

/**
 * UTC instants for a shift on a local date. Built from wall-clock time in
 * the business zone, so DST is handled by Luxon, never by hand.
 */
export function shiftInstants(isoDate: string, type: ShiftType, zone: string) {
  const day = localDate(isoDate, zone);
  const { start, end } = SHIFT_HOURS[type];
  const startsAt = DateTime.fromObject(
    { year: day.year, month: day.month, day: day.day, hour: start },
    { zone },
  );
  const endsAt = DateTime.fromObject(
    { year: day.year, month: day.month, day: day.day, hour: end },
    { zone },
  );
  return { startsAt: startsAt.toUTC().toJSDate(), endsAt: endsAt.toUTC().toJSDate() };
}

export function dayTypeOf(isoDate: string, zone: string): DayType {
  return localDate(isoDate, zone).weekday >= 6 ? "weekend" : "weekday";
}

/** Monday (local) of the week containing `at`, as "YYYY-MM-DD". */
export function weekStartOf(at: Date | DateTime, zone: string): string {
  const dt = at instanceof Date ? DateTime.fromJSDate(at, { zone }) : at.setZone(zone);
  return dt.startOf("week").toISODate()!; // Luxon weeks start on Monday
}

/** The 7 local dates of the week starting on Monday `weekStart`. */
export function weekDates(weekStart: string, zone: string): string[] {
  const monday = localDate(weekStart, zone);
  if (monday.weekday !== 1) throw new Error(`${weekStart} is not a Monday`);
  return Array.from({ length: 7 }, (_, i) => monday.plus({ days: i }).toISODate()!);
}
