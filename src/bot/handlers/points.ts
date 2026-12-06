import { Composer, InlineKeyboard } from "grammy";
import type { Db } from "../../db/client.js";
import { getDriver } from "../../domain/drivers.js";
import { PAYOUT_DOLLARS, POINTS_PER_PAYOUT, balanceOf, balances, dollarsFor, markPaid } from "../../domain/points.js";
import type { Logger } from "../../logger.js";
import { PAYOUT_RULE, pointsWord } from "../format/driver.js";
import type { Notifier } from "../notify.js";
import { me, type BotContext } from "../context.js";
import { cb } from "../callbacks.js";
import { tap } from "../ui/view.js";

// Points callback data (≤ 64 bytes):
//   pt              every driver's points (new message)    ptl   same, in place
//   pq:<d>:<o>      mark $50 paid? (ask)                    py:<d>:<o>  marked paid (confirmed)
//   <o> = where « Back goes: p driver page, l points list, n none (it came as a notification)
// The "🎉 … has 10 points" notification's button is pq:<d>:n (services/points.ts).

type Origin = "p" | "l" | "n";

/** Owner: drivers' points for covering shifts, and marking payouts. Behind the admin gate. */
export function pointsHandlers(db: Db, notify: Notifier, log: Logger) {
  const c = new Composer<BotContext>();

  async function listView() {
    const list = await balances(db);
    const lines = [`⭐ Points for covering shifts`, `A driver gets 1 point for taking a shift nobody had. ${PAYOUT_RULE}.`, ""];
    if (!list.length) lines.push("No drivers yet.");
    for (const d of list) {
      const owed = dollarsFor(d.balance);
      lines.push(`${d.name}: ${pointsWord(d.balance)}${owed ? ` (= $${owed})` : ""}`);
    }
    const kb = new InlineKeyboard();
    const due = list.filter((d) => d.balance >= POINTS_PER_PAYOUT);
    if (due.length) lines.push("", `After you pay someone, tap their 💵 button below.`);
    for (const d of due) kb.text(`💵 Mark $${PAYOUT_DOLLARS} paid to ${d.name}`, cb.markPaid(d.id, "l")).row();
    return { text: lines.join("\n"), kb };
  }

  c.callbackQuery("pt", tap(async (ctx) => {
    const v = await listView();
    await ctx.reply(v.text, { reply_markup: v.kb });
  }));
  c.callbackQuery("ptl", tap(async (ctx) => {
    const v = await listView();
    await ctx.editMessageText(v.text, { reply_markup: v.kb });
  }));

  const backKb = (driverId: number, o: Origin) =>
    o === "p"
      ? new InlineKeyboard().text("« Back", cb.driverPage(driverId))
      : o === "l"
        ? new InlineKeyboard().text("« All points", "ptl")
        : undefined;

  // Ask first: it changes the balance and can't be undone with a button.
  c.callbackQuery(/^pq:(\d+):([pln])$/, tap(async (ctx) => {
    const driverId = Number(ctx.match[1]);
    const o = ctx.match[2] as Origin;
    const d = await getDriver(db, driverId);
    if (!d || d.isAdmin) return ctx.editMessageText("That driver no longer exists.");
    const balance = await balanceOf(db, driverId);
    if (balance < POINTS_PER_PAYOUT) {
      return ctx.editMessageText(`${d.name} has ${pointsWord(balance)}, not enough for a $${PAYOUT_DOLLARS} payout yet (${PAYOUT_RULE}).`, {
        reply_markup: backKb(driverId, o),
      });
    }
    await ctx.editMessageText(
      `Mark $${PAYOUT_DOLLARS} paid to ${d.name}? This takes ${POINTS_PER_PAYOUT} points off.\n\n${d.name} has ${pointsWord(balance)} now.`,
      {
        reply_markup: new InlineKeyboard()
          .text(`💵 Yes, I paid $${PAYOUT_DOLLARS}`, `py:${driverId}:${o}`)
          .row()
          .text("« No, go back", o === "n" ? "x" : o === "p" ? cb.driverPage(driverId) : "ptl"),
      },
    );
  }));

  c.callbackQuery(/^py:(\d+):([pln])$/, async (ctx) => {
    const driverId = Number(ctx.match[1]);
    const o = ctx.match[2] as Origin;
    const res = await markPaid(db, driverId, me(ctx).id);
    if (res.kind === "gone") {
      await ctx.answerCallbackQuery();
      return ctx.editMessageText("That driver no longer exists.");
    }
    if (res.kind === "not_enough") {
      // Usually a double tap: the first one already took the points off.
      await ctx.answerCallbackQuery({ text: `Not done: only ${pointsWord(res.balance)} left.`, show_alert: true });
      return ctx.editMessageText(`Nothing changed. They have ${pointsWord(res.balance)}.`, { reply_markup: backKb(driverId, o) });
    }
    await ctx.answerCallbackQuery({ text: "Marked paid ✅" });
    log.info({ driverId, balance: res.balance }, "payout marked");
    await ctx.editMessageText(`✅ Marked $${PAYOUT_DOLLARS} paid to ${res.driver.name}. ${res.driver.name} has ${pointsWord(res.balance)} now.`, {
      reply_markup: backKb(driverId, o),
    });
    try {
      await notify.dm(res.driver, `💵 The owner marked $${PAYOUT_DOLLARS} paid. You have ${pointsWord(res.balance)}.`);
    } catch (err) {
      log.warn({ err, driverId }, "payout message failed");
    }
  });

  return c;
}
