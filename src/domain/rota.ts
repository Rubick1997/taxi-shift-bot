import { DateTime } from "luxon";
import type { DayType, ShiftType } from "./time.js";
import { canWork, type ShiftRef } from "./eligibility.js";

export const LINES = 9;

/**
 * The 9-line rotation template (CLAUDE.md §5). TEMPLATE[line][day] is a slot
 * code, Mon..Sun, or null for a day off. Line indexes are 0-based here and
 * shown as L1..L9 to people.
 */
export const TEMPLATE: readonly (readonly (string | null)[])[] = [
  ["M1", "M1", "M1", "M1", null, null, null], // L1
  [null, null, "M2", "M2", "M1", "M", null], // L2
  ["M2", "M2", null, null, null, null, "D"], // L3
  ["E1", "E1", "E1", "E1", null, null, null], // L4
  ["E2", "E2", null, null, "E1", "E", null], // L5
  [null, null, "E2", "E2", "E2", null, null], // L6
  [null, null, "D", null, "M2", null, "M"], // L7
  ["D", null, null, null, "D", null, "E"], // L8
  [null, "D", null, "D", null, "D", null], // L9
];

/** Slot codes per day type, in display order, with their shift type. */
export const SLOTS_BY_DAY: Record<DayType, { code: string; shiftType: ShiftType }[]> = {
  weekday: [
    { code: "M1", shiftType: "morning" },
    { code: "M2", shiftType: "morning" },
    { code: "D", shiftType: "midday" },
    { code: "E1", shiftType: "evening" },
    { code: "E2", shiftType: "evening" },
  ],
  weekend: [
    { code: "M", shiftType: "morning" },
    { code: "D", shiftType: "midday" },
    { code: "E", shiftType: "evening" },
  ],
};

export function shiftTypeOf(code: string, dayType: DayType): ShiftType {
  const slot = SLOTS_BY_DAY[dayType].find((s) => s.code === code);
  if (!slot) throw new Error(`unknown slot ${code} on ${dayType}`);
  return slot.shiftType;
}

const mod = (n: number, m: number) => ((n % m) + m) % m;

/** Whole weeks from the anchor Monday to `weekStart` (may be negative). */
export function weekIndex(weekStart: string, anchorWeek: string): number {
  const a = DateTime.fromISO(anchorWeek, { zone: "utc" });
  const w = DateTime.fromISO(weekStart, { zone: "utc" });
  return Math.round(w.diff(a, "weeks").weeks);
}

/** The 0-based line a rotation position works in week `w`. */
export function lineFor(position: number, w: number): number {
  return mod(position + w, LINES);
}

/** Inverse of lineFor: which position works `line` in week `w`. */
export function positionFor(line: number, w: number): number {
  return mod(line - w, LINES);
}

export type RotaDriver = { id: number; active: boolean; tgUserId: number | null; rotationPosition: number | null };
export type PlannedShift = { date: string; code: string; dayType: DayType; shiftType: ShiftType; driverId: number | null };

/**
 * Pure plan for one week. Every slot of every day appears once; drivers
 * come from the template and must pass canWork, otherwise the slot stays
 * empty (driverId null) for the owner to fill.
 *
 * @param dates   the 7 local dates, Mon..Sun
 * @param before  shifts drivers already have around this week (e.g. last
 *                Sunday), so the Sunday→Monday rest rule holds
 */
export function planWeek(
  dates: string[],
  w: number,
  drivers: RotaDriver[],
  before: (ShiftRef & { driverId: number })[] = [],
): PlannedShift[] {
  const byLine = new Map<number, RotaDriver>();
  for (const d of drivers) {
    if (d.rotationPosition !== null) byLine.set(lineFor(d.rotationPosition, w), d);
  }
  const taken = new Map<number, ShiftRef[]>();
  for (const s of before) taken.set(s.driverId, [...(taken.get(s.driverId) ?? []), s]);

  const plan: PlannedShift[] = [];
  dates.forEach((date, day) => {
    const dayType: DayType = day >= 5 ? "weekend" : "weekday";
    for (const slot of SLOTS_BY_DAY[dayType]) {
      const line = TEMPLATE.findIndex((row) => row[day] === slot.code);
      const driver = line >= 0 ? byLine.get(line) : undefined;
      let driverId: number | null = null;
      if (driver) {
        const mine = taken.get(driver.id) ?? [];
        const target = { date, shiftType: slot.shiftType };
        if (canWork(driver, target, mine).ok) {
          driverId = driver.id;
          taken.set(driver.id, [...mine, target]);
        }
      }
      plan.push({ date, code: slot.code, dayType, shiftType: slot.shiftType, driverId });
    }
  });
  return plan;
}

const DAY_ABBR = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const EMOJI: Record<ShiftType, string> = { morning: "🌅", midday: "☀️", evening: "🌙" };

/** e.g. "Mo🌅 Tu🌅 We🌅 Th🌅" for L1. */
export function describeLine(line: number): string {
  return TEMPLATE[line]!
    .map((code, day) => {
      if (!code) return null;
      const type = shiftTypeOf(code, day >= 5 ? "weekend" : "weekday");
      return `${DAY_ABBR[day]}${EMOJI[type]}`;
    })
    .filter(Boolean)
    .join(" ");
}
