import { DateTime } from "luxon";
import type { ShiftType } from "./time.js";

/** Max shifts per driver per week (Mon–Sun). */
export const WEEKLY_CAP = 5;

export type ShiftRef = { date: string; shiftType: ShiftType };

export type Eligibility = { ok: true } | { ok: false; reasons: Reason[] };
export type Reason = "inactive" | "unlinked" | "same_day" | "evening_before" | "morning_after" | "weekly_cap";

export const REASON_TEXT: Record<Reason, string> = {
  inactive: "is removed",
  unlinked: "hasn't connected to the bot yet",
  same_day: "already works that day",
  evening_before: "works the evening before (no rest before a morning)",
  morning_after: "works the morning after (no rest after an evening)",
  weekly_cap: `already has ${WEEKLY_CAP} shifts that week`,
};

/** The same reasons, addressed to the driver ("you …"). */
export const REASON_TEXT_YOU: Record<Reason, string> = {
  inactive: "are removed",
  unlinked: "aren't connected",
  same_day: "already work that day",
  evening_before: "work the evening before",
  morning_after: "work the morning after",
  weekly_cap: `already have ${WEEKLY_CAP} shifts that week`,
};

const addDays = (isoDate: string, n: number) => DateTime.fromISO(isoDate, { zone: "utc" }).plus({ days: n }).toISODate()!;
const mondayOf = (isoDate: string) => DateTime.fromISO(isoDate, { zone: "utc" }).startOf("week").toISODate()!;

/**
 * The single eligibility rule, used by every assignment path (generator,
 * offers, owner overrides). Pure: the caller passes the driver's other
 * shifts (at least the same week plus the day before and after).
 */
export function canWork(
  driver: { active: boolean; tgUserId: number | null },
  target: ShiftRef,
  others: ShiftRef[],
): Eligibility {
  const reasons: Reason[] = [];
  if (!driver.active) reasons.push("inactive");
  if (driver.tgUserId === null) reasons.push("unlinked");

  const prevDay = addDays(target.date, -1);
  const nextDay = addDays(target.date, 1);
  if (others.some((s) => s.date === target.date)) reasons.push("same_day");
  if (target.shiftType === "morning" && others.some((s) => s.date === prevDay && s.shiftType === "evening")) {
    reasons.push("evening_before");
  }
  if (target.shiftType === "evening" && others.some((s) => s.date === nextDay && s.shiftType === "morning")) {
    reasons.push("morning_after");
  }
  const week = mondayOf(target.date);
  if (others.filter((s) => mondayOf(s.date) === week).length >= WEEKLY_CAP) reasons.push("weekly_cap");

  return reasons.length ? { ok: false, reasons } : { ok: true };
}
