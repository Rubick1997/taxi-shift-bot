import type { InlineKeyboard } from "grammy";
import type { BotContext } from "../context.js";

/** A screen: message text plus its buttons. */
export type View = { text: string; kb: InlineKeyboard };

export const replyView = (ctx: BotContext, v: View) => ctx.reply(v.text, { reply_markup: v.kb });
export const editView = (ctx: BotContext, v: View) => ctx.editMessageText(v.text, { reply_markup: v.kb });

/** Answer the callback query (no text), then run the handler. */
export const tap =
  <C extends BotContext, R>(fn: (ctx: C) => R | Promise<R>) =>
  async (ctx: C): Promise<R> => {
    await ctx.answerCallbackQuery();
    return fn(ctx);
  };
