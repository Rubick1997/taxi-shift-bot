import { DateTime } from "luxon";
import type { Driver } from "../db/schema.js";
import type { ShiftRow, WeekState } from "../domain/schedule.js";
import { SHIFT_HOURS, type ShiftType } from "../domain/time.js";

export const PRIVATE_BOT =
  "🔒 This is a private bot for our drivers.\n\nIf you drive for us, ask the owner for your personal link.";

export function shortDate(d: Date, zone: string): string {
  return DateTime.fromJSDate(d, { zone }).toFormat("ccc, LLL d");
}

export function driverStatus(d: Driver, zone: string, now = new Date()): string {
  if (d.tgUserId) return d.blockedAt ? "⛔ blocked the bot" : "✅ connected";
  if (d.inviteCode && d.inviteExpiresAt && d.inviteExpiresAt > now) {
    return `⏳ hasn't tapped their link yet (works until ${shortDate(d.inviteExpiresAt, zone)})`;
  }
  return "⌛ link expired, send a new one";
}

export function driverLine(d: Driver, i: number, zone: string): string {
  const rota = d.rotationPosition === null ? " · no rotation line" : "";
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
    lines.push(`${SHIFT_EMOJI[r.shiftType]} ${r.vehicleLabel} · ${whoLabel(r, state === "published")}`);
  }
  const open = rows.filter((r) => r.status === "open").length;
  const empty = rows.filter((r) => r.driverId === null).length;
  if (open) lines.push("", `🆓 ${open} open shift(s): a driver dropped out.`);
  lines.push("", empty ? `⚠️ ${empty} of ${rows.length} shifts have no driver.` : `All ${rows.length} shifts have a driver.`);
  return lines.join("\n");
}

/** "Peter ✅", "Peter ⏳", "🆓 OPEN" or "— empty —". */
export function whoLabel(r: ShiftRow, showPending: boolean): string {
  if (r.status === "open") return "🆓 OPEN, needs a driver";
  if (!r.driverName) return "— empty —";
  if (r.confirmedAt) return `${r.driverName} ✅`;
  return showPending ? `${r.driverName} ⏳` : r.driverName;
}

/** /who: today and tomorrow for the owner. */
export function whoText(days: { label: string; date: string; rows: ShiftRow[] }[]): string {
  const out: string[] = [];
  for (const d of days) {
    out.push(`${d.label} · ${dayLabel(d.date)}`);
    if (!d.rows.length) out.push("No schedule yet.");
    else if (d.rows.some((r) => r.status === "draft")) out.push("📝 Draft, not published yet.");
    else for (const r of d.rows) out.push(`${SHIFT_EMOJI[r.shiftType]} ${r.vehicleLabel} · ${whoLabel(r, true)}`);
    out.push("");
  }
  if (days.every((d) => !d.rows.length)) out.push("Nothing scheduled these two days. See 📅 Schedule for next week.", "");
  out.push("✅ confirmed · ⏳ not confirmed yet");
  return out.join("\n");
}

/** One driver's week, e.g. "Mon Jan 11 · Morning 6a–2p · Car 1". */
export function driverWeek(rows: ShiftRow[], weekStart: string): string {
  if (!rows.length) return `📅 You have no shifts in the week of ${dayLabel(weekStart)}.`;
  const lines = rows.map((r) => `${dayLabel(r.date)} · ${SHIFT_NAME[r.shiftType]} ${shiftHours(r.shiftType)} · ${r.vehicleLabel}`);
  return [`📅 Your shifts, week of ${dayLabel(weekStart)}:`, "", ...lines].join("\n");
}

// ---------------------------------------------------------------- reminders

/** "Today" / "Tomorrow" / "Tue Dec 8" for a shift date, as seen at `now`. */
export function relDay(isoDate: string, now: Date, zone: string): string {
  const today = DateTime.fromJSDate(now, { zone }).toISODate();
  const tomorrow = DateTime.fromJSDate(now, { zone }).plus({ days: 1 }).toISODate();
  if (isoDate === today) return "Today";
  if (isoDate === tomorrow) return "Tomorrow";
  return dayLabel(isoDate);
}

type ShiftLike = { date: string; shiftType: ShiftType; vehicleLabel: string };

/** "Morning 6a–2p, Car 1" */
export function shiftWhat(s: ShiftLike): string {
  return `${SHIFT_NAME[s.shiftType]} ${shiftHours(s.shiftType)}, ${s.vehicleLabel}`;
}

/** "Tue Dec 8 Morning (Car 1)" for owner alerts. */
export function shiftShort(s: ShiftLike): string {
  return `${dayLabel(s.date)} ${SHIFT_NAME[s.shiftType]} (${s.vehicleLabel})`;
}

export function reminderText(s: ShiftLike, now: Date, zone: string): string {
  return `🔔 ${relDay(s.date, now, zone)}: ${shiftWhat(s)}\n${dayLabel(s.date)}\n\nPlease confirm you'll be there.`;
}

export function repingText(s: ShiftLike, now: Date, zone: string): string {
  return `🔔 Still need your answer for ${relDay(s.date, now, zone).toLowerCase()}: ${shiftWhat(s)}\n${dayLabel(s.date)}`;
}

// ---------------------------------------------------------------- open shifts

/** "Tue Dec 8 · Morning 6a–2p · Car 1" */
export function shiftFull(s: ShiftLike): string {
  return `${dayLabel(s.date)} · ${SHIFT_NAME[s.shiftType]} ${shiftHours(s.shiftType)} · ${s.vehicleLabel}`;
}

export function offerText(s: ShiftLike): string {
  return `🆓 Open shift: ${shiftFull(s)}\n\nWant it? The first driver to tap gets it.`;
}
