import { Composer, InlineKeyboard } from "grammy";
import type { Db } from "../db/client.js";
import type { Driver } from "../db/schema.js";
import { addDriver, getDriver, inviteLink, listDrivers, reissueInvite, removeDriver } from "../domain/drivers.js";
import type { Logger } from "../logger.js";
import type { BotContext } from "./context.js";
import { driverLine, inviteMessage, shortDate } from "./format.js";
import { confirmKeyboard, driverPickerKeyboard } from "./keyboards.js";

/** Admin-only commands and buttons. Mounted behind the admin gate. */
export function ownerHandlers(db: Db, log: Logger, zone: string) {
  const c = new Composer<BotContext>();
  const actor = (ctx: BotContext) => ctx.driver!.id;

  /** Two messages: a note for the owner, then one to forward to the driver. */
  async function sendInvite(ctx: BotContext, driver: Driver, code: string, intro: string) {
    const until = shortDate(driver.inviteExpiresAt!, zone);
    await ctx.reply(`${intro}\n\nForward the next message to ${driver.name}. The link works once, until ${until}.`);
    const bot = ctx.me.username!; // bots always have one; the type is just loose
    const link = inviteLink(bot, code);
    await ctx.reply(inviteMessage(driver.name, bot, code, link), {
      link_preview_options: { is_disabled: true },
      reply_markup: new InlineKeyboard().url("🚕 Connect", link),
    });
  }

  // ------------------------------------------------------------ /adddriver

  c.command("adddriver", async (ctx) => {
    const raw = ctx.match.trim();
    if (!raw) return ctx.reply("Send the driver's name after the command, e.g.\n/adddriver Maria Kim");
    const res = await addDriver(db, raw, actor(ctx));
    if (!res.ok) {
      if (res.reason === "invalid_name") return ctx.reply("That doesn't look like a name (2–40 characters).");
      const ex = res.existing!;
      return ctx.reply(
        ex.active
          ? `There's already a driver called ${ex.name}. To give them a new link, use /relink.`
          : `${ex.name} was removed earlier. To bring them back, use /relink.`,
      );
    }
    log.info({ driverId: res.driver.id }, "driver added");
    await sendInvite(ctx, res.driver, res.code, `✅ Added ${res.driver.name}.`);
  });

  // ------------------------------------------------------------ /relink

  c.command("relink", async (ctx) => {
    const list = await listDrivers(db, { includeInactive: true });
    if (!list.length) return ctx.reply("No drivers yet. Add one with /adddriver Maria Kim");
    await ctx.reply(
      "Who needs a new link? (new phone, lost or expired link, or a removed driver coming back)",
      { reply_markup: driverPickerKeyboard(list, "rl") },
    );
  });

  c.callbackQuery(/^rl:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const d = await getDriver(db, Number(ctx.match[1]));
    if (!d || d.isAdmin) return ctx.editMessageText("That driver no longer exists.");
    if (!d.tgUserId) return issue(ctx, d.id); // nothing to disconnect, no need to ask
    await ctx.editMessageText(
      `New link for ${d.name}?\n\nTheir current Telegram account will be disconnected right away, until they tap the new link.`,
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
    const what = res.before.active ? "New link" : "Brought back";
    await ctx.editMessageText(`🔗 ${what}: ${res.driver.name}.`);
    await sendInvite(ctx, res.driver, res.code, `🔗 ${what} for ${res.driver.name}.`);
  }

  // ------------------------------------------------------------ /drivers

  c.command("drivers", async (ctx) => {
    const everyone = await listDrivers(db, { includeInactive: true });
    const list = everyone.filter((d) => d.active);
    const lines = [`🚕 Drivers (${list.length})`];
    lines.push(...(list.length ? list.map((d, i) => driverLine(d, i, zone)) : ["None yet. Add one with /adddriver Maria Kim"]));
    const removed = everyone.length - list.length;
    if (removed > 0) lines.push("", `${removed} removed (bring back with /relink).`);
    await ctx.reply(lines.join("\n"));
  });

  // ------------------------------------------------------------ /removedriver

  c.command("removedriver", async (ctx) => {
    const list = await listDrivers(db);
    if (!list.length) return ctx.reply("There are no drivers to remove.");
    await ctx.reply("Which driver do you want to remove?", { reply_markup: driverPickerKeyboard(list, "rd") });
  });

  c.callbackQuery(/^rd:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const d = await getDriver(db, Number(ctx.match[1]));
    if (!d || !d.active) return ctx.editMessageText("That driver is already removed.");
    await ctx.editMessageText(
      `Remove ${d.name}?\n\nThey'll stop getting shifts and messages, and their link stops working. History is kept; /relink brings them back.`,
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
    await ctx.editMessageText("Cancelled.");
  });

  return c;
}

export const OWNER_COMMANDS = [
  { command: "who", description: "Who's on today and tomorrow" },
  { command: "week", description: "This week's schedule (/week next)" },
  { command: "generate", description: "Build next week's draft now" },
  { command: "publish", description: "Publish next week" },
  { command: "assign", description: "Put a driver on a shift" },
  { command: "unassign", description: "Take a driver off a shift" },
  { command: "offer", description: "Offer an open shift to drivers" },
  { command: "vehicle", description: "Change a shift's car" },
  { command: "rotation", description: "Set drivers' rotation lines" },
  { command: "drivers", description: "List drivers" },
  { command: "adddriver", description: "Add a driver: /adddriver Maria Kim" },
  { command: "relink", description: "New link for a driver" },
  { command: "removedriver", description: "Remove a driver" },
  { command: "help", description: "What I can do" },
];

export const OWNER_HELP =
  "Schedule:\n" +
  "/who – today and tomorrow: who's on, who confirmed\n" +
  "/week – this week's schedule, /week next – next week\n" +
  "/rotation – put drivers on rotation lines L1–L9\n" +
  "/generate – build next week's draft now (otherwise Thursday at noon)\n" +
  "/publish – publish next week; every driver gets their shifts\n" +
  "/assign – put a driver on a shift (or change who drives)\n" +
  "/unassign – take a driver off a shift\n" +
  "/offer – offer an open shift; first driver to tap gets it\n" +
  "/vehicle – change a shift's car\n\n" +
  "Drivers:\n" +
  "/adddriver Maria Kim – add a driver and get their personal link\n" +
  "/drivers – who's connected\n" +
  "/relink – new link (new phone, expired link, or bring someone back)\n" +
  "/removedriver – remove a driver";
