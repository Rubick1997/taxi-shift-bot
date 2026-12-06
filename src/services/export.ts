import { DateTime } from "luxon";
import type { Db } from "../db/client.js";
import { allEvents, allShifts, driverNames } from "../domain/history.js";
import { eventSentence } from "../bot/format/history.js";
import { SHIFT_NAME } from "../bot/format/shift.js";

/** RFC 4180 CSV. A BOM up front so Excel opens accented names correctly. */
export function toCsv(header: string[], rows: (string | number | null | undefined)[][]): string {
  const cell = (v: string | number | null | undefined) => {
    const s = v === null || v === undefined ? "" : String(v);
    // Leading = + - @ would run as a formula in a spreadsheet; neutralise it.
    const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return "﻿" + [header, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

/** shifts.csv and history.csv with local times, ready for a spreadsheet. */
export async function buildExport(db: Db, zone: string) {
  const local = (d: Date | null) => (d ? DateTime.fromJSDate(d, { zone }).toFormat("yyyy-MM-dd HH:mm") : "");
  const shifts = await allShifts(db);
  const shiftsCsv = toCsv(
    ["Date", "Day", "Shift", "Starts", "Ends", "Car", "Driver", "Status", "Confirmed at", "Slot"],
    shifts.map((s) => [
      s.date,
      DateTime.fromISO(s.date).toFormat("ccc"),
      SHIFT_NAME[s.shiftType],
      local(s.startsAt),
      local(s.endsAt),
      s.vehicle,
      s.driver ?? "",
      s.status,
      local(s.confirmedAt),
      s.slot,
    ]),
  );
  const names = await driverNames(db);
  const events = await allEvents(db);
  const eventsCsv = toCsv(
    ["When", "What happened", "By", "Shift date", "Shift", "Type", "Details"],
    events.map((e) => [
      local(e.at),
      eventSentence(e, names),
      e.actorName ?? "bot",
      e.shiftDate ?? "",
      e.shiftType ? SHIFT_NAME[e.shiftType] : "",
      e.type,
      JSON.stringify(e.payload),
    ]),
  );
  const stamp = DateTime.now().setZone(zone).toFormat("yyyy-MM-dd");
  return [
    { name: `shifts-${stamp}.csv`, data: shiftsCsv, rows: shifts.length },
    { name: `history-${stamp}.csv`, data: eventsCsv, rows: events.length },
  ];
}
