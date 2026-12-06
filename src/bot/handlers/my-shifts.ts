import { Composer } from "grammy";
import type { Db } from "../../db/client.js";
import { balanceOf } from "../../domain/points.js";
import { driverShifts, stateOf, weekShifts, type ShiftRow } from "../../domain/schedule.js";
import { me, type BotContext } from "../context.js";
import { clock, plusDays } from "../dates.js";
import { PAYOUT_RULE } from "../format/driver.js";
import { driverWeek } from "../format/schedule.js";
import { dayLabel } from "../format/shift.js";
import { cantMakeConfirmKeyboard, cantMakeKeyboard } from "../ui/keyboards.js";
import { MENU } from "../ui/menu.js";
import { tap } from "../ui/view.js";

// Drivers: mx:<shift> can't make it (ask)  mxn  keep it, back to My shifts
//          ("Yes" is xy:<shift>, handled in driver-buttons.ts)

/** Drivers: their shifts this week and next (published only). */
export function scheduleDriverHandlers(db: Db, zone: string) {
  const c = new Composer<BotContext>();

  async function myShiftsView(driverId: number) {
    const now = new Date();
    const { thisWeek, nextWeek } = clock(zone);
    const weeks = [thisWeek(), nextWeek()];
    const parts: string[] = [];
    const rows: ShiftRow[] = [];
    for (const w of weeks) {
      if (stateOf(await weekShifts(db, w, zone)) !== "published") {
        parts.push(`📅 Week of ${dayLabel(w)}: not ready yet. I'll send it when it's published.`);
        continue;
      }
      const end = plusDays(w, 6);
      const mine = await driverShifts(db, driverId, w, end);
      rows.push(...mine);
      parts.push(driverWeek(mine, w));
    }
    parts.push(`⭐ Your points: ${await balanceOf(db, driverId)} · ${PAYOUT_RULE}`);
    const kb = cantMakeKeyboard(rows, now);
    if (kb) parts.push("Can't work one of these? Tap it below and the owner will be told.");
    return { text: parts.join("\n\n"), kb };
  }

  const myShifts = async (ctx: BotContext) => {
    const v = await myShiftsView(me(ctx).id);
    await ctx.reply(v.text, { reply_markup: v.kb });
  };
  c.command("myshifts", myShifts);
  c.hears(MENU.myShifts, myShifts);

  // Ask first: an accidental tap would free the shift.
  c.callbackQuery(
    /^mx:(\d+)$/,
    tap(async (ctx) => {
      const id = ctx.match[1];
      await ctx.editMessageReplyMarkup({
        reply_markup: cantMakeConfirmKeyboard(Number(id), "mxn"),
      });
    }),
  );

  // Changed their mind: back to the full list (refreshed).
  c.callbackQuery(
    "mxn",
    tap(async (ctx) => {
      const v = await myShiftsView(me(ctx).id);
      await ctx.editMessageText(v.text, { reply_markup: v.kb }).catch(() => {}); // unchanged
    }),
  );

  return c;
}
