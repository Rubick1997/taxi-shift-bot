import { Bot, GrammyError, HttpError } from "grammy";
import { autoRetry } from "@grammyjs/auto-retry";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { drivers } from "../db/schema.js";
import { reachableAdmins, redeemInvite } from "../domain/drivers.js";
import type { Logger } from "../logger.js";
import type { BotContext } from "./context.js";
import { PRIVATE_BOT } from "./format.js";
import { createNotifier } from "./notify.js";
import { OWNER_COMMANDS, OWNER_HELP, ownerHandlers } from "./owner.js";
import { scheduleDriverHandlers, scheduleOwnerHandlers } from "./schedule.js";
import { createServices } from "../services/index.js";
import { driverHandlers } from "./driver.js";
import { opsHandlers } from "./ops.js";
import { editHandlers } from "./edit.js";

export function createBot(token: string, db: Db, log: Logger, zone: string, opts: { allowSimulate?: boolean } = {}) {
  const bot = new Bot<BotContext>(token);
  const notify = createNotifier(bot.api, db, log);
  const services = createServices({ db, notify, zone, log });
  const { weekly, reminders, offers } = services;

  // Honour 429 retry_after and retry transient network errors.
  bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 60 }));

  // Only private chats: the bot is a 1:1 tool for the owner and drivers.
  bot.drop((ctx) => ctx.chat?.type !== "private");

  // Attach the caller's driver row (if connected).
  bot.use(async (ctx, next) => {
    if (ctx.from) {
      const [driver] = await db.select().from(drivers).where(eq(drivers.tgUserId, ctx.from.id));
      ctx.driver = driver?.active ? driver : undefined;
    }
    await next();
  });

  // /start, or /start <code> from a personal invite link.
  bot.command("start", async (ctx) => {
    const code = ctx.match.trim();
    if (code) {
      const res = await redeemInvite(db, code, ctx.from!.id);
      switch (res.kind) {
        case "linked":
          log.info({ driverId: res.driver.id }, "driver connected");
          await ctx.reply(`✅ Hi ${res.driver.name}! You're connected. Your shifts and reminders will come here.`);
          await notify.toAdmins(`🔗 ${res.driver.name} is connected.`);
          return;
        case "expired":
          await ctx.reply("This link has expired. Ask the owner for a new one.");
          await notify.toAdmins(`⌛ ${res.driver.name} tried an expired link. Send a new one with /relink.`);
          return;
        case "other_account":
          await ctx.reply(`This Telegram account is already connected as ${res.driver.name}.`);
          return;
        case "invalid":
          if (!ctx.driver) return ctx.reply("This link isn't valid anymore. Ask the owner for a new one.");
        // A connected driver tapping an old link: just greet them.
      }
    }

    const me = ctx.driver;
    if (!me) return ctx.reply(PRIVATE_BOT);

    const patch: Partial<typeof drivers.$inferInsert> = { blockedAt: null };
    // The bootstrap admin starts as "Owner"; adopt their Telegram first name.
    if (me.isAdmin && me.name === "Owner" && ctx.from?.first_name) patch.name = ctx.from.first_name;
    await db.update(drivers).set(patch).where(eq(drivers.id, me.id));
    const name = patch.name ?? me.name;

    if (me.isAdmin) await ctx.reply(`Hi ${name} 👋 You're set up as the owner.\n\n${OWNER_HELP}`);
    else await ctx.reply(`Hi ${name} 👋 You're connected. Your shifts and reminders will come here.`);
  });

  // Lets anyone find their own numeric Telegram id (owner setup). Reveals nothing else.
  bot.command("id", (ctx) => ctx.reply(`Your Telegram id is ${ctx.from?.id ?? "unknown"}`));

  // Gate: everything below is for connected drivers and the owner only.
  bot.use(async (ctx, next) => {
    if (ctx.driver) return next();
    if (ctx.callbackQuery) return ctx.answerCallbackQuery();
    await ctx.reply(PRIVATE_BOT);
  });

  const owner = bot.filter((ctx) => Boolean(ctx.driver?.isAdmin));
  owner.use(ownerHandlers(db, log, zone));
  owner.use(scheduleOwnerHandlers(db, weekly, log, zone));
  owner.use(editHandlers(db, services, notify, log, zone));
  owner.use(opsHandlers(db, services, log, zone, opts.allowSimulate ?? false));
  bot.use(scheduleDriverHandlers(db, zone));
  bot.use(driverHandlers(db, reminders, offers, notify, log));

  bot.command("help", async (ctx) => {
    if (ctx.driver?.isAdmin) await ctx.reply(OWNER_HELP);
    else await ctx.reply("/myshifts – your shifts this week and next\n\nWhen a new week is published, I'll send you your shifts here.");
  });

  bot.on("callback_query:data", (ctx) => ctx.answerCallbackQuery({ text: "This button has expired." }));
  bot.on("message", (ctx) => ctx.reply("I only understand buttons and commands. Try /help."));

  bot.catch((err) => {
    const e = err.error;
    const update = err.ctx.update.update_id;
    // Re-tapping a button that leaves the message unchanged: harmless.
    if (e instanceof GrammyError && e.description.includes("message is not modified")) return;
    if (e instanceof GrammyError) log.error({ update, desc: e.description }, "telegram API error");
    else if (e instanceof HttpError) log.error({ update, err: e.error }, "telegram network error");
    else log.error({ update, err: e }, "handler error");
  });

  return { bot, services };
}

/** Menu commands: a short list for everyone, the owner list for admins. */
export async function registerCommands(bot: Bot<BotContext>, db: Db) {
  await bot.api.setMyCommands([
    { command: "myshifts", description: "My shifts this week and next" },
    { command: "help", description: "What I can do" },
  ]);
  for (const admin of await reachableAdmins(db)) {
    await bot.api.setMyCommands(OWNER_COMMANDS, { scope: { type: "chat", chat_id: admin.tgUserId! } });
  }
}
