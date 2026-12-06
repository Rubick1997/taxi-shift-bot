import { eq } from "drizzle-orm";
import type { Bot } from "grammy";
import type { Db } from "../../db/client.js";
import { drivers } from "../../db/schema.js";
import { redeemInvite } from "../../domain/drivers.js";
import type { Logger } from "../../logger.js";
import type { BotContext } from "../context.js";
import { PRIVATE_BOT } from "../format/messages.js";
import type { Notifier } from "../notify.js";
import { DRIVER_HELP, MENU, OWNER_HELP, driverMenu, ownerMenu } from "../ui/menu.js";

/** /start, or /start <code> from a personal invite link. */
export function startHandler(bot: Bot<BotContext>, db: Db, notify: Notifier, log: Logger) {
  bot.command("start", async (ctx) => {
    const code = ctx.match.trim();
    if (code) {
      const res = await redeemInvite(db, code, ctx.from!.id);
      switch (res.kind) {
        case "linked":
          log.info({ driverId: res.driver.id }, "driver connected");
          await ctx.reply(
            `✅ Hi ${res.driver.name}! You're connected.\n\nYour shifts and reminders will come here.\n\n${DRIVER_HELP}`,
            { reply_markup: driverMenu() },
          );
          await notify.toAdmins(`🔗 ${res.driver.name} is connected.`);
          return;
        case "expired":
          await ctx.reply("This link has expired. Ask the owner for a new one.");
          await notify.toAdmins(`⌛ ${res.driver.name} tried an expired link. Open 👥 Drivers → 🔗 Send a new link.`);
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

    if (me.isAdmin) await ctx.reply(`Hi ${name} 👋\n\n${OWNER_HELP}`, { reply_markup: ownerMenu() });
    else await ctx.reply(`Hi ${name} 👋 You're connected.\n\n${DRIVER_HELP}`, { reply_markup: driverMenu() });
  });
}

/** Lets anyone find their own numeric Telegram id (owner setup). Reveals nothing else. */
export function idHandler(bot: Bot<BotContext>) {
  bot.command("id", (ctx) => ctx.reply(`Your Telegram id is ${ctx.from?.id ?? "unknown"}`));
}

export const help = async (ctx: BotContext) => {
  if (ctx.driver?.isAdmin) await ctx.reply(OWNER_HELP, { reply_markup: ownerMenu() });
  else await ctx.reply(DRIVER_HELP, { reply_markup: driverMenu() });
};

export function helpHandler(bot: Bot<BotContext>) {
  bot.command("help", help);
  bot.hears(MENU.help, help);
}
