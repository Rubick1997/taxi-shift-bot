import { DateTime } from "luxon";
import type { Db } from "../db/client.js";
import { generateWeek, nextWeekStart, weekShifts, stateOf } from "../domain/schedule.js";
import type { Logger } from "../logger.js";
import type { Weekly } from "../services/weekly.js";
import type { Notifier } from "../bot/notify.js";
import type { Reminders } from "../services/reminders.js";
import type { Offers } from "../services/offers.js";
import { buildExport } from "../services/export.js";
import { weekStartOf } from "../domain/time.js";

export type TickDeps = { db: Db; log: Logger; zone: string; weekly: Weekly; reminders: Reminders; offers: Offers; notify: Notifier };

/** Local weekday (1 = Mon) and time, as minutes since midnight. */
function local(now: Date, zone: string) {
  const dt = DateTime.fromJSDate(now, { zone });
  return { weekday: dt.weekday, minutes: dt.hour * 60 + dt.minute };
}

/** True from `weekday` at `hh:mm` local until the end of Sunday. */
function atOrAfter(now: Date, zone: string, weekday: number, hh: number, mm = 0) {
  const t = local(now, zone);
  return t.weekday > weekday || (t.weekday === weekday && t.minutes >= hh * 60 + mm);
}

/**
 * Runs every minute. Each job asks "is something due at `now`?" and is
 * idempotent (job_runs / notifications), so running twice in the same minute,
 * or catching up after downtime, never sends anything twice.
 * Returns the names of jobs that did something (for logs and tests).
 */
export async function tick(now: Date, deps: TickDeps): Promise<string[]> {
  const { db, zone, weekly, log } = deps;
  const ran: string[] = [];
  const next = nextWeekStart(now, zone);

  // Thursday 12:00: build next week as a draft and send the owner a preview.
  if (atOrAfter(now, zone, 4, 12)) {
    const state = stateOf(await weekShifts(db, next, zone));
    if (state === "none") {
      const res = await generateWeek(db, next, zone);
      if (res.kind === "created") ran.push("generate");
    }
    const sent = await weekly.once(`preview:${next}`, async () => {
      await weekly.sendPreview(next);
    });
    if (sent) ran.push("preview");
  }

  // Saturday 12:00: still a draft? Nudge the owner.
  if (atOrAfter(now, zone, 6, 12)) {
    const state = stateOf(await weekShifts(db, next, zone));
    if (state === "draft") {
      const sent = await weekly.once(`draft_reminder:${next}`, async () => {
        await weekly.sendPreview(next, "⏰ Reminder: next week's schedule isn't published yet. Drivers can't see it until you publish.");
      });
      if (sent) ran.push("draft_reminder");
    }
  }

  // Monday from 08:00: spreadsheet backup to the owner (on top of Render's DB
  // backups). Mondays only: no surprise backup when the bot starts mid-week.
  if (local(now, zone).weekday === 1 && atOrAfter(now, zone, 1, 8)) {
    const week = weekStartOf(now, zone);
    const sent = await weekly.once(`weekly_csv:${week}`, async () => {
      const files = await buildExport(db, zone);
      await deps.notify.filesToAdmins(files, "🗂 Weekly backup of the schedule and history. Keep these somewhere safe; nothing to do.");
    });
    if (sent) ran.push("weekly_csv");
  }

  // Day-before reminder, 9pm re-ping, owner alert 2h before.
  ran.push(...(await deps.reminders.run(now)));
  // Open shift still without a driver 3h before start.
  ran.push(...(await deps.offers.unfilledAlerts(now)));

  if (ran.length) log.info({ ran, now: now.toISOString() }, "tick");
  return ran;
}
