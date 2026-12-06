import { DateTime } from "luxon";
import { nextWeekStart } from "../domain/schedule.js";
import { weekStartOf } from "../domain/time.js";

export const isIsoDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

export const plusDays = (date: string, n: number) => DateTime.fromISO(date).plus({ days: n }).toISODate()!;
export const plusWeeks = (week: string, n: number) => DateTime.fromISO(week).plus({ weeks: n }).toISODate()!;

/** "Now" helpers for the business timezone; each call reads the current time. */
export function clock(zone: string) {
  const today = () => DateTime.now().setZone(zone).toISODate()!;
  const thisWeek = () => weekStartOf(new Date(), zone);
  const nextWeek = () => nextWeekStart(new Date(), zone);
  const lastDay = () => plusDays(nextWeek(), 6);
  return { today, thisWeek, nextWeek, lastDay };
}
