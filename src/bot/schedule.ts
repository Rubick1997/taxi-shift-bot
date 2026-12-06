import { Composer, InlineKeyboard } from "grammy";
import { DateTime } from "luxon";
import type { Db } from "../db/client.js";
import { getDriver } from "../domain/drivers.js";
import { LINES, describeLine } from "../domain/rota.js";
import {
  driverShifts,
  generateWeek,
  nextWeekStart,
  rotationFor,
  setRotationLine,
  stateOf,
  weekShifts,
  type ShiftRow,
} from "../domain/schedule.js";
import { weekStartOf } from "../domain/time.js";
import type { Logger } from "../logger.js";
import type { Weekly } from "../services/weekly.js";
import type { BotContext } from "./context.js";
import { SHIFT_NAME, dayLabel, driverWeek } from "./format.js";
import { MENU } from "./menu.js";

// Callback data (≤ 64 bytes):
//   wk:<week>     show a week               g:<week>     build / rebuild from the rotation
//   gr:<week>     rebuild? (ask)            p:<week>     publish
//   pp:<week>     publish despite gaps      pb:<week>    back to the week
//   rv0           rotation (new message)    rv           rotation (same message)
//   ro:<d>        pick a line for driver    rs:<d>:<n|->  set line n (0..8) or none
// Drivers: mx:<shift> can't make it (ask)  mxn  keep it, back to My shifts
//          ("Yes" is xy:<shift>, handled in driver.ts)

const isWeek = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
const plusWeeks = (week: string, n: number) => DateTime.fromISO(week).plus({ weeks: n }).toISODate()!;

/** Owner: weekly schedule. Mounted behind the admin gate. */
export function scheduleOwnerHandlers(db: Db, weekly: Weekly, log: Logger, zone: string) {
  const c = new Composer<BotContext>();
  const thisWeek = () => weekStartOf(new Date(), zone);
  const nextWeek = () => nextWeekStart(new Date(), zone);

  // ------------------------------------------------------------ week screen

  async function weekView(week: string) {
    const { text, state, rows } = await weekly.grid(week);
    const isPast = week < thisWeek();
    const kb = new InlineKeyboard()
      .text("◀ Previous", `wk:${plusWeeks(week, -1)}`)
      .text(week === thisWeek() ? "· This week ·" : "This week", `wk:${thisWeek()}`)
      .text("Next ▶", `wk:${plusWeeks(week, 1)}`)
      .row();
    let hint = "";
    if (state === "none" && !isPast) {
      kb.text("🛠 Build it from the rotation", `g:${week}`).row();
      hint = week === nextWeek() ? "\n\nIt's built automatically on Thursday at noon, or tap 🛠 now." : "";
    }
    if (state === "draft") {
      kb.text("✅ Publish", `p:${week}`).text("✏️ Edit", `ed:${week}`).row();
      kb.text("🔄 Rebuild from the rotation", `gr:${week}`).row();
      const empty = rows.filter((r) => r.driverId === null).length;
      hint = empty
        ? `\n\nDrivers don't see this yet. Fill the gaps with ✏️ Edit, then tap ✅ Publish.`
        : "\n\nDrivers don't see this yet. Tap ✅ Publish when it looks right.";
    }
    kb.text("🔁 Rotation lines", "rv0");
    return { text: text + hint, kb };
  }

  const showWeek = async (ctx: BotContext, week: string) => {
    const v = await weekView(week);
    await ctx.reply(v.text, { reply_markup: v.kb });
  };

  c.hears(MENU.schedule, (ctx) => showWeek(ctx, thisWeek()));
  c.command("week", (ctx) => showWeek(ctx, ctx.match.trim().toLowerCase() === "next" ? nextWeek() : thisWeek()));
  c.command("publish", (ctx) => showWeek(ctx, nextWeek()));
  c.command("generate", (ctx) => showWeek(ctx, nextWeek()));

  c.callbackQuery(/^wk:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!isWeek(ctx.match[1]!)) return;
    const v = await weekView(ctx.match[1]!);
    await ctx.editMessageText(v.text, { reply_markup: v.kb });
  });

  // ------------------------------------------------------------ build / rebuild

  c.callbackQuery(/^gr:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const week = ctx.match[1]!;
    if (!isWeek(week)) return;
    await ctx.editMessageText(
      `Rebuild the week of ${dayLabel(week)} from the rotation lines?\n\nAny changes you made to this draft will be lost.`,
      { reply_markup: new InlineKeyboard().text("🔄 Yes, rebuild", `g:${week}`).row().text("« Back", `wk:${week}`) },
    );
  });

  c.callbackQuery(/^g:(.+)$/, async (ctx) => {
    const week = ctx.match[1]!;
    if (!isWeek(week)) return ctx.answerCallbackQuery();
    const res = await generateWeek(db, week, zone, { replaceDraft: true, actorId: ctx.driver!.id });
    if (res.kind === "published") {
      await ctx.answerCallbackQuery({ text: "That week is already published.", show_alert: true });
    } else {
      await ctx.answerCallbackQuery({ text: "Built ✅" });
      if (res.kind === "created") log.info({ week, ...res }, "week built by owner");
      // The Thursday preview isn't needed any more for this week.
      await weekly.once(`preview:${week}`, async () => {});
    }
    const v = await weekView(week);
    await ctx.editMessageText(v.text, { reply_markup: v.kb });
  });

  // ------------------------------------------------------------ publish

  c.callbackQuery(/^p:(.+)$/, async (ctx) => {
    const week = ctx.match[1]!;
    if (!isWeek(week)) return ctx.answerCallbackQuery();
    const rows = await weekShifts(db, week, zone);
    if (stateOf(rows) !== "draft") {
      await ctx.answerCallbackQuery({ text: "Already published." });
      return ctx.editMessageReplyMarkup();
    }
    const empty = rows.filter((r) => r.driverId === null).length;
    if (empty > 0) {
      // Published weeks are locked, so make an incomplete publish a deliberate choice.
      await ctx.answerCallbackQuery();
      return ctx.editMessageReplyMarkup({
        reply_markup: new InlineKeyboard()
          .text(`✏️ Fill the ${empty} empty shift(s) first`, `ed:${week}`)
          .row()
          .text(`⚠️ Publish anyway, ${empty} empty`, `pp:${week}`)
          .row()
          .text("« Back", `pb:${week}`),
      });
    }
    await doPublish(ctx, week);
  });

  c.callbackQuery(/^pp:(.+)$/, async (ctx) => {
    const week = ctx.match[1]!;
    if (!isWeek(week)) return ctx.answerCallbackQuery();
    if (stateOf(await weekShifts(db, week, zone)) !== "draft") {
      await ctx.answerCallbackQuery({ text: "Already published." });
      return ctx.editMessageReplyMarkup();
    }
    await doPublish(ctx, week);
  });

  c.callbackQuery(/^pb:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const v = await weekView(ctx.match[1]!);
    await ctx.editMessageText(v.text, { reply_markup: v.kb });
  });

  async function doPublish(ctx: BotContext, week: string) {
    await ctx.answerCallbackQuery({ text: "Publishing…" });
    await ctx.editMessageReplyMarkup(); // remove the buttons so they can't be tapped twice
    await weekly.publish(week, ctx.driver!.id);
  }

  // ------------------------------------------------------------ rotation

  /** Lines are shown for next week, the one being planned. */
  async function rotationView() {
    const week = nextWeek();
    const list = await rotationFor(db, week);
    const state = stateOf(await weekShifts(db, week, zone));
    const status =
      state === "published"
        ? `⚠️ Next week is already published, so changes here show up from the week of ${dayLabel(plusWeeks(week, 1))}.`
        : state === "draft"
          ? "📝 Next week is a draft. After changing lines, open 📅 Schedule and tap 🔄 Rebuild."
          : "Next week isn't built yet. It will use these lines.";
    const byLine = new Map(list.filter((x) => x.line !== null).map((x) => [x.line!, x.driver.name]));
    const lines = [
      `🔁 Rotation for the week of ${dayLabel(week)}`,
      "Each line is a set of shifts. Every week, each driver moves to the next line, so the work is shared fairly.",
      "",
      ...Array.from({ length: LINES }, (_, l) => `Line ${l + 1}: ${byLine.get(l) ?? "nobody"}\n      ${describeLine(l)}`),
    ];
    const off = list.filter((x) => x.line === null).map((x) => x.driver.name);
    if (off.length) lines.push("", `Not in the rotation: ${off.join(", ")}`);
    lines.push("", status, "", "Tap a driver to choose their line:");
    const kb = new InlineKeyboard();
    list.forEach((x, i) => {
      kb.text(`${x.driver.name}${x.line === null ? "" : ` · line ${x.line + 1}`}`, `ro:${x.driver.id}`);
      if (i % 2 === 1) kb.row();
    });
    return { text: lines.join("\n"), kb, empty: list.length === 0 };
  }

  const showRotation = async (ctx: BotContext) => {
    const v = await rotationView();
    if (v.empty) return void (await ctx.reply("No drivers yet. Open 👥 Drivers and tap ➕ Add a driver."));
    await ctx.reply(v.text, { reply_markup: v.kb });
  };
  c.command("rotation", showRotation);
  c.callbackQuery("rv0", async (ctx) => {
    await ctx.answerCallbackQuery();
    await showRotation(ctx);
  });

  c.callbackQuery("rv", async (ctx) => {
    await ctx.answerCallbackQuery();
    const v = await rotationView();
    await ctx.editMessageText(v.text, { reply_markup: v.kb });
  });

  c.callbackQuery(/^ro:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const d = await getDriver(db, Number(ctx.match[1]));
    if (!d || !d.active) return ctx.editMessageText("That driver is removed.");
    const kb = new InlineKeyboard();
    for (let l = 0; l < LINES; l++) {
      kb.text(`Line ${l + 1}`, `rs:${d.id}:${l}`);
      if (l % 3 === 2) kb.row();
    }
    kb.text("Not in the rotation", `rs:${d.id}:-`).row().text("« Back", "rv");
    const lines = Array.from({ length: LINES }, (_, l) => `Line ${l + 1}: ${describeLine(l)}`);
    await ctx.editMessageText(
      `Which line should ${d.name} work in the week of ${dayLabel(nextWeek())}?\nIf someone already has it, they swap.\n\n${lines.join("\n")}`,
      { reply_markup: kb },
    );
  });

  c.callbackQuery(/^rs:(\d+):(\d|-)$/, async (ctx) => {
    const line = ctx.match[2] === "-" ? null : Number(ctx.match[2]);
    const res = await setRotationLine(db, Number(ctx.match[1]), line, nextWeek(), ctx.driver!.id);
    if (!res) return ctx.answerCallbackQuery({ text: "That driver is removed." });
    await ctx.answerCallbackQuery({ text: res.swappedWith ? `Swapped with ${res.swappedWith.name}` : "Saved ✅" });
    const v = await rotationView();
    await ctx.editMessageText(v.text, { reply_markup: v.kb });
  });

  return c;
}

/**
 * One "🚫 Can't make …" button per shift that hasn't started yet. Tapping it
 * asks first (mx:<shift>); "Yes" is the same xy:<shift> as on reminders.
 */
export function cantMakeKeyboard(rows: ShiftRow[], now: Date): InlineKeyboard | undefined {
  const upcoming = rows.filter((r) => r.startsAt > now);
  if (!upcoming.length) return undefined;
  const kb = new InlineKeyboard();
  for (const r of upcoming) kb.text(`🚫 Can't make ${dayLabel(r.date)} ${SHIFT_NAME[r.shiftType]}`, `mx:${r.id}`).row();
  return kb;
}

/** Drivers: their shifts this week and next (published only). */
export function scheduleDriverHandlers(db: Db, zone: string) {
  const c = new Composer<BotContext>();

  async function myShiftsView(driverId: number) {
    const now = new Date();
    const weeks = [weekStartOf(now, zone), nextWeekStart(now, zone)];
    const parts: string[] = [];
    const rows: ShiftRow[] = [];
    for (const w of weeks) {
      if (stateOf(await weekShifts(db, w, zone)) !== "published") {
        parts.push(`📅 Week of ${dayLabel(w)}: not ready yet. I'll send it when it's published.`);
        continue;
      }
      const end = DateTime.fromISO(w).plus({ days: 6 }).toISODate()!;
      const mine = await driverShifts(db, driverId, w, end);
      rows.push(...mine);
      parts.push(driverWeek(mine, w));
    }
    const kb = cantMakeKeyboard(rows, now);
    if (kb) parts.push("Can't work one of these? Tap it below and the owner will be told.");
    return { text: parts.join("\n\n"), kb };
  }

  const myShifts = async (ctx: BotContext) => {
    const v = await myShiftsView(ctx.driver!.id);
    await ctx.reply(v.text, { reply_markup: v.kb });
  };
  c.command("myshifts", myShifts);
  c.hears(MENU.myShifts, myShifts);

  // Ask first: an accidental tap would free the shift.
  c.callbackQuery(/^mx:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const id = ctx.match[1];
    await ctx.editMessageReplyMarkup({
      reply_markup: new InlineKeyboard().text("🚫 Yes, I can't make it", `xy:${id}`).row().text("« No, keep it", "mxn"),
    });
  });

  // Changed their mind: back to the full list (refreshed).
  c.callbackQuery("mxn", async (ctx) => {
    await ctx.answerCallbackQuery();
    const v = await myShiftsView(ctx.driver!.id);
    await ctx.editMessageText(v.text, { reply_markup: v.kb }).catch(() => {}); // unchanged
  });

  return c;
}
