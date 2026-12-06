import { Composer, InlineKeyboard } from "grammy";
import { DateTime } from "luxon";
import type { Db } from "../db/client.js";
import { balanceOf } from "../domain/points.js";
import { driverShifts, generateWeek, nextWeekStart, stateOf, weekShifts, type ShiftRow } from "../domain/schedule.js";
import { weekStartOf } from "../domain/time.js";
import type { Logger } from "../logger.js";
import type { Weekly } from "../services/weekly.js";
import type { BotContext } from "./context.js";
import { SHIFT_NAME, dayLabel, driverWeek } from "./format.js";
import { MENU } from "./menu.js";
import { PAYOUT_RULE } from "../services/points.js";

// Callback data (≤ 64 bytes):
//   wk:<week>     show a week               g:<week>     build / rebuild from regular shifts
//   gr:<week>     rebuild? (ask)            p:<week>     publish
//   pp:<week>     publish despite gaps      pb:<week>    back to the week
//   rg0           📌 Regular shifts (handled in regular.ts)
// Drivers: mx:<shift> can't make it (ask)  mxn  keep it, back to My shifts
//          ("Yes" is xy:<shift>, handled in driver.ts)

const isWeek = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
const plusWeeks = (week: string, n: number) => DateTime.fromISO(week).plus({ weeks: n }).toISODate()!;

/** Owner: weekly schedule. Mounted behind the admin gate. */
export function scheduleOwnerHandlers(db: Db, weekly: Weekly, log: Logger, zone: string) {
  const c = new Composer<BotContext>();
  const thisWeek = () => weekStartOf(new Date(), zone);
  const nextWeek = () => nextWeekStart(new Date(), zone);

  // ------------------------------------------------------------ week screen

  async function weekView(week: string) {
    const { text, state, rows } = await weekly.grid(week);
    const isPast = week < thisWeek();
    const kb = new InlineKeyboard()
      .text("◀ Previous", `wk:${plusWeeks(week, -1)}`)
      .text(week === thisWeek() ? "· This week ·" : "This week", `wk:${thisWeek()}`)
      .text("Next ▶", `wk:${plusWeeks(week, 1)}`)
      .row();
    let hint = "";
    if (state === "none" && !isPast) {
      kb.text("🛠 Build it from regular shifts", `g:${week}`).row();
      hint = week === nextWeek() ? "\n\nIt's built automatically on Thursday at noon, or tap 🛠 now." : "";
    }
    if (state === "draft") {
      kb.text("✅ Publish", `p:${week}`).text("✏️ Edit", `ed:${week}`).row();
      kb.text("🔄 Rebuild from regular shifts", `gr:${week}`).row();
      const empty = rows.filter((r) => r.driverId === null).length;
      hint = empty
        ? `\n\nDrivers don't see this yet. Fill the gaps with ✏️ Edit, then tap ✅ Publish.`
        : "\n\nDrivers don't see this yet. Tap ✅ Publish when it looks right.";
    }
    kb.text("📌 Regular shifts", "rg0");
    return { text: text + hint, kb };
  }

  const showWeek = async (ctx: BotContext, week: string) => {
    const v = await weekView(week);
    await ctx.reply(v.text, { reply_markup: v.kb });
  };

  c.hears(MENU.schedule, (ctx) => showWeek(ctx, thisWeek()));
  c.command("week", (ctx) => showWeek(ctx, ctx.match.trim().toLowerCase() === "next" ? nextWeek() : thisWeek()));
  c.command("publish", (ctx) => showWeek(ctx, nextWeek()));
  c.command("generate", (ctx) => showWeek(ctx, nextWeek()));

  c.callbackQuery(/^wk:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!isWeek(ctx.match[1]!)) return;
    const v = await weekView(ctx.match[1]!);
    await ctx.editMessageText(v.text, { reply_markup: v.kb });
  });

  // ------------------------------------------------------------ build / rebuild

  c.callbackQuery(/^gr:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const week = ctx.match[1]!;
    if (!isWeek(week)) return;
    await ctx.editMessageText(
      `Rebuild the week of ${dayLabel(week)} from the drivers' regular shifts?\n\nAny changes you made to this draft will be lost.`,
      { reply_markup: new InlineKeyboard().text("🔄 Yes, rebuild", `g:${week}`).row().text("« Back", `wk:${week}`) },
    );
  });

  c.callbackQuery(/^g:(.+)$/, async (ctx) => {
    const week = ctx.match[1]!;
    if (!isWeek(week)) return ctx.answerCallbackQuery();
    const res = await generateWeek(db, week, zone, { replaceDraft: true, actorId: ctx.driver!.id });
    if (res.kind === "published") {
      await ctx.answerCallbackQuery({ text: "That week is already published.", show_alert: true });
    } else {
      await ctx.answerCallbackQuery({ text: "Built ✅" });
      if (res.kind === "created") log.info({ week, ...res }, "week built by owner");
      // The Thursday preview isn't needed any more for this week.
      await weekly.once(`preview:${week}`, async () => {});
    }
    const v = await weekView(week);
    await ctx.editMessageText(v.text, { reply_markup: v.kb });
  });

  // ------------------------------------------------------------ publish

  c.callbackQuery(/^p:(.+)$/, async (ctx) => {
    const week = ctx.match[1]!;
    if (!isWeek(week)) return ctx.answerCallbackQuery();
    const rows = await weekShifts(db, week, zone);
    if (stateOf(rows) !== "draft") {
      await ctx.answerCallbackQuery({ text: "Already published." });
      return ctx.editMessageReplyMarkup();
    }
    const empty = rows.filter((r) => r.driverId === null).length;
    if (empty > 0) {
      // Published weeks are locked, so make an incomplete publish a deliberate choice.
      await ctx.answerCallbackQuery();
      return ctx.editMessageReplyMarkup({
        reply_markup: new InlineKeyboard()
          .text(`✏️ Fill the ${empty} empty shift(s) first`, `ed:${week}`)
          .row()
          .text(`⚠️ Publish anyway, ${empty} empty`, `pp:${week}`)
          .row()
          .text("« Back", `pb:${week}`),
      });
    }
    await doPublish(ctx, week);
  });

  c.callbackQuery(/^pp:(.+)$/, async (ctx) => {
    const week = ctx.match[1]!;
    if (!isWeek(week)) return ctx.answerCallbackQuery();
    if (stateOf(await weekShifts(db, week, zone)) !== "draft") {
      await ctx.answerCallbackQuery({ text: "Already published." });
      return ctx.editMessageReplyMarkup();
    }
    await doPublish(ctx, week);
  });

  c.callbackQuery(/^pb:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const v = await weekView(ctx.match[1]!);
    await ctx.editMessageText(v.text, { reply_markup: v.kb });
  });

  async function doPublish(ctx: BotContext, week: string) {
    await ctx.answerCallbackQuery({ text: "Publishing…" });
    await ctx.editMessageReplyMarkup(); // remove the buttons so they can't be tapped twice
    await weekly.publish(week, ctx.driver!.id);
  }

  return c;
}

/**
 * One "🚫 Can't make …" button per shift that hasn't started yet. Tapping it
 * asks first (mx:<shift>); "Yes" is the same xy:<shift> as on reminders.
 */
export function cantMakeKeyboard(rows: ShiftRow[], now: Date): InlineKeyboard | undefined {
  const upcoming = rows.filter((r) => r.startsAt > now);
  if (!upcoming.length) return undefined;
  const kb = new InlineKeyboard();
  for (const r of upcoming) kb.text(`🚫 Can't make ${dayLabel(r.date)} ${SHIFT_NAME[r.shiftType]}`, `mx:${r.id}`).row();
  return kb;
}

/** Drivers: their shifts this week and next (published only). */
export function scheduleDriverHandlers(db: Db, zone: string) {
  const c = new Composer<BotContext>();

  async function myShiftsView(driverId: number) {
    const now = new Date();
    const weeks = [weekStartOf(now, zone), nextWeekStart(now, zone)];
    const parts: string[] = [];
    const rows: ShiftRow[] = [];
    for (const w of weeks) {
      if (stateOf(await weekShifts(db, w, zone)) !== "published") {
        parts.push(`📅 Week of ${dayLabel(w)}: not ready yet. I'll send it when it's published.`);
        continue;
      }
      const end = DateTime.fromISO(w).plus({ days: 6 }).toISODate()!;
      const mine = await driverShifts(db, driverId, w, end);
      rows.push(...mine);
      parts.push(driverWeek(mine, w));
    }
    parts.push(`⭐ Your points: ${await balanceOf(db, driverId)} · ${PAYOUT_RULE}`);
    const kb = cantMakeKeyboard(rows, now);
    if (kb) parts.push("Can't work one of these? Tap it below and the owner will be told.");
    return { text: parts.join("\n\n"), kb };
  }

  const myShifts = async (ctx: BotContext) => {
    const v = await myShiftsView(ctx.driver!.id);
    await ctx.reply(v.text, { reply_markup: v.kb });
  };
  c.command("myshifts", myShifts);
  c.hears(MENU.myShifts, myShifts);

  // Ask first: an accidental tap would free the shift.
  c.callbackQuery(/^mx:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const id = ctx.match[1];
    await ctx.editMessageReplyMarkup({
      reply_markup: new InlineKeyboard().text("🚫 Yes, I can't make it", `xy:${id}`).row().text("« No, keep it", "mxn"),
    });
  });

  // Changed their mind: back to the full list (refreshed).
  c.callbackQuery("mxn", async (ctx) => {
    await ctx.answerCallbackQuery();
    const v = await myShiftsView(ctx.driver!.id);
    await ctx.editMessageText(v.text, { reply_markup: v.kb }).catch(() => {}); // unchanged
  });

  return c;
}
