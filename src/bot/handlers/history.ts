import { Composer, InputFile } from "grammy";
import type { Db } from "../../db/client.js";
import type { Driver } from "../../db/schema.js";
import { getDriver, listDrivers } from "../../domain/drivers.js";
import { driverHistory, driverNames } from "../../domain/history.js";
import { buildExport } from "../../services/export.js";
import type { Logger } from "../../logger.js";
import type { BotContext } from "../context.js";
import { historyText } from "../format/history.js";
import { driverPickerKeyboard } from "../ui/keyboards.js";

// Callback data: dh  pick a driver for history · hd:<d>  show history · ex  download data

/** A driver's last 30 days as message text, cut to fit one Telegram message. */
export async function historyMessage(db: Db, driver: Pick<Driver, "id" | "name">, zone: string): Promise<string> {
  const h = await driverHistory(db, driver.id, zone);
  return historyText(driver.name, h.shifts, h.events, await driverNames(db), zone).slice(0, 4000);
}

/** Owner: history and data download. Mounted behind the admin gate. */
export function historyHandlers(db: Db, log: Logger, zone: string) {
  const c = new Composer<BotContext>();

  const pick = async (ctx: BotContext) => {
    const list = await listDrivers(db, { includeInactive: true });
    if (!list.length) return void (await ctx.reply("No drivers yet."));
    await ctx.reply("📜 Whose history?", { reply_markup: driverPickerKeyboard(list, "hd") });
  };

  c.callbackQuery("dh", async (ctx) => {
    await ctx.answerCallbackQuery();
    await pick(ctx);
  });

  // /history, or /history Maria for a shortcut.
  c.command("history", async (ctx) => {
    const q = ctx.match.trim().toLowerCase();
    if (q) {
      const match = (await listDrivers(db, { includeInactive: true })).filter((d) => d.name.toLowerCase().includes(q));
      if (match.length === 1) return show(ctx, match[0]!.id, false);
    }
    await pick(ctx);
  });

  c.callbackQuery(/^hd:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await show(ctx, Number(ctx.match[1]), true);
  });

  async function show(ctx: BotContext, driverId: number, edit: boolean) {
    const d = await getDriver(db, driverId);
    if (!d) return void (await ctx.reply("That driver no longer exists."));
    const text = await historyMessage(db, d, zone);
    if (edit) await ctx.editMessageText(text);
    else await ctx.reply(text);
  }

  // ------------------------------------------------------------ download

  const download = async (ctx: BotContext) => {
    const files = await buildExport(db, zone);
    for (const [i, f] of files.entries()) {
      await ctx.replyWithDocument(new InputFile(Buffer.from(f.data, "utf8"), f.name), {
        caption:
          i === 0
            ? "📤 Your data. Open these files in Excel, Google Sheets or Numbers.\n\nshifts: every shift, who drove it and in which car.\nhistory: everything that happened, in plain words."
            : undefined,
      });
    }
    log.info({ files: files.map((f) => `${f.name}:${f.rows}`) }, "export downloaded");
  };
  c.command("export", download);
  c.callbackQuery("ex", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "Preparing your files…" });
    await download(ctx);
  });

  return c;
}
