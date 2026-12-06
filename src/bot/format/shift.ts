import { DateTime } from "luxon";
import type { ShiftRow } from "../../domain/schedule.js";
import { SHIFT_HOURS, type ShiftType } from "../../domain/time.js";

export function shortDate(d: Date, zone: string): string {
  return DateTime.fromJSDate(d, { zone }).toFormat("ccc, LLL d");
}

export const SHIFT_EMOJI: Record<ShiftType, string> = { morning: "🌅", midday: "☀️", evening: "🌙" };
export const SHIFT_NAME: Record<ShiftType, string> = { morning: "Morning", midday: "Mid-day", evening: "Evening" };

export function fmtHour(h: number): string {
  if (h === 0 || h === 24) return "12am";
  if (h === 12) return "12pm";
  return h < 12 ? `${h}am` : `${h - 12}pm`;
}

export function shiftHours(t: ShiftType): string {
  return `${fmtHour(SHIFT_HOURS[t].start)}–${fmtHour(SHIFT_HOURS[t].end)}`;
}

/** "Mon, Jan 11" for a local ISO date. */
export function dayLabel(isoDate: string): string {
  return DateTime.fromISO(isoDate).toFormat("ccc, LLL d");
}

/** "Peter ✅", "Peter ⏳", "🆓 OPEN" or "— empty —". */
export function whoLabel(r: ShiftRow, showPending: boolean): string {
  if (r.status === "open") return "🆓 OPEN, needs a driver";
  if (!r.driverName) return "— empty —";
  if (r.confirmedAt) return `${r.driverName} ✅`;
  return showPending ? `${r.driverName} ⏳` : r.driverName;
}

/** "Today" / "Tomorrow" / "Tue Dec 8" for a shift date, as seen at `now`. */
export function relDay(isoDate: string, now: Date, zone: string): string {
  const today = DateTime.fromJSDate(now, { zone }).toISODate();
  const tomorrow = DateTime.fromJSDate(now, { zone }).plus({ days: 1 }).toISODate();
  if (isoDate === today) return "Today";
  if (isoDate === tomorrow) return "Tomorrow";
  return dayLabel(isoDate);
}

export type ShiftLike = { date: string; shiftType: ShiftType; vehicleLabel: string };

/** "Morning 6a–2p, Car 1" */
export function shiftWhat(s: ShiftLike): string {
  return `${SHIFT_NAME[s.shiftType]} ${shiftHours(s.shiftType)}, ${s.vehicleLabel}`;
}

/** "Tue Dec 8 Morning (Car 1)" for owner alerts. */
export function shiftShort(s: ShiftLike): string {
  return `${dayLabel(s.date)} ${SHIFT_NAME[s.shiftType]} (${s.vehicleLabel})`;
}

/** "Tue Dec 8 · Morning 6a–2p · Car 1" */
export function shiftFull(s: ShiftLike): string {
  return `${dayLabel(s.date)} · ${SHIFT_NAME[s.shiftType]} ${shiftHours(s.shiftType)} · ${s.vehicleLabel}`;
}

/** "🌅 Car 1 · Peter ✅" , one slot in a week grid. */
export function slotLine(r: ShiftRow, showPending: boolean): string {
  return `${SHIFT_EMOJI[r.shiftType]} ${r.vehicleLabel} · ${whoLabel(r, showPending)}`;
}
