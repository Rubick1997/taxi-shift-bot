import { Composer, InlineKeyboard } from "grammy";
import { DateTime } from "luxon";
import type { Db } from "../../db/client.js";
import { getShift } from "../../domain/confirm.js";
import { shiftsOn } from "../../domain/schedule.js";
import { testableShiftIds } from "../../domain/shift-queries.js";
import type { Logger } from "../../logger.js";
import type { Services } from "../../services/index.js";
import { OWNER_ALERT_LEAD_MS, REPING_LOCAL } from "../../services/reminders.js";
import { UNFILLED_ALERT_LEAD_MS } from "../../services/offers.js";
import { clock, plusDays } from "../dates.js";
import type { BotContext } from "../context.js";
import { whoText } from "../format/schedule.js";
import { shiftShort } from "../format/shift.js";
import { MENU, OWNER_HELP } from "../ui/menu.js";
import { tap } from "../ui/view.js";

// Callback data: mo:help · mo:test · sim:<shift> · sim:<r|p|a|u>:<shift> · pt (points, in points.ts)

/** Owner: day-to-day screens. Mounted behind the admin gate. */
export function opsHandlers(db: Db, services: Services, log: Logger, zone: string, allowSimulate: boolean) {
  const c = new Composer<BotContext>();

  // ------------------------------------------------------------ today & tomorrow

  const who = async (ctx: BotContext) => {
    const today = clock(zone).today();
    const days = [
      { label: "Today", date: today },
      { label: "Tomorrow", date: plusDays(today, 1) },
    ];
    const rows = await shiftsOn(db, days.map((d) => d.date));
    await ctx.reply(`👀 Who's driving\n\n${whoText(days.map((d) => ({ ...d, rows: rows.filter((r) => r.date === d.date) })))}`);
  };
  c.hears(MENU.today, who);
  c.command("who", who);

  // ------------------------------------------------------------ more

  const more = async (ctx: BotContext) => {
    const kb = new InlineKeyboard()
      .text("⭐ Points", "pt")
      .row()
      .text("📤 Download data (spreadsheet)", "ex")
      .row()
      .text("❓ Help", "mo:help");
    if (allowSimulate) kb.row().text("🧪 Test reminders (testing only)", "mo:test");
    await ctx.reply("⚙️ More", { reply_markup: kb });
  };
  c.hears(MENU.more, more);

  c.callbackQuery("mo:help", tap((ctx) => ctx.reply(OWNER_HELP)));

  // ------------------------------------------------------------ testing aid

  // Never in production: send reminders/alerts now, as if it were the time
  // they'd normally go out, so you can see them without waiting.
  if (allowSimulate) {
    const testMenu = async (ctx: BotContext, edit: boolean) => {
      const upcoming = await testableShiftIds(db);
      const kb = new InlineKeyboard();
      let n = 0;
      for (const { id } of upcoming) {
        const s = (await getShift(db, id))!;
        if (!s.driverId && s.status !== "open") continue; // never-filled slots have nothing to test
        kb.text(`${s.driverName ?? "🆓 open"} · ${shiftShort(s)}`, `sim:${id}`).row();
        if (++n >= 8) break;
      }
      const text = n
        ? "🧪 Test reminders\n\nPick a shift, then choose what to send now. It behaves exactly as it would at the real time."
        : "🧪 Nothing to test: no upcoming published shifts with a driver. Publish a week first.";
      const opts = { reply_markup: n ? kb : undefined };
      return edit ? ctx.editMessageText(text, opts) : ctx.reply(text, opts);
    };

    c.command("simulate", (ctx) => testMenu(ctx, false));
    c.callbackQuery("mo:test", tap((ctx) => testMenu(ctx, false)));

    c.callbackQuery(/^sim:(\d+)$/, tap(async (ctx) => {
      const s = await getShift(db, Number(ctx.match[1]));
      if (!s) return ctx.editMessageText("That shift no longer exists.");
      const kb = new InlineKeyboard();
      if (s.driverId) {
        kb.text(`🔔 Evening-before reminder to ${s.driverName}`, `sim:r:${s.id}`).row();
        kb.text(`🔔 9pm "still need your answer" to ${s.driverName}`, `sim:p:${s.id}`).row();
        kb.text(`⚠️ "Hasn't confirmed" alert to you`, `sim:a:${s.id}`).row();
      } else {
        kb.text(`⚠️ "Still no driver" alert to you`, `sim:u:${s.id}`).row();
      }
      kb.text("« Back", "sim:back");
      await ctx.editMessageText(`🧪 ${shiftShort(s)}${s.driverName ? ` · ${s.driverName}` : " · open"}\n\nWhat should I send now?`, {
        reply_markup: kb,
      });
    }));

    c.callbackQuery("sim:back", tap((ctx) => testMenu(ctx, true)));

    c.callbackQuery(/^sim:([rpau]):(\d+)$/, async (ctx) => {
      const s = await getShift(db, Number(ctx.match[2]));
      if (!s) return ctx.answerCallbackQuery({ text: "That shift no longer exists." });
      const dayBefore = DateTime.fromISO(s.date, { zone }).minus({ days: 1 });
      const at = {
        r: dayBefore.set({ hour: 18, minute: 0 }).toJSDate(),
        p: dayBefore.set({ ...REPING_LOCAL }).toJSDate(),
        a: new Date(s.startsAt.getTime() - OWNER_ALERT_LEAD_MS),
        u: new Date(s.startsAt.getTime() - UNFILLED_ALERT_LEAD_MS),
      }[ctx.match[1] as "r" | "p" | "a" | "u"];
      const ran = [...(await services.reminders.run(at)), ...(await services.offers.unfilledAlerts(at))];
      log.info({ at: at.toISOString(), ran }, "test send");
      const why =
        ctx.match[1] === "p"
          ? " (The 9pm message only goes out after the evening reminder, and only if they haven't answered.)"
          : ctx.match[1] === "a"
            ? " (Only if they haven't confirmed yet.)"
            : "";
      await ctx.answerCallbackQuery({
        text: ran.length ? "Sent ✅" : `Nothing to send: it was already sent, or isn't needed.${why}`,
        show_alert: !ran.length,
      });
    });
  }

  return c;
}
