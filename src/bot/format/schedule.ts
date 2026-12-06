import type { ShiftRow, WeekState } from "../../domain/schedule.js";
import { SHIFT_EMOJI, dayLabel, shiftFull, shiftHours, slotLine } from "./shift.js";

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
    lines.push(slotLine(r, state === "published"));
  }
  const open = rows.filter((r) => r.status === "open").length;
  const empty = rows.filter((r) => r.driverId === null).length;
  if (open) lines.push("", `🆓 ${open} open shift(s): a driver dropped out.`);
  lines.push("", empty ? `⚠️ ${empty} of ${rows.length} shifts have no driver.` : `All ${rows.length} shifts have a driver.`);
  return lines.join("\n");
}

/** /who: today and tomorrow for the owner. */
export function whoText(days: { label: string; date: string; rows: ShiftRow[] }[]): string {
  const out: string[] = [];
  for (const d of days) {
    out.push(`${d.label} · ${dayLabel(d.date)}`);
    if (!d.rows.length) out.push("No schedule yet.");
    else if (d.rows.some((r) => r.status === "draft")) out.push("📝 Draft, not published yet.");
    else for (const r of d.rows) out.push(slotLine(r, true));
    out.push("");
  }
  if (days.every((d) => !d.rows.length)) out.push("Nothing scheduled these two days. See 📅 Schedule for next week.", "");
  out.push("✅ confirmed · ⏳ not confirmed yet");
  return out.join("\n");
}

/** One driver's week, e.g. "Mon Jan 11 · Morning 6a–2p · Car 1". */
export function driverWeek(rows: ShiftRow[], weekStart: string): string {
  if (!rows.length) return `📅 You have no shifts in the week of ${dayLabel(weekStart)}.`;
  const lines = rows.map((r) => shiftFull(r));
  return [`📅 Your shifts, week of ${dayLabel(weekStart)}:`, "", ...lines].join("\n");
}
