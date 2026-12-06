import type { Driver } from "../../db/schema.js";
import { PAYOUT_DOLLARS, POINTS_PER_PAYOUT } from "../../domain/points.js";
import { SHIFT_TYPES, describeDays, type PatternEntry } from "../../domain/regular.js";
import { SHIFT_EMOJI, shortDate } from "./shift.js";

export function driverStatus(d: Driver, zone: string, now = new Date()): string {
  if (d.tgUserId) return d.blockedAt ? "⛔ blocked the bot" : "✅ connected";
  if (d.inviteCode && d.inviteExpiresAt && d.inviteExpiresAt > now) {
    return `⏳ hasn't tapped their link yet (works until ${shortDate(d.inviteExpiresAt, zone)})`;
  }
  return "⌛ link expired, send a new one";
}

export const pointsWord = (n: number) => `${n} point${n === 1 ? "" : "s"}`;
export const PAYOUT_RULE = `${POINTS_PER_PAYOUT} points = $${PAYOUT_DOLLARS}`;

/** "🌅 Mon–Fri · 🌙 Sat, Sun", or "" if none. */
export function patternSummary(pattern: PatternEntry[]): string {
  return SHIFT_TYPES.map((t) => {
    const days = pattern.filter((p) => p.shiftType === t).map((p) => p.weekday);
    return days.length ? `${SHIFT_EMOJI[t]} ${describeDays(days)}` : null;
  })
    .filter(Boolean)
    .join(" · ");
}

/** Driver page line: "📌 Regular: 🌅 Mon–Fri" or "📌 No regular shifts". */
export const regularLine = (pattern: PatternEntry[]) =>
  pattern.length ? `📌 Regular: ${patternSummary(pattern)}` : "📌 No regular shifts";
