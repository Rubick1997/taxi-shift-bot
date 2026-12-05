import { Composer } from "grammy";
import { DateTime } from "luxon";
import type { Db } from "../db/client.js";
import { shiftsOn, upcomingUnconfirmed } from "../domain/schedule.js";
import type { Logger } from "../logger.js";
import type { Services } from "../services/index.js";
import { OWNER_ALERT_LEAD_MS, REPING_LOCAL } from "../services/reminders.js";
import type { BotContext } from "./context.js";
import { SHIFT_NAME, dayLabel, whoText } from "./format.js";

/** Owner: day-to-day operations. Mounted behind the admin gate. */
export function opsHandlers(db: Db, services: Services, log: Logger, zone: string, allowSimulate: boolean) {
  const c = new Composer<BotContext>();

  c.command("who", async (ctx) => {
    const today = DateTime.now().setZone(zone);
    const days = [
      { label: "Today", date: today.toISODate()! },
      { label: "Tomorrow", date: today.plus({ days: 1 }).toISODate()! },
    ];
    const rows = await shiftsOn(db, days.map((d) => d.date));
    await ctx.reply(`👀 Who's on\n\n${whoText(days.map((d) => ({ ...d, rows: rows.filter((r) => r.date === d.date) })))}`);
  });

  // Testing aid (never in production): run the reminder jobs as if it were
  // a given local time, so you don't have to wait until 6pm.
  if (allowSimulate) {
    c.command("simulate", async (ctx) => {
      const arg = ctx.match.trim();
      const at = parseLocal(arg, zone);
      if (!at) return ctx.reply(await simulateHelp(db, zone));
      const ran = [...(await services.reminders.run(at.toJSDate())), ...(await services.offers.unfilledAlerts(at.toJSDate()))];
      log.info({ at: at.toISO(), ran }, "simulated reminders");
      await ctx.reply(
        `🧪 Ran reminders as if it were ${at.toFormat("ccc LLL d, HH:mm")}.\n` +
          (ran.length ? `Sent: ${ran.join(", ")}` : "Nothing was due (or it was already sent)."),
      );
    });
  }

  return c;
}

/** "2026-12-06 18:00", "today 21:00", "tomorrow 04:00". */
function parseLocal(arg: string, zone: string): DateTime | null {
  const m = /^(today|tomorrow|\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})$/i.exec(arg);
  if (!m) return null;
  const base = DateTime.now().setZone(zone);
  const day =
    m[1]!.toLowerCase() === "today"
      ? base
      : m[1]!.toLowerCase() === "tomorrow"
        ? base.plus({ days: 1 })
        : DateTime.fromISO(m[1]!, { zone });
  if (!day.isValid) return null;
  const dt = day.set({ hour: Number(m[2]), minute: Number(m[3]), second: 0, millisecond: 0 });
  return dt.isValid ? dt : null;
}

async function simulateHelp(db: Db, zone: string): Promise<string> {
  const lines = [
    "🧪 /simulate runs the reminder and alert jobs as if it were another time (testing only).",
    "Usage: /simulate 2026-12-06 18:00  ·  /simulate tomorrow 21:00",
  ];
  const next = await upcomingUnconfirmed(db, new Date());
  for (const s of next) {
    const start = DateTime.fromJSDate(s.startsAt, { zone });
    const before = DateTime.fromISO(s.date, { zone }).minus({ days: 1 }).toISODate();
    const alert = start.minus({ milliseconds: OWNER_ALERT_LEAD_MS }).toFormat("yyyy-MM-dd HH:mm");
    const rp = `${String(REPING_LOCAL.hour).padStart(2, "0")}:${String(REPING_LOCAL.minute).padStart(2, "0")}`;
    lines.push(
      "",
      `${s.driverName}, ${dayLabel(s.date)} ${SHIFT_NAME[s.shiftType]}:`,
      `/simulate ${before} 18:00  → reminder`,
      `/simulate ${before} ${rp}  → re-ping`,
      `/simulate ${alert}  → owner alert`,
    );
  }
  if (!next.length) lines.push("", "No upcoming unconfirmed shifts to try it on.");
  return lines.join("\n");
}
