import { Composer, InlineKeyboard } from "grammy";
import type { Db } from "../db/client.js";
import type { Driver } from "../db/schema.js";
import { addDriver, getDriver, inviteLink, listDrivers, reissueInvite, removeDriver } from "../domain/drivers.js";
import type { Logger } from "../logger.js";
import type { BotContext } from "./context.js";
import { driverLine, inviteMessage, shortDate } from "./format.js";
import { confirmKeyboard, driverPickerKeyboard } from "./keyboards.js";
import { MENU } from "./menu.js";
import { ask, clearPending } from "./prompts.js";

// Drivers screen callback data:
//   da  add a driver (asks for the name)   dl  new link (pick)    dr  remove (pick)
//   rl:<d> / ry:<d>  new link (ask/confirmed)   rd:<d> / rc:<d>  remove (ask/confirmed)
//   rv0 rotation lines (new message)       dh  history (pick)     x   cancel

export const driversKeyboard = () =>
  new InlineKeyboard()
    .text("➕ Add a driver", "da")
    .row()
    .text("🔗 Send a new link", "dl")
    .text("🗑 Remove a driver", "dr")
    .row()
    .text("🔁 Rotation lines", "rv0")
    .text("📜 History", "dh");

/** Admin-only driver management. Mounted behind the admin gate. */
export function ownerHandlers(db: Db, log: Logger, zone: string) {
  const c = new Composer<BotContext>();
  const actor = (ctx: BotContext) => ctx.driver!.id;

  /** Two messages: a note for the owner, then one to forward to the driver. */
  async function sendInvite(ctx: BotContext, driver: Driver, code: string, intro: string) {
    const until = shortDate(driver.inviteExpiresAt!, zone);
    const bot = ctx.me.username!; // bots always have one; the type is just loose
    const link = inviteLink(bot, code);
    await ctx.reply(
      `${intro}\n\n👇 Forward the next message to ${driver.name}: press and hold it, then tap Forward. The link works once, until ${until}.`,
    );
    await ctx.reply(inviteMessage(driver.name, bot, code, link), {
      link_preview_options: { is_disabled: true },
      reply_markup: new InlineKeyboard().url("🚕 Connect", link),
    });
  }

  // ------------------------------------------------------------ list

  async function driversText() {
    const everyone = await listDrivers(db, { includeInactive: true });
    const list = everyone.filter((d) => d.active);
    const lines = [`👥 Drivers (${list.length})`, ""];
    lines.push(...(list.length ? list.map((d, i) => driverLine(d, i, zone)) : ["No drivers yet. Tap ➕ Add a driver."]));
    const removed = everyone.length - list.length;
    if (removed > 0) lines.push("", `${removed} removed. "Send a new link" brings someone back.`);
    return lines.join("\n");
  }

  const showDrivers = async (ctx: BotContext) => {
    await ctx.reply(await driversText(), { reply_markup: driversKeyboard() });
  };
  c.command("drivers", showDrivers);
  c.hears(MENU.drivers, showDrivers);

  // ------------------------------------------------------------ add

  const askName = (ctx: BotContext, again = false) =>
    ask(
      ctx,
      { kind: "add_driver_name" },
      again
        ? "That doesn't look like a name. Please type just the driver's name, e.g. Maria Kim."
        : "➕ What's the new driver's name?\nJust type it the way you'd say it, e.g. Maria Kim.",
      "Driver's name",
    );

  c.callbackQuery("da", async (ctx) => {
    await ctx.answerCallbackQuery();
    await askName(ctx);
  });

  // /adddriver still works on its own or with the name after it.
  c.command("adddriver", async (ctx) => {
    const raw = ctx.match.trim();
    if (!raw) return askName(ctx);
    await addWithName(ctx, raw);
  });

  /** Called by /adddriver <name> and by the answer to "what's the name?". */
  async function addWithName(ctx: BotContext, raw: string) {
    clearPending(ctx.from!.id);
    const res = await addDriver(db, raw, actor(ctx));
    if (!res.ok) {
      if (res.reason === "invalid_name") return askName(ctx, true);
      const ex = res.existing!;
      await ctx.reply(
        ex.active
          ? `There's already a driver called ${ex.name}. If they need a new link, tap below.`
          : `${ex.name} was removed earlier. Tap below to bring them back.`,
        { reply_markup: new InlineKeyboard().text(`🔗 New link for ${ex.name}`, `rl:${ex.id}`) },
      );
      return;
    }
    log.info({ driverId: res.driver.id }, "driver added");
    await sendInvite(ctx, res.driver, res.code, `✅ Added ${res.driver.name}.`);
  }

  // ------------------------------------------------------------ new link

  const pickForLink = async (ctx: BotContext) => {
    const list = await listDrivers(db, { includeInactive: true });
    if (!list.length) return void (await ctx.reply("No drivers yet. Tap ➕ Add a driver."));
    await ctx.reply("🔗 Who needs a new link? (new phone, lost or expired link, or someone coming back)", {
      reply_markup: driverPickerKeyboard(list, "rl"),
    });
  };
  c.command("relink", pickForLink);
  c.callbackQuery("dl", async (ctx) => {
    await ctx.answerCallbackQuery();
    await pickForLink(ctx);
  });

  c.callbackQuery(/^rl:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const d = await getDriver(db, Number(ctx.match[1]));
    if (!d || d.isAdmin) return ctx.editMessageText("That driver no longer exists.");
    if (!d.tgUserId) return issue(ctx, d.id); // nothing to disconnect, no need to ask
    await ctx.editMessageText(
      `New link for ${d.name}?\n\nTheir current phone is disconnected right away, until they tap the new link.`,
      { reply_markup: confirmKeyboard("🔗 Yes, new link", `ry:${d.id}`) },
    );
  });

  c.callbackQuery(/^ry:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await issue(ctx, Number(ctx.match[1]));
  });

  async function issue(ctx: BotContext, driverId: number) {
    const res = await reissueInvite(db, driverId, actor(ctx));
    if (!res) return ctx.editMessageText("That driver no longer exists.");
    log.info({ driverId }, "invite reissued");
    const what = res.before.active ? "New link" : "Welcome back";
    await ctx.editMessageText(`🔗 ${what}: ${res.driver.name}.`);
    await sendInvite(ctx, res.driver, res.code, `🔗 ${what} for ${res.driver.name}.`);
  }

  // ------------------------------------------------------------ remove

  const pickForRemove = async (ctx: BotContext) => {
    const list = await listDrivers(db);
    if (!list.length) return void (await ctx.reply("There are no drivers to remove."));
    await ctx.reply("🗑 Which driver do you want to remove?", { reply_markup: driverPickerKeyboard(list, "rd") });
  };
  c.command("removedriver", pickForRemove);
  c.callbackQuery("dr", async (ctx) => {
    await ctx.answerCallbackQuery();
    await pickForRemove(ctx);
  });

  c.callbackQuery(/^rd:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const d = await getDriver(db, Number(ctx.match[1]));
    if (!d || !d.active) return ctx.editMessageText("That driver is already removed.");
    await ctx.editMessageText(
      `Remove ${d.name}?\n\nThey'll stop getting shifts and messages, and their link stops working. Their history is kept, and "Send a new link" brings them back.`,
      { reply_markup: confirmKeyboard("🗑 Yes, remove", `rc:${d.id}`) },
    );
  });

  c.callbackQuery(/^rc:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const res = await removeDriver(db, Number(ctx.match[1]), actor(ctx));
    if (!res) return ctx.editMessageText("That driver is already removed.");
    log.info({ driverId: res.driver.id }, "driver removed");
    await ctx.editMessageText(`🗑 Removed ${res.before.name}.`);
  });

  c.callbackQuery("x", async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.editMessageText("OK, nothing changed.");
  });

  return { composer: c, addWithName };
}

/** Telegram's "/" menu for the owner. The bottom menu is the main way in. */
export const OWNER_COMMANDS = [
  { command: "start", description: "Show the menu" },
  { command: "help", description: "How this works" },
];
