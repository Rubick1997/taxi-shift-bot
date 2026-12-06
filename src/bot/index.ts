import { Bot } from "grammy";
import { autoRetry } from "@grammyjs/auto-retry";
import type { Db } from "../db/client.js";
import type { Logger } from "../logger.js";
import { createServices } from "../services/index.js";
import type { BotContext } from "./context.js";
import { driverProfileHandlers } from "./handlers/driver-profile.js";
import { driverHandlers } from "./handlers/driver-buttons.js";
import { ownerHandlers, pendingAnswers } from "./handlers/drivers.js";
import { historyHandlers } from "./handlers/history.js";
import { scheduleDriverHandlers } from "./handlers/my-shifts.js";
import { opsHandlers } from "./handlers/ops.js";
import { pointsHandlers } from "./handlers/points.js";
import { regularHandlers } from "./handlers/regular.js";
import { scheduleOwnerHandlers } from "./handlers/schedule.js";
import { editHandlers } from "./handlers/shift-editor.js";
import { helpHandler, idHandler, startHandler } from "./handlers/start.js";
import { attachDriver, dropNonPrivate, gate, handleError, menuClearsPending } from "./middleware.js";
import { createNotifier } from "./notify.js";
import { driverMenu, ownerMenu } from "./ui/menu.js";

export { registerCommands } from "./commands.js";

export function createBot(token: string, db: Db, log: Logger, zone: string, opts: { allowSimulate?: boolean } = {}) {
  // Mount order is load-bearing (first match wins):
  //  1. drop non-private chats
  //  2. attach driver
  //  3. /start
  //  4. /id
  //  5. gate (strangers stop here)
  //  6. menu tap clears pending question
  //  7. owner: drivers, driver-profile, schedule, regular, points, shift-editor, history, ops
  //  8. bot: my-shifts (driver), driver buttons
  //  9. owner: pending answers ("what's the name?")
  // 10. /help + help button
  // 11. stale-button fallback (callback_query:data)
  // 12. message fallback
  const bot = new Bot<BotContext>(token);
  const notify = createNotifier(bot.api, db, log);
  const services = createServices({ db, notify, zone, log });
  const { weekly, reminders, offers, points } = services;

  // Honour 429 retry_after and retry transient network errors.
  bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 60 }));

  dropNonPrivate(bot);
  attachDriver(bot, db);
  startHandler(bot, db, notify, log);
  idHandler(bot);
  gate(bot);
  menuClearsPending(bot);

  const owner = bot.filter((ctx) => Boolean(ctx.driver?.isAdmin));
  const drivers = ownerHandlers(db, log, zone);
  owner.use(drivers.composer);
  owner.use(driverProfileHandlers(db, services, log, zone));
  owner.use(scheduleOwnerHandlers(db, weekly, log, zone));
  owner.use(regularHandlers(db, log, zone));
  owner.use(pointsHandlers(db, notify, log));
  owner.use(editHandlers(db, services, notify, log, zone));
  owner.use(historyHandlers(db, log, zone));
  owner.use(opsHandlers(db, services, log, zone, opts.allowSimulate ?? false));
  bot.use(scheduleDriverHandlers(db, zone));
  bot.use(driverHandlers(db, reminders, offers, points, notify, log));

  owner.use(pendingAnswers(drivers.addWithName));

  helpHandler(bot);

  bot.on("callback_query:data", (ctx) => ctx.answerCallbackQuery({ text: "This button is out of date. Use the menu below." }));
  bot.on("message", async (ctx) => {
    const menu = ctx.driver?.isAdmin ? ownerMenu() : driverMenu();
    await ctx.reply("Please use the buttons at the bottom of the chat. 👇", { reply_markup: menu });
  });

  bot.catch(handleError(log));

  return { bot, services };
}
