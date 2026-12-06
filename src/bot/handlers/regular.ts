import { Composer, InlineKeyboard } from "grammy";
import type { Db } from "../../db/client.js";
import { getDriver, listDrivers } from "../../domain/drivers.js";
import {
  DAY_ABBR,
  DAY_SHORT,
  MASK_ALL,
  MASK_MON_FRI,
  MASK_SAT_SUN,
  SHIFT_TYPES,
  WEEKDAYS,
  allRegular,
  bitOf,
  capacity,
  describeDays,
  maskOf,
  parseMask,
  problemText,
  regularFor,
  saveRegular,
  takenBy,
} from "../../domain/regular.js";
import { stateOf, weekShifts } from "../../domain/schedule.js";
import type { ShiftType } from "../../domain/time.js";
import type { Logger } from "../../logger.js";
import { cb, regularCallbacks, type Origin } from "../callbacks.js";
import { me, type BotContext } from "../context.js";
import { clock, plusWeeks } from "../dates.js";
import { SHIFT_EMOJI, SHIFT_NAME, dayLabel, shiftHours } from "../format/shift.js";
import { allDriversKeyboard } from "../ui/keyboards.js";
import { editView, replyView, tap } from "../ui/view.js";

// Regular shifts callback data (≤ 64 bytes; longest is about 20):
//   rg0                    overview (new message)   rg   overview (same message)
//   rgd:<d>:<o>            a driver's regular shifts; <o> = where « Back goes: p driver page, o overview
//   rgt:<d>:<t>:<m>:<o>    day toggler for shift type <t> (m|d|e) with days <m> picked (7-bit mask, Mon = 1)
//   rgl:<d>:<t>:<day>      a 🔒 full day tapped (explains who has it)
//   rgs:<d>:<t>:<m>:<o>    save                     rgf:<d>:<t>:<m>:<o>  save despite rule warnings
// Rebuilding next week after a change reuses gr:<week> from schedule.ts.

const CODE_TYPE: Record<string, ShiftType> = { m: "morning", d: "midday", e: "evening" };
const joinNames = (names: string[]) =>
  names.length <= 1 ? (names[0] ?? "nobody") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** Owner: each driver's repeating weekly shifts. Behind the admin gate. */
export function regularHandlers(db: Db, log: Logger, zone: string) {
  const c = new Composer<BotContext>();
  const { nextWeek } = clock(zone);

  // ------------------------------------------------------------ overview

  async function overview() {
    const team = await listDrivers(db);
    const rows = await allRegular(db);
    const lines = [
      "📌 Regular shifts",
      "Every week's schedule is built from these. Each driver's days repeat every week.",
      "",
    ];
    for (const d of WEEKDAYS) {
      const cells = SHIFT_TYPES.map((t) => {
        const names = rows.filter((r) => r.weekday === d && r.shiftType === t).map((r) => `${r.linked ? "" : "⏳"}${r.driverName}`);
        const free = Math.max(capacity(d, t) - names.length, 0);
        return `${SHIFT_EMOJI[t]} ${[...names, ...Array(free).fill("—")].join(", ")}`;
      });
      lines.push(`${DAY_SHORT[d - 1]}: ${cells.join(" · ")}`);
    }
    lines.push("", "— = nobody yet (stays empty for you to fill)");
    if (rows.some((r) => !r.linked)) lines.push("⏳ = hasn't connected yet, so their shifts stay empty until they do");
    const none = team.filter((t) => !rows.some((r) => r.driverId === t.id)).map((t) => t.name);
    if (none.length) lines.push("", `No regular shifts: ${none.join(", ")}`);
    lines.push("", "Tap a driver to change their regular shifts:");

    const kb = new InlineKeyboard();
    team.forEach((t, i) => {
      const n = rows.filter((r) => r.driverId === t.id).length;
      kb.text(`${t.name}${n ? ` · ${n}` : ""}`, regularCallbacks.driver(t.id, "o"));
      if (i % 2 === 1) kb.row();
    });
    return { text: lines.join("\n"), kb, empty: team.length === 0 };
  }

  const showOverview = async (ctx: BotContext) => {
    const v = await overview();
    if (v.empty) return void (await ctx.reply("No drivers yet. Open 👥 Drivers and tap ➕ Add a driver."));
    await replyView(ctx, v);
  };
  c.command("regular", showOverview);
  c.callbackQuery(cb.regularOverview, tap(showOverview));
  c.callbackQuery(
    "rg",
    tap(async (ctx) => {
      await editView(ctx, await overview());
    }),
  );

  // ------------------------------------------------------------ one driver

  const backTo = (d: number, o: Origin) => (o === "p" ? cb.driverPage(d) : "rg");

  /** What saving means for next week, plus a rebuild button when it's a draft. */
  async function nextWeekNote(kb: InlineKeyboard) {
    const week = nextWeek();
    const state = stateOf(await weekShifts(db, week, zone));
    if (state === "draft") {
      kb.text("🔄 Rebuild next week now", cb.rebuild(week)).row();
      return `📝 Next week (${dayLabel(week)}) is already built as a draft. Tap 🔄 to rebuild it with these regular shifts.`;
    }
    if (state === "published") {
      return `Next week is already published, so this is used from the week of ${dayLabel(plusWeeks(week, 1))}.`;
    }
    return "It will be used from the next build of the schedule.";
  }

  async function driverView(driverId: number, o: Origin, note?: string) {
    const d = await getDriver(db, driverId);
    if (!d || !d.active || d.isAdmin) return undefined;
    const pattern = await regularFor(db, d.id);
    const lines = [
      `📌 ${d.name}'s regular shifts`,
      "These repeat every week. Each week's schedule is built from them.",
      "",
      ...SHIFT_TYPES.map(
        (t) => `${SHIFT_EMOJI[t]} ${SHIFT_NAME[t]} ${shiftHours(t)}: ${describeDays(pattern.filter((p) => p.shiftType === t).map((p) => p.weekday))}`,
      ),
    ];
    if (!d.tgUserId) lines.push("", `⏳ ${d.name} hasn't connected yet, so these stay empty in the schedule until they do.`);
    const kb = new InlineKeyboard();
    if (note) {
      lines.unshift(note, "");
      const extra = await nextWeekNote(kb);
      lines.splice(1, 0, extra);
    }
    const labels: Record<ShiftType, string> = { morning: "🌅 Morning days", midday: "☀️ Mid-day days", evening: "🌙 Evening days" };
    for (const t of SHIFT_TYPES) {
      const mask = maskOf(pattern.filter((p) => p.shiftType === t).map((p) => p.weekday));
      kb.text(labels[t], regularCallbacks.toggler(d.id, t, mask, o)).row();
    }
    kb.text("« Back", backTo(d.id, o));
    return { text: lines.join("\n"), kb };
  }

  const removed = (ctx: BotContext) =>
    ctx.editMessageText("That driver has been removed.", { reply_markup: allDriversKeyboard() });

  c.callbackQuery(
    /^rgd:(\d+):([po])$/,
    tap(async (ctx) => {
      const v = await driverView(Number(ctx.match[1]), ctx.match[2] as Origin);
      if (!v) return removed(ctx);
      await editView(ctx, v);
    }),
  );

  // ------------------------------------------------------------ day toggler

  async function togglerView(driverId: number, type: ShiftType, mask: number, o: Origin) {
    const d = await getDriver(db, driverId);
    if (!d || !d.active || d.isAdmin) return undefined;
    const had = new Set((await regularFor(db, d.id)).filter((p) => p.shiftType === type).map((p) => p.weekday));
    const taken = await takenBy(db, d.id, type);
    // A day is locked when other drivers fill it, unless it's already theirs.
    const locked = WEEKDAYS.filter((day) => taken.get(day)!.full && !had.has(day));
    const open = MASK_ALL & ~maskOf(locked);

    const kb = new InlineKeyboard();
    for (const day of WEEKDAYS) {
      const on = (mask & bitOf(day)) !== 0;
      const abbr = DAY_ABBR[day - 1];
      if (!on && locked.includes(day)) kb.text(`🔒${abbr}`, regularCallbacks.locked(d.id, type, day));
      else kb.text(`${on ? "✅" : ""}${abbr}`, regularCallbacks.toggler(d.id, type, mask ^ bitOf(day), o));
    }
    kb.row()
      .text("Mon–Fri", regularCallbacks.toggler(d.id, type, MASK_MON_FRI & open, o))
      .text("Sat–Sun", regularCallbacks.toggler(d.id, type, MASK_SAT_SUN & open, o))
      .text("Every day", regularCallbacks.toggler(d.id, type, MASK_ALL & open, o))
      .text("Clear", regularCallbacks.toggler(d.id, type, 0, o))
      .row()
      .text("💾 Save", regularCallbacks.save(d.id, type, mask, o))
      .text("« Back", regularCallbacks.driver(d.id, o));

    const picked = WEEKDAYS.filter((day) => (mask & bitOf(day)) !== 0);
    const text = [
      `${SHIFT_EMOJI[type]} ${SHIFT_NAME[type]} days for ${d.name} (${shiftHours(type)})`,
      `Tap every day ${d.name} works this shift each week, then tap 💾 Save.`,
      "",
      `Picked: ${describeDays(picked)}`,
      "",
      locked.length ? "✅ = picked · 🔒 = full, other drivers have it" : "✅ = picked",
    ].join("\n");
    return { text, kb };
  }

  async function showToggler(ctx: BotContext, driverId: number, type: ShiftType, mask: number, o: Origin) {
    const v = await togglerView(driverId, type, mask, o);
    if (!v) return removed(ctx);
    await editView(ctx, v);
  }

  /** Parse "<d>:<t>:<mask>:<o>" from a regex match; undefined if anything is off. */
  const parseToggle = (m: RegExpMatchArray | string) => {
    if (typeof m === "string") return undefined;
    const type = CODE_TYPE[m[2]!];
    const mask = parseMask(m[3]!);
    if (!type || mask === undefined) return undefined;
    return { driverId: Number(m[1]), type, mask, o: m[4] as Origin };
  };

  c.callbackQuery(
    /^rgt:(\d+):([mde]):(\d+):([po])$/,
    tap(async (ctx) => {
      const p = parseToggle(ctx.match);
      if (!p) return;
      await showToggler(ctx, p.driverId, p.type, p.mask, p.o);
    }),
  );

  c.callbackQuery(/^rgl:(\d+):([mde]):([1-7])$/, async (ctx) => {
    const type = CODE_TYPE[ctx.match[2]!]!;
    const day = Number(ctx.match[3]);
    const names = (await takenBy(db, Number(ctx.match[1]), type)).get(day)!.names;
    await ctx.answerCallbackQuery({
      text: `🔒 ${DAY_SHORT[day - 1]} ${SHIFT_NAME[type]} is full: ${joinNames(names)} ${names.length > 1 ? "have" : "has"} it. Change their regular shifts first to free it.`,
      show_alert: true,
    });
  });

  async function save(ctx: BotContext, m: RegExpMatchArray | string, force: boolean) {
    const p = parseToggle(m);
    if (!p) return ctx.answerCallbackQuery();
    const res = await saveRegular(db, p.driverId, p.type, p.mask, me(ctx).id, force);
    switch (res.kind) {
      case "gone":
        await ctx.answerCallbackQuery();
        return removed(ctx);
      case "full":
        // Someone else got that day between showing the screen and Save.
        await ctx.answerCallbackQuery({
          text: `🔒 ${DAY_SHORT[res.weekday - 1]} ${SHIFT_NAME[p.type]} is full now: ${joinNames(res.names)} ${res.names.length > 1 ? "have" : "has"} it. Nothing was saved.`,
          show_alert: true,
        });
        return showToggler(ctx, p.driverId, p.type, p.mask & ~bitOf(res.weekday), p.o);
      case "problems": {
        await ctx.answerCallbackQuery();
        const d = await getDriver(db, p.driverId);
        const why = res.problems.map((x) => `• ${problemText(x, d?.name ?? "They")}`).join("\n");
        return ctx.editMessageText(`⚠️ Heads up\n\n${why}\n\nSave these ${SHIFT_NAME[p.type]} days anyway?`, {
          reply_markup: new InlineKeyboard()
            .text("⚠️ Save anyway", regularCallbacks.force(p.driverId, p.type, p.mask, p.o))
            .row()
            .text("« Back", regularCallbacks.toggler(p.driverId, p.type, p.mask, p.o)),
        });
      }
      case "saved": {
        await ctx.answerCallbackQuery({ text: "Saved ✅" });
        if (res.changed) log.info({ driverId: p.driverId, type: p.type, mask: p.mask, force }, "regular shifts saved");
        const v = await driverView(p.driverId, p.o, res.changed ? "✅ Saved." : "✅ Saved (no change).");
        if (!v) return removed(ctx);
        return editView(ctx, v);
      }
    }
  }

  c.callbackQuery(/^rgs:(\d+):([mde]):(\d+):([po])$/, (ctx) => save(ctx, ctx.match, false));
  c.callbackQuery(/^rgf:(\d+):([mde]):(\d+):([po])$/, (ctx) => save(ctx, ctx.match, true));

  return c;
}
