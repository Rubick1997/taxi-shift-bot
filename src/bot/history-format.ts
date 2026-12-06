import { DateTime } from "luxon";
import type { EventRow } from "../domain/history.js";
import { REASON_TEXT, type Reason } from "../domain/eligibility.js";
import type { ShiftRow } from "../domain/schedule.js";
import { SHIFT_NAME, dayLabel, shiftHours } from "./format.js";
import { describeDays } from "../domain/regular.js";

/** "Tue, Dec 8 Morning" for an event's shift, or "" if none. */
function shiftOf(e: EventRow): string {
  if (!e.shiftDate || !e.shiftType) return "";
  return `${dayLabel(e.shiftDate)} ${SHIFT_NAME[e.shiftType]}`;
}

/** One event as a plain sentence. `names` maps driver ids in payloads to names. */
export function eventSentence(e: EventRow, names: Map<number, string>): string {
  const who = e.actorName ?? "The bot";
  const p = e.payload as Record<string, unknown>;
  const name = (key: string) => (typeof p[key] === "number" ? (names.get(p[key] as number) ?? "someone") : "someone");
  const s = shiftOf(e);
  switch (e.type) {
    case "confirmed":
      return `${who} confirmed ${s}`;
    case "cant_make_it":
      return `${who} couldn't make ${s}`;
    case "taken":
      return `${who} took the open shift ${s}`;
    case "offered":
      return `${s} was offered to the drivers`;
    case "assigned":
      return `${who} put ${name("driverId")} on ${s}`;
    case "owner_override": {
      const why = Array.isArray(p.reasons) ? (p.reasons as Reason[]).map((r) => REASON_TEXT[r]).join(", ") : "";
      return `${who} put ${name("driverId")} on ${s}, overriding a rule (${name("driverId")} ${why})`;
    }
    case "unassigned":
      return `${who} took ${name("driverId")} off ${s}`;
    case "vehicle_changed":
      return `${who} changed the car for ${s} to ${e.vehicleLabel ?? "another car"}`;
    case "published":
      return `${who} published the week of ${dayLabel(String(p.weekStart))}`;
    case "week_generated":
      // Weeks built before regular shifts existed came from the old rotation.
      return `The week of ${dayLabel(String(p.weekStart))} was built from regular shifts`;
    case "driver_added":
      return `${who} added ${String(p.name ?? name("driverId"))}`;
    case "driver_linked":
      return `${who} connected their phone`;
    case "invite_reissued":
      return `${who} sent ${name("driverId")} a new link`;
    case "driver_removed":
      return `${who} removed ${String(p.name ?? name("driverId"))}`;
    case "rotation_changed": // old rows, from before regular shifts
      return `${who} changed ${name("driverId")}'s rotation line`;
    case "regular_changed": {
      const type = SHIFT_NAME[p.shiftType as keyof typeof SHIFT_NAME] ?? "regular";
      const days = Array.isArray(p.weekdays) ? describeDays(p.weekdays as number[]) : "none";
      return `${who} set ${name("driverId")}'s regular ${type} days: ${days}`;
    }
    case "points_awarded":
      return `${name("driverId")} got 1 point for covering ${s}`;
    case "points_removed":
      return `${name("driverId")} lost the point for covering ${s}`;
    case "points_paid":
      return `${who} marked $${String(p.dollars ?? 50)} paid to ${name("driverId")} (${String(p.points ?? 10)} points)`;
    case "owner_bootstrapped":
      return "The owner account was set up";
    default:
      return `${who}: ${e.type.replace(/_/g, " ")}${s ? ` (${s})` : ""}`;
  }
}

export function historyText(
  driverName: string,
  shifts: ShiftRow[],
  events: EventRow[],
  names: Map<number, string>,
  zone: string,
): string {
  const lines = [`📜 ${driverName}: the last 30 days`, ""];
  lines.push(`🚕 Shifts (${shifts.length})`);
  if (!shifts.length) lines.push("None.");
  for (const r of shifts) {
    lines.push(`${dayLabel(r.date)} · ${SHIFT_NAME[r.shiftType]} ${shiftHours(r.shiftType)} · ${r.vehicleLabel}${r.confirmedAt ? " ✅" : ""}`);
  }
  lines.push("", "🗒 What happened");
  if (!events.length) lines.push("Nothing recorded.");
  for (const e of events.slice(0, 40)) {
    lines.push(`${DateTime.fromJSDate(e.at, { zone }).toFormat("LLL d, h:mma").toLowerCase().replace(/^./, (c) => c.toUpperCase())} · ${eventSentence(e, names)}`);
  }
  return lines.join("\n");
}
