import { Composer, InlineKeyboard } from "grammy";
import type { Db } from "../../db/client.js";
import { generateWeek, stateOf, weekShifts } from "../../domain/schedule.js";
import type { Logger } from "../../logger.js";
import type { Weekly } from "../../services/weekly.js";
import { cb } from "../callbacks.js";
import { me, type BotContext } from "../context.js";
import { clock, isIsoDate, plusWeeks } from "../dates.js";
import { dayLabel } from "../format/shift.js";
import { MENU } from "../ui/menu.js";
import { editView, replyView, tap } from "../ui/view.js";

// Callback data (≤ 64 bytes):
//   wk:<week>     show a week               g:<week>     build / rebuild from regular shifts
//   gr:<week>     rebuild? (ask)            p:<week>     publish
//   pp:<week>     publish despite gaps      pb:<week>    back to the week
//   rg0           📌 Regular shifts (handled in regular.ts)

/** Owner: weekly schedule. Mounted behind the admin gate. */
export function scheduleOwnerHandlers(db: Db, weekly: Weekly, log: Logger, zone: string) {
  const c = new Composer<BotContext>();
  const { thisWeek, nextWeek } = clock(zone);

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
      kb.text("✅ Publish", cb.publish(week)).text("✏️ Edit", cb.editWeek(week)).row();
      kb.text("🔄 Rebuild from regular shifts", cb.rebuild(week)).row();
      const empty = rows.filter((r) => r.driverId === null).length;
      hint = empty
        ? `\n\nDrivers don't see this yet. Fill the gaps with ✏️ Edit, then tap ✅ Publish.`
        : "\n\nDrivers don't see this yet. Tap ✅ Publish when it looks right.";
    }
    kb.text("📌 Regular shifts", cb.regularOverview);
    return { text: text + hint, kb };
  }

  const showWeek = async (ctx: BotContext, week: string) => {
    await replyView(ctx, await weekView(week));
  };

  c.hears(MENU.schedule, (ctx) => showWeek(ctx, thisWeek()));
  c.command("week", (ctx) => showWeek(ctx, ctx.match.trim().toLowerCase() === "next" ? nextWeek() : thisWeek()));
  c.command("publish", (ctx) => showWeek(ctx, nextWeek()));
  c.command("generate", (ctx) => showWeek(ctx, nextWeek()));

  c.callbackQuery(
    /^wk:(.+)$/,
    tap(async (ctx) => {
      if (!isIsoDate(ctx.match[1]!)) return;
      await editView(ctx, await weekView(ctx.match[1]!));
    }),
  );

  // ------------------------------------------------------------ build / rebuild

  c.callbackQuery(
    /^gr:(.+)$/,
    tap(async (ctx) => {
      const week = ctx.match[1]!;
      if (!isIsoDate(week)) return;
      await ctx.editMessageText(
        `Rebuild the week of ${dayLabel(week)} from the drivers' regular shifts?\n\nAny changes you made to this draft will be lost.`,
        { reply_markup: new InlineKeyboard().text("🔄 Yes, rebuild", `g:${week}`).row().text("« Back", `wk:${week}`) },
      );
    }),
  );

  c.callbackQuery(/^g:(.+)$/, async (ctx) => {
    const week = ctx.match[1]!;
    if (!isIsoDate(week)) return ctx.answerCallbackQuery();
    const res = await generateWeek(db, week, zone, { replaceDraft: true, actorId: me(ctx).id });
    if (res.kind === "published") {
      await ctx.answerCallbackQuery({ text: "That week is already published.", show_alert: true });
    } else {
      await ctx.answerCallbackQuery({ text: "Built ✅" });
      if (res.kind === "created") log.info({ week, ...res }, "week built by owner");
      // The Thursday preview isn't needed any more for this week.
      await weekly.once(`preview:${week}`, async () => {});
    }
    await editView(ctx, await weekView(week));
  });

  // ------------------------------------------------------------ publish

  c.callbackQuery(/^p:(.+)$/, async (ctx) => {
    const week = ctx.match[1]!;
    if (!isIsoDate(week)) return ctx.answerCallbackQuery();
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
          .text(`✏️ Fill the ${empty} empty shift(s) first`, cb.editWeek(week))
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
    if (!isIsoDate(week)) return ctx.answerCallbackQuery();
    if (stateOf(await weekShifts(db, week, zone)) !== "draft") {
      await ctx.answerCallbackQuery({ text: "Already published." });
      return ctx.editMessageReplyMarkup();
    }
    await doPublish(ctx, week);
  });

  c.callbackQuery(
    /^pb:(.+)$/,
    tap(async (ctx) => {
      await editView(ctx, await weekView(ctx.match[1]!));
    }),
  );

  async function doPublish(ctx: BotContext, week: string) {
    await ctx.answerCallbackQuery({ text: "Publishing…" });
    await ctx.editMessageReplyMarkup(); // remove the buttons so they can't be tapped twice
    await weekly.publish(week, me(ctx).id);
  }

  return c;
}
