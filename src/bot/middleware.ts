import { GrammyError, HttpError, type Bot, type ErrorHandler } from "grammy";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { drivers } from "../db/schema.js";
import type { Logger } from "../logger.js";
import type { BotContext } from "./context.js";
import { PRIVATE_BOT } from "./format/messages.js";
import { clearPending } from "./prompts.js";
import { MENU } from "./ui/menu.js";

/** Only private chats: the bot is a 1:1 tool for the owner and drivers. */
export function dropNonPrivate(bot: Bot<BotContext>) {
  bot.drop((ctx) => ctx.chat?.type !== "private");
}

/** Attach the caller's driver row (if connected). */
export function attachDriver(bot: Bot<BotContext>, db: Db) {
  bot.use(async (ctx, next) => {
    if (ctx.from) {
      const [driver] = await db.select().from(drivers).where(eq(drivers.tgUserId, ctx.from.id));
      ctx.driver = driver?.active ? driver : undefined;
    }
    await next();
  });
}

/** Gate: everything mounted after this is for connected drivers and the owner only. */
export function gate(bot: Bot<BotContext>) {
  bot.use(async (ctx, next) => {
    if (ctx.driver) return next();
    if (ctx.callbackQuery) return ctx.answerCallbackQuery();
    await ctx.reply(PRIVATE_BOT);
  });
}

/** Tapping a menu button cancels any open question ("what's the name?"). */
export function menuClearsPending(bot: Bot<BotContext>) {
  const menuLabels = new Set<string>(Object.values(MENU));
  bot.on("message:text", async (ctx, next) => {
    if (menuLabels.has(ctx.msg.text) || ctx.msg.text.startsWith("/")) clearPending(ctx.from.id);
    await next();
  });
}

export function handleError(log: Logger): ErrorHandler<BotContext> {
  return (err) => {
    const e = err.error;
    const update = err.ctx.update.update_id;
    // Re-tapping a button that leaves the message unchanged: harmless.
    if (e instanceof GrammyError && e.description.includes("message is not modified")) return;
    if (e instanceof GrammyError) log.error({ update, desc: e.description }, "telegram API error");
    else if (e instanceof HttpError) log.error({ update, err: e.error }, "telegram network error");
    else log.error({ update, err: e }, "handler error");
  };
}
