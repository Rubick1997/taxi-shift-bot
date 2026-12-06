import { Bot, GrammyError } from "grammy";
import type { Db } from "../db/client.js";
import { reachableAdmins } from "../domain/drivers.js";
import type { Logger } from "../logger.js";
import type { BotContext } from "./context.js";

/** Telegram's "/" menu, the same for everyone. The bottom menu is the main way in. */
export const COMMANDS = [
  { command: "start", description: "Show the menu" },
  { command: "help", description: "How this works" },
];

/** Menu commands: a short list for everyone, set again per chat for admins. */
export async function registerCommands(bot: Bot<BotContext>, db: Db, log: Logger) {
  await bot.api.setMyCommands(COMMANDS);
  for (const admin of await reachableAdmins(db)) {
    try {
      await bot.api.setMyCommands(COMMANDS, { scope: { type: "chat", chat_id: admin.tgUserId! } });
    } catch (e) {
      // "chat not found" until that admin has pressed Start in this bot (e.g. a
      // fresh production bot). Never let it stop the bot from starting.
      const desc = e instanceof GrammyError ? e.description : String(e);
      log.warn({ adminId: admin.id, desc }, "could not set owner menu commands for admin");
    }
  }
}
