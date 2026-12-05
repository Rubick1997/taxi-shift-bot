import { DateTime } from "luxon";
import type { Driver } from "../db/schema.js";
import type { ShiftRow, WeekState } from "../domain/schedule.js";
import { SHIFT_HOURS, type ShiftType } from "../domain/time.js";

export const PRIVATE_BOT =
  "🔒 This is a private bot for our drivers.\n\nIf you drive for us, ask the owner for your personal link.";

export function shortDate(d: Date, zone: string): string {
  return DateTime.fromJSDate(d, { zone }).toFormat("ccc LLL d");
}

export function driverStatus(d: Driver, zone: string, now = new Date()): string {
  if (d.tgUserId) return d.blockedAt ? "⛔ blocked the bot" : "✅ connected";
  if (d.inviteCode && d.inviteExpiresAt && d.inviteExpiresAt > now) {
    return `⏳ link not used yet (until ${shortDate(d.inviteExpiresAt, zone)})`;
  }
  return "⌛ link expired, use /relink";
}

export function driverLine(d: Driver, i: number, zone: string): string {
  const rota = d.rotationPosition === null ? " · not in /rotation" : "";
  return `${i + 1}. ${d.name} — ${driverStatus(d, zone)}${rota}`;
}

/**
 * A message the owner can forward to the driver as-is. Includes a manual
 * fallback, because some apps and in-app browsers won't open t.me links.
 */
export function inviteMessage(name: string, botUsername: string, code: string, link: string): string {
  const first = name.split(" ")[0];
  return (
    `Hi ${first}! Tap the button below (or this link), then press Start, to get your taxi shifts and reminders in Telegram:\n\n${link}\n\n` +
    `If it doesn't open: in Telegram, search for @${botUsername}, open it and send:\n/start ${code}`
  );
}

// ---------------------------------------------------------------- schedule

export const SHIFT_EMOJI: Record<ShiftType, string> = { morning: "🌅", midday: "☀️", evening: "🌙" };
export const SHIFT_NAME: Record<ShiftType, string> = { morning: "Morning", midday: "Mid-day", evening: "Evening" };

export function fmtHour(h: number): string {
  if (h === 0 || h === 24) return "12a";
  if (h === 12) return "12p";
  return h < 12 ? `${h}a` : `${h - 12}p`;
}

export function shiftHours(t: ShiftType): string {
  return `${fmtHour(SHIFT_HOURS[t].start)}–${fmtHour(SHIFT_HOURS[t].end)}`;
}

/** "Mon Jan 11" for a local ISO date. */
export function dayLabel(isoDate: string): string {
  return DateTime.fromISO(isoDate).toFormat("ccc LLL d");
}

const LEGEND = (["morning", "midday", "evening"] as const).map((t) => `${SHIFT_EMOJI[t]} ${shiftHours(t)}`).join("   ");

/** Full week grid for the owner. */
export function weekGrid(rows: ShiftRow[], weekStart: string, state: WeekState): string {
  const head = `📅 Week of ${dayLabel(weekStart)}`;
  if (state === "none") return `${head}\n\nNot generated yet.`;
  const status = state === "draft" ? "📝 DRAFT (drivers can't see it yet)" : "✅ Published";
  const lines = [head, status, LEGEND];
  let day = "";
  for (const r of rows) {
    if (r.date !== day) {
      day = r.date;
      lines.push("", dayLabel(r.date));
    }
    const who = r.driverName ? `${r.driverName}${r.confirmedAt ? " ✅" : ""}` : "— empty —";
    lines.push(`${SHIFT_EMOJI[r.shiftType]} ${r.vehicleLabel} · ${who}`);
  }
  const empty = rows.filter((r) => r.driverId === null).length;
  lines.push("", empty ? `⚠️ ${empty} of ${rows.length} shifts have no driver.` : `All ${rows.length} shifts have a driver.`);
  return lines.join("\n");
}

/** One driver's week, e.g. "Mon Jan 11 · Morning 6a–2p · Car 1". */
export function driverWeek(rows: ShiftRow[], weekStart: string): string {
  if (!rows.length) return `📅 You have no shifts in the week of ${dayLabel(weekStart)}.`;
  const lines = rows.map((r) => `${dayLabel(r.date)} · ${SHIFT_NAME[r.shiftType]} ${shiftHours(r.shiftType)} · ${r.vehicleLabel}`);
  return [`📅 Your shifts, week of ${dayLabel(weekStart)}:`, "", ...lines].join("\n");
}
