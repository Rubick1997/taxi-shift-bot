import { Composer, InlineKeyboard, type Api } from "grammy";
import type { Db } from "../db/client.js";
import { cantMakeIt, confirmShift } from "../domain/confirm.js";
import type { Logger } from "../logger.js";
import type { Reminders } from "../services/reminders.js";
import type { Offers } from "../services/offers.js";
import type { PointsService } from "../services/points.js";
import { takeOffer } from "../domain/offers.js";
import { REASON_TEXT_YOU } from "../domain/eligibility.js";
import { confirmKeyboard } from "../services/reminders.js";
import type { BotContext } from "./context.js";
import { shiftFull, shiftShort } from "./format.js";
import type { Notifier } from "./notify.js";

// Callback data: c:<shift> confirm · x:<shift> can't make it (ask)
//                xy:<shift> can't make it (confirmed) · xn:<shift> keep it
//                t:<offer> take an open shift

/** Driver buttons on reminders. Mounted behind the "connected" gate. */
export function driverHandlers(db: Db, reminders: Reminders, offers: Offers, points: PointsService, notify: Notifier, log: Logger) {
  const c = new Composer<BotContext>();

  /** Append a result line to the tapped message and drop its buttons. */
  async function settle(ctx: BotContext, line: string) {
    const text = ctx.callbackQuery?.message?.text;
    if (text) await ctx.editMessageText(`${text}\n\n${line}`);
    else await ctx.editMessageReplyMarkup();
  }

  /** Remove buttons from the shift's other reminder (e.g. the 9pm re-ping). */
  async function clearOtherButtons(api: Api, shiftId: number, chatId: number, except?: number) {
    for (const m of await reminders.reminderMessages(shiftId)) {
      if (!m.tgMessageId || m.tgMessageId === except) continue;
      await api.editMessageReplyMarkup(chatId, m.tgMessageId).catch(() => {}); // already gone or unchanged
    }
  }

  c.callbackQuery(/^c:(\d+)$/, async (ctx) => {
    const shiftId = Number(ctx.match[1]);
    const res = await confirmShift(db, shiftId, ctx.driver!.id);
    switch (res.kind) {
      case "confirmed":
      case "already":
        await ctx.answerCallbackQuery({ text: "Confirmed ✅" });
        await settle(ctx, "✅ Confirmed. See you there!");
        await clearOtherButtons(ctx.api, shiftId, ctx.chat!.id, ctx.callbackQuery.message?.message_id);
        if (res.kind === "confirmed") log.info({ shiftId, driverId: ctx.driver!.id }, "shift confirmed");
        return;
      case "over":
        await ctx.answerCallbackQuery({ text: "That shift is over." });
        return ctx.editMessageReplyMarkup();
      case "not_yours":
        await ctx.answerCallbackQuery({ text: "This shift isn't yours anymore." });
        return settle(ctx, "ℹ️ This shift isn't yours anymore.");
    }
  });

  // Can't make it: ask first, an accidental tap would free the shift.
  c.callbackQuery(/^x:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const id = ctx.match[1];
    await ctx.editMessageReplyMarkup({
      reply_markup: new InlineKeyboard().text("🚫 Yes, I can't make it", `xy:${id}`).row().text("« No, keep it", `xn:${id}`),
    });
  });

  c.callbackQuery(/^xn:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.editMessageReplyMarkup({ reply_markup: confirmKeyboard(Number(ctx.match[1])) });
  });

  c.callbackQuery(/^xy:(\d+)$/, async (ctx) => {
    const shiftId = Number(ctx.match[1]);
    const me = ctx.driver!;
    const res = await cantMakeIt(db, shiftId, me.id);
    if (res.kind === "started") {
      await ctx.answerCallbackQuery({ text: "Your shift has already started. Please call the owner.", show_alert: true });
      return ctx.editMessageReplyMarkup();
    }
    if (res.kind === "not_yours") {
      await ctx.answerCallbackQuery({ text: "This shift isn't yours anymore." });
      return settle(ctx, "ℹ️ This shift isn't yours anymore.");
    }
    await ctx.answerCallbackQuery({ text: "OK, the owner has been told." });
    await settle(ctx, `🚫 You're off ${shiftShort(res.shift)}. The owner has been told.`);
    await clearOtherButtons(ctx.api, shiftId, ctx.chat!.id, ctx.callbackQuery.message?.message_id);
    log.info({ shiftId, driverId: me.id }, "can't make it");
    await points.announce(res.points);
    // Offer it to everyone who can take it, then tell the owner what happened.
    const offer = await offers.broadcast(shiftId, null);
    const summary =
      offer.kind === "not_open"
        ? "The shift is now open."
        : offers.broadcastSummary(offer.shift, offer.sent, offer.eligible.length);
    await notify.toAdmins(`🚫 ${me.name} can't make ${shiftShort(res.shift)}.\n\n${summary}`);
  });

  // 🙋 Take shift: first tap wins.
  c.callbackQuery(/^t:(\d+)$/, async (ctx) => {
    const me = ctx.driver!;
    const res = await takeOffer(db, Number(ctx.match[1]), me.id);
    switch (res.kind) {
      case "taken":
        await ctx.answerCallbackQuery({ text: "It's yours! ✅" });
        await ctx.editMessageText(`✅ It's yours: ${shiftFull(res.shift)}\n\nYou're confirmed for it.`);
        await offers.closeMessages(res.shift, me, ctx.callbackQuery.message?.message_id);
        await notify.toAdmins(`🙋 ${me.name} took ${shiftShort(res.shift)}. It's covered and confirmed.`);
        log.info({ shiftId: res.shift.id, driverId: me.id }, "offer taken");
        await points.announce(res.points);
        return;
      case "already_filled": {
        const by = res.by ? `${res.by} already took it.` : "It's already filled.";
        await ctx.answerCallbackQuery({ text: `Sorry, ${by}` });
        const text = ctx.callbackQuery.message?.text?.split("\n")[0] ?? "🆓 Open shift";
        return ctx.editMessageText(`${text}\n\nFilled${res.by ? ` by ${res.by}` : ""}.`);
      }
      case "not_eligible":
        return ctx.answerCallbackQuery({
          text: `You can't take this one: you ${res.reasons.map((r) => REASON_TEXT_YOU[r]).join("; ")}.`,
          show_alert: true,
        });
      case "started":
        await ctx.answerCallbackQuery({ text: "This shift has already started." });
        return ctx.editMessageReplyMarkup();
      case "gone":
        await ctx.answerCallbackQuery({ text: "This offer is no longer available." });
        return ctx.editMessageReplyMarkup();
    }
  });

  return c;
}
