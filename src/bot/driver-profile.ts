import { Composer, InlineKeyboard } from "grammy";
import { DateTime } from "luxon";
import { and, asc, gt, isNull, lte, ne } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { shifts, type Driver } from "../db/schema.js";
import { assignDriver, eligibility, unassignDriver } from "../domain/assign.js";
import { getShift } from "../domain/confirm.js";
import { getDriver, listDrivers } from "../domain/drivers.js";
import { REASON_TEXT, WEEKLY_CAP } from "../domain/eligibility.js";
import { driverHistory, driverNames } from "../domain/history.js";
import { LINES, describeLine, lineFor, weekIndex } from "../domain/rota.js";
import { driverUpcoming, getAnchorWeek, nextWeekStart, setRotationLine, type ShiftRow } from "../domain/schedule.js";
import { weekStartOf } from "../domain/time.js";
import type { Logger } from "../logger.js";
import type { Services } from "../services/index.js";
import { isLive } from "../services/changes.js";
import type { BotContext } from "./context.js";
import { SHIFT_NAME, dayLabel, driverStatus, shiftHours, shiftShort } from "./format.js";
import { eventSentence, historyText } from "./history-format.js";
import { MENU } from "./menu.js";

// Callback data (≤ 64 bytes):
//   dv            all drivers                  dvr          removed drivers
//   dp:<d>        a driver's page              dph:<d>      their history
//   dg:<d>        shifts they could take       dga:<d>:<s>  give shift s   dgf:<d>:<s>  ... despite warnings
//   dt:<d>        their shifts, to take off    dtx:<d>:<s>  take off? (ask) dty:<d>:<s> taken off (confirmed)
//   dro:<d>       pick a rotation line         drs:<d>:<n|-> set line n or none
// Reused from owner.ts: da (add), rl:<d> (new link), rd:<d> (remove).

const back = (d: number) => new InlineKeyboard().text("« Back", `dp:${d}`);
const plusDays = (date: string, n: number) => DateTime.fromISO(date).plus({ days: n }).toISODate()!;

/** Owner: the 👥 Drivers screen, one page per driver. Behind the admin gate. */
export function driverProfileHandlers(db: Db, services: Services, log: Logger, zone: string) {
  const c = new Composer<BotContext>();
  const thisWeek = () => weekStartOf(new Date(), zone);
  const nextWeek = () => nextWeekStart(new Date(), zone);
  const lastDay = () => plusDays(nextWeek(), 6);
  const today = () => DateTime.now().setZone(zone).toISODate()!;

  // ------------------------------------------------------------ list

  const statusIcon = (d: Driver) => (d.tgUserId ? (d.blockedAt ? "⛔" : "") : "⏳");

  async function listView() {
    const everyone = await listDrivers(db, { includeInactive: true });
    const active = everyone.filter((d) => d.active);
    const removed = everyone.length - active.length;
    const kb = new InlineKeyboard();
    active.forEach((d, i) => {
      kb.text(`${statusIcon(d)} ${d.name}`.trim(), `dp:${d.id}`);
      if (i % 2 === 1) kb.row();
    });
    if (active.length % 2 === 1) kb.row();
    kb.text("➕ Add a driver", "da").text("🔁 Rotation lines", "rv0").row();
    if (removed) kb.text(`🗂 Removed drivers (${removed})`, "dvr");
    const text = active.length
      ? `👥 Drivers (${active.length})\n\nTap a name to see their shifts, give them a shift, or change their details.\n⏳ = hasn't connected yet · ⛔ = blocked the bot`
      : "👥 Drivers\n\nNo drivers yet. Tap ➕ Add a driver.";
    return { text, kb };
  }

  const showList = async (ctx: BotContext) => {
    const v = await listView();
    await ctx.reply(v.text, { reply_markup: v.kb });
  };
  c.command("drivers", showList);
  c.hears(MENU.drivers, showList);

  c.callbackQuery("dv", async (ctx) => {
    await ctx.answerCallbackQuery();
    const v = await listView();
    await ctx.editMessageText(v.text, { reply_markup: v.kb });
  });

  c.callbackQuery("dvr", async (ctx) => {
    await ctx.answerCallbackQuery();
    const gone = (await listDrivers(db, { includeInactive: true })).filter((d) => !d.active);
    const kb = new InlineKeyboard();
    for (const d of gone) kb.text(`🔗 Bring back ${d.name}`, `rl:${d.id}`).row();
    kb.text("« All drivers", "dv");
    await ctx.editMessageText(
      gone.length ? "🗂 Removed drivers\n\nBringing someone back sends them a new link." : "Nobody has been removed.",
      { reply_markup: kb },
    );
  });

  // ------------------------------------------------------------ a driver's page

  /** Their shifts from today through the end of next week that haven't ended yet. */
  async function upcoming(driverId: number) {
    const now = new Date();
    return (await driverUpcoming(db, driverId, today(), lastDay())).filter((r) => r.endsAt > now);
  }

  const mark = (r: ShiftRow) => (r.status === "draft" ? "📝" : r.confirmedAt ? "✅" : "⏳");
  const line = (r: ShiftRow) => `${mark(r)} ${dayLabel(r.date)} · ${SHIFT_NAME[r.shiftType]} ${shiftHours(r.shiftType)} · ${r.vehicleLabel}`;

  async function profileView(d: Driver) {
    const lines = [`👤 ${d.name}`, driverStatus(d, zone)];

    const w = weekIndex(nextWeek(), await getAnchorWeek(db));
    lines.push(
      d.rotationPosition === null
        ? "🔁 Not in the rotation"
        : `🔁 Rotation: line ${lineFor(d.rotationPosition, w) + 1} in the week of ${dayLabel(nextWeek())}`,
    );

    // Counts include past days of this week, which the weekly limit counts too.
    const all = await driverUpcoming(db, d.id, thisWeek(), lastDay());
    const inWeek = (start: string) => all.filter((r) => r.date >= start && r.date <= plusDays(start, 6)).length;
    lines.push(`📊 This week: ${inWeek(thisWeek())} of ${WEEKLY_CAP} · Next week: ${inWeek(nextWeek())} of ${WEEKLY_CAP}`);

    const next = await upcoming(d.id);
    lines.push("", "📅 Coming up");
    if (!next.length) lines.push("No shifts.");
    for (const r of next.slice(0, 14)) lines.push(line(r));
    if (next.some((r) => r.status === "draft")) lines.push("", "✅ confirmed · ⏳ not confirmed yet · 📝 draft, they can't see it yet");
    else if (next.length) lines.push("", "✅ confirmed · ⏳ not confirmed yet");

    const h = await driverHistory(db, d.id, zone, new Date(), 30);
    const last = h.events[0];
    if (last) {
      const when = DateTime.fromJSDate(last.at, { zone }).toFormat("LLL d");
      lines.push(`🗒 Last: ${eventSentence(last, await driverNames(db))} (${when})`);
    }

    const kb = new InlineKeyboard()
      .text("➕ Give a shift", `dg:${d.id}`)
      .text("➖ Take off a shift", `dt:${d.id}`)
      .row()
      .text("🔁 Rotation line", `dro:${d.id}`)
      .text("📜 History", `dph:${d.id}`)
      .row()
      .text("🔗 New link", `rl:${d.id}`)
      .text("🗑 Remove", `rd:${d.id}`)
      .row()
      .text("« All drivers", "dv");
    return { text: lines.join("\n"), kb };
  }

  async function showProfile(ctx: BotContext, driverId: number, note?: string) {
    const d = await getDriver(db, driverId);
    if (!d || !d.active || d.isAdmin) {
      return ctx.editMessageText("That driver has been removed.", { reply_markup: new InlineKeyboard().text("« All drivers", "dv") });
    }
    const v = await profileView(d);
    await ctx.editMessageText(note ? `${note}\n\n${v.text}` : v.text, { reply_markup: v.kb });
  }

  c.callbackQuery(/^dp:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await showProfile(ctx, Number(ctx.match[1]));
  });

  // ------------------------------------------------------------ give a shift

  c.callbackQuery(/^dg:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const d = await getDriver(db, Number(ctx.match[1]));
    if (!d?.active) return showProfile(ctx, Number(ctx.match[1]));
    const open = await db
      .select({ id: shifts.id })
      .from(shifts)
      .where(and(isNull(shifts.driverId), ne(shifts.status, "cancelled"), gt(shifts.startsAt, new Date()), lte(shifts.date, lastDay())))
      .orderBy(asc(shifts.startsAt))
      .limit(30);
    if (!open.length) {
      return ctx.editMessageText(
        `🎉 Every shift through next week already has a driver.\n\nTo move ${d.name} onto someone else's shift, open ✏️ Change a shift.`,
        { reply_markup: back(d.id) },
      );
    }
    const kb = new InlineKeyboard();
    for (const { id } of open) {
      const s = (await getShift(db, id))!;
      const check = await eligibility(db, d, s);
      const tag = s.status === "draft" ? "📝 " : "";
      kb.text(`${!check.ok ? "⚠️ " : ""}${tag}${shiftShort(s)}`, `dga:${d.id}:${s.id}`).row();
    }
    kb.text("« Back", `dp:${d.id}`);
    await ctx.editMessageText(
      `➕ Which shift should ${d.name} take?\n\nThese have no driver yet.\n⚠️ = breaks a rule for ${d.name} (you can still pick it) · 📝 = draft week`,
      { reply_markup: kb },
    );
  });

  async function give(ctx: BotContext, driverId: number, shiftId: number, force: boolean) {
    const res = await assignDriver(db, shiftId, driverId, ctx.driver!.id, force);
    if (res.kind === "gone") {
      await ctx.answerCallbackQuery({ text: "That shift or driver no longer exists." });
      return showProfile(ctx, driverId);
    }
    if (res.kind === "same") {
      await ctx.answerCallbackQuery({ text: "Already on it." });
      return showProfile(ctx, driverId);
    }
    if (res.kind === "needs_override") {
      await ctx.answerCallbackQuery();
      const s = (await getShift(db, shiftId))!;
      const why = res.check.reasons.map((r) => `• ${res.driver.name} ${REASON_TEXT[r]}`).join("\n");
      return ctx.editMessageText(`⚠️ ${shiftShort(s)}\n\nHeads up:\n${why}\n\nGive it to ${res.driver.name} anyway?`, {
        reply_markup: new InlineKeyboard()
          .text("⚠️ Yes, give it anyway", `dgf:${driverId}:${shiftId}`)
          .row()
          .text("« Pick another shift", `dg:${driverId}`),
      });
    }
    await ctx.answerCallbackQuery({ text: "Done ✅" });
    log.info({ shiftId, driverId, overridden: res.overridden }, "owner gave shift from driver page");
    const told = await services.changes.assigned(res.shift, res.newDriver, res.previous);
    await showProfile(
      ctx,
      driverId,
      `✅ ${res.newDriver.name} now has ${shiftShort(res.shift)}.${told ? " They've been told." : " (Draft week: they'll see it when you publish.)"}`,
    );
  }

  c.callbackQuery(/^dga:(\d+):(\d+)$/, (ctx) => give(ctx, Number(ctx.match[1]), Number(ctx.match[2]), false));
  c.callbackQuery(/^dgf:(\d+):(\d+)$/, (ctx) => give(ctx, Number(ctx.match[1]), Number(ctx.match[2]), true));

  // ------------------------------------------------------------ take off a shift

  c.callbackQuery(/^dt:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const d = await getDriver(db, Number(ctx.match[1]));
    if (!d?.active) return showProfile(ctx, Number(ctx.match[1]));
    const mine = (await upcoming(d.id)).filter((r) => r.startsAt > new Date());
    if (!mine.length) return ctx.editMessageText(`${d.name} has no upcoming shifts.`, { reply_markup: back(d.id) });
    const kb = new InlineKeyboard();
    for (const r of mine) kb.text(`${mark(r)} ${shiftShort(r)}`, `dtx:${d.id}:${r.id}`).row();
    kb.text("« Back", `dp:${d.id}`);
    await ctx.editMessageText(`➖ Take ${d.name} off which shift?`, { reply_markup: kb });
  });

  c.callbackQuery(/^dtx:(\d+):(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const driverId = Number(ctx.match[1]);
    const s = await getShift(db, Number(ctx.match[2]));
    if (!s || s.driverId !== driverId) return showProfile(ctx, driverId, "That shift has changed. Here's the latest.");
    const after = isLive(s)
      ? `\n\nThe shift becomes open and ${s.driverName} is told. You can then give it to someone else or offer it to everyone from 🆓 Open shifts.`
      : "";
    await ctx.editMessageText(`Take ${s.driverName} off ${shiftShort(s)}?${after}`, {
      reply_markup: new InlineKeyboard().text("➖ Yes, take off", `dty:${driverId}:${s.id}`).row().text("« Back", `dt:${driverId}`),
    });
  });

  c.callbackQuery(/^dty:(\d+):(\d+)$/, async (ctx) => {
    const driverId = Number(ctx.match[1]);
    const s = await getShift(db, Number(ctx.match[2]));
    if (!s || s.driverId !== driverId) {
      await ctx.answerCallbackQuery({ text: "They're not on that shift any more." });
      return showProfile(ctx, driverId);
    }
    const res = await unassignDriver(db, s.id, ctx.driver!.id);
    if (!res) {
      await ctx.answerCallbackQuery({ text: "Nobody is on that shift." });
      return showProfile(ctx, driverId);
    }
    await ctx.answerCallbackQuery({ text: "Done ✅" });
    log.info({ shiftId: s.id, driverId }, "owner took driver off shift from driver page");
    const told = await services.changes.unassigned(res.shift, res.previous);
    await showProfile(ctx, driverId, `➖ ${res.previous.name} is off ${shiftShort(res.shift)}.${told ? " They've been told, and the shift is open now." : ""}`);
  });

  // ------------------------------------------------------------ rotation line

  c.callbackQuery(/^dro:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const d = await getDriver(db, Number(ctx.match[1]));
    if (!d?.active) return showProfile(ctx, Number(ctx.match[1]));
    const kb = new InlineKeyboard();
    for (let l = 0; l < LINES; l++) {
      kb.text(`Line ${l + 1}`, `drs:${d.id}:${l}`);
      if (l % 3 === 2) kb.row();
    }
    kb.text("Not in the rotation", `drs:${d.id}:-`).row().text("« Back", `dp:${d.id}`);
    const lines = Array.from({ length: LINES }, (_, l) => `Line ${l + 1}: ${describeLine(l)}`);
    await ctx.editMessageText(
      `🔁 Which line should ${d.name} work in the week of ${dayLabel(nextWeek())}?\nIf someone already has it, they swap. Each week everyone moves to the next line.\n\n${lines.join("\n")}`,
      { reply_markup: kb },
    );
  });

  c.callbackQuery(/^drs:(\d+):(\d|-)$/, async (ctx) => {
    const driverId = Number(ctx.match[1]);
    const lineNo = ctx.match[2] === "-" ? null : Number(ctx.match[2]);
    const res = await setRotationLine(db, driverId, lineNo, nextWeek(), ctx.driver!.id);
    if (!res) return ctx.answerCallbackQuery({ text: "That driver is removed." });
    await ctx.answerCallbackQuery({ text: res.swappedWith ? `Swapped with ${res.swappedWith.name}` : "Saved ✅" });
    await showProfile(
      ctx,
      driverId,
      "🔁 Saved. If next week is already built as a draft, open 📅 Schedule and tap 🔄 Rebuild to use the new lines.",
    );
  });

  // ------------------------------------------------------------ history

  c.callbackQuery(/^dph:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const d = await getDriver(db, Number(ctx.match[1]));
    if (!d) return ctx.editMessageText("That driver no longer exists.");
    const h = await driverHistory(db, d.id, zone);
    const text = historyText(d.name, h.shifts, h.events, await driverNames(db), zone).slice(0, 4000);
    await ctx.editMessageText(text, { reply_markup: back(d.id) });
  });

  return c;
}
