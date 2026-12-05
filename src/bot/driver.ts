import { Composer, InlineKeyboard, type Api } from "grammy";
import type { Db } from "../db/client.js";
import { cantMakeIt, confirmShift } from "../domain/confirm.js";
import type { Logger } from "../logger.js";
import type { Reminders } from "../services/reminders.js";
import { confirmKeyboard } from "../services/reminders.js";
import type { BotContext } from "./context.js";
import { shiftShort } from "./format.js";
import type { Notifier } from "./notify.js";

// Callback data: c:<shift> confirm · x:<shift> can't make it (ask)
//                xy:<shift> can't make it (confirmed) · xn:<shift> keep it

/** Driver buttons on reminders. Mounted behind the "connected" gate. */
export function driverHandlers(db: Db, reminders: Reminders, notify: Notifier, log: Logger) {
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
    await settle(ctx, "🚫 You're off this shift. The owner has been told.");
    await clearOtherButtons(ctx.api, shiftId, ctx.chat!.id, ctx.callbackQuery.message?.message_id);
    log.info({ shiftId, driverId: me.id }, "can't make it");
    await notify.toAdmins(`🚫 ${me.name} can't make ${shiftShort(res.shift)}.\n\nThe shift is now open. See /who.`);
  });

  return c;
}
