import { Composer, InlineKeyboard } from "grammy";
import { DateTime } from "luxon";
import type { Db } from "../../db/client.js";
import type { Driver } from "../../db/schema.js";
import { assignDriver, eligibility, unassignDriver } from "../../domain/assign.js";
import { getShift } from "../../domain/confirm.js";
import { getDriver, listDrivers } from "../../domain/drivers.js";
import { WEEKLY_CAP } from "../../domain/eligibility.js";
import { driverHistory, driverNames } from "../../domain/history.js";
import { PAYOUT_DOLLARS, POINTS_PER_PAYOUT, balanceOf, dollarsFor } from "../../domain/points.js";
import { regularFor } from "../../domain/regular.js";
import { driverUpcoming, type ShiftRow } from "../../domain/schedule.js";
import { giveableShiftIds } from "../../domain/shift-queries.js";
import type { Logger } from "../../logger.js";
import type { Services } from "../../services/index.js";
import { isLive } from "../../services/changes.js";
import { clock, plusDays } from "../dates.js";
import { me, type BotContext } from "../context.js";
import { PAYOUT_RULE, driverStatus, pointsWord, regularLine } from "../format/driver.js";
import { overrideWhy } from "../format/messages.js";
import { shiftFull, shiftShort } from "../format/shift.js";
import { eventSentence } from "../format/history.js";
import { historyMessage } from "./history.js";
import { tap } from "../ui/view.js";
import { allDriversKeyboard, backKeyboard } from "../ui/keyboards.js";
import { MENU } from "../ui/menu.js";
import { cb, regularCallbacks } from "../callbacks.js";

// Callback data (≤ 64 bytes):
//   dv            all drivers                  dvr          removed drivers
//   dp:<d>        a driver's page              dph:<d>      their history
//   dg:<d>        shifts they could take       dga:<d>:<s>  give shift s   dgf:<d>:<s>  ... despite warnings
//   dt:<d>        their shifts, to take off    dtx:<d>:<s>  take off? (ask) dty:<d>:<s> taken off (confirmed)
// Reused from owner.ts: da (add), rl:<d> (new link), rd:<d> (remove).
// From regular.ts: rg0 (everyone's regular shifts), rgd:<d>:p (this driver's).
// From points.ts: pq:<d>:p (mark $50 paid).

const back = (d: number) => backKeyboard(cb.driverPage(d));

/** Owner: the 👥 Drivers screen, one page per driver. Behind the admin gate. */
export function driverProfileHandlers(db: Db, services: Services, log: Logger, zone: string) {
  const c = new Composer<BotContext>();
  const { today, thisWeek, nextWeek, lastDay } = clock(zone);

  // ------------------------------------------------------------ list

  const statusIcon = (d: Driver) => (d.tgUserId ? (d.blockedAt ? "⛔" : "") : "⏳");

  async function listView() {
    const everyone = await listDrivers(db, { includeInactive: true });
    const active = everyone.filter((d) => d.active);
    const removed = everyone.length - active.length;
    const kb = new InlineKeyboard();
    active.forEach((d, i) => {
      kb.text(`${statusIcon(d)} ${d.name}`.trim(), cb.driverPage(d.id));
      if (i % 2 === 1) kb.row();
    });
    if (active.length % 2 === 1) kb.row();
    kb.text("➕ Add a driver", "da").text("📌 Regular shifts", cb.regularOverview).row();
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

  c.callbackQuery(cb.allDrivers, tap(async (ctx) => {
    const v = await listView();
    await ctx.editMessageText(v.text, { reply_markup: v.kb });
  }));

  c.callbackQuery("dvr", tap(async (ctx) => {
    const gone = (await listDrivers(db, { includeInactive: true })).filter((d) => !d.active);
    const kb = new InlineKeyboard();
    for (const d of gone) kb.text(`🔗 Bring back ${d.name}`, cb.newLink(d.id)).row();
    kb.text("« All drivers", cb.allDrivers);
    await ctx.editMessageText(
      gone.length ? "🗂 Removed drivers\n\nBringing someone back sends them a new link." : "Nobody has been removed.",
      { reply_markup: kb },
    );
  }));

  // ------------------------------------------------------------ a driver's page

  /** Their shifts from today through the end of next week that haven't ended yet. */
  async function upcoming(driverId: number) {
    const now = new Date();
    return (await driverUpcoming(db, driverId, today(), lastDay())).filter((r) => r.endsAt > now);
  }

  const mark = (r: ShiftRow) => (r.status === "draft" ? "📝" : r.confirmedAt ? "✅" : "⏳");
  const line = (r: ShiftRow) => `${mark(r)} ${shiftFull(r)}`;

  async function profileView(d: Driver) {
    const lines = [`👤 ${d.name}`, driverStatus(d, zone)];

    lines.push(regularLine(await regularFor(db, d.id)));
    const pts = await balanceOf(db, d.id);
    const owed = dollarsFor(pts);
    lines.push(`⭐ Points: ${pointsWord(pts)}${owed ? ` (= $${owed} to pay)` : ""} · ${PAYOUT_RULE}`);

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
      .text("📌 Regular shifts", regularCallbacks.driver(d.id, "p"))
      .text("📜 History", `dph:${d.id}`)
      .row()
      .text("🔗 New link", cb.newLink(d.id))
      .text("🗑 Remove", cb.removeDriver(d.id))
      .row();
    if (pts >= POINTS_PER_PAYOUT) kb.text(`💵 Mark $${PAYOUT_DOLLARS} paid`, cb.markPaid(d.id, "p")).row();
    kb.text("« All drivers", cb.allDrivers);
    return { text: lines.join("\n"), kb };
  }

  async function showProfile(ctx: BotContext, driverId: number, note?: string) {
    const d = await getDriver(db, driverId);
    if (!d || !d.active || d.isAdmin) {
      return ctx.editMessageText("That driver has been removed.", { reply_markup: allDriversKeyboard() });
    }
    const v = await profileView(d);
    await ctx.editMessageText(note ? `${note}\n\n${v.text}` : v.text, { reply_markup: v.kb });
  }

  c.callbackQuery(/^dp:(\d+)$/, tap(async (ctx) => {
    await showProfile(ctx, Number(ctx.match[1]));
  }));

  // ------------------------------------------------------------ give a shift

  c.callbackQuery(/^dg:(\d+)$/, tap(async (ctx) => {
    const d = await getDriver(db, Number(ctx.match[1]));
    if (!d?.active) return showProfile(ctx, Number(ctx.match[1]));
    const open = await giveableShiftIds(db, lastDay());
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
    kb.text("« Back", cb.driverPage(d.id));
    await ctx.editMessageText(
      `➕ Which shift should ${d.name} take?\n\nThese have no driver yet.\n⚠️ = breaks a rule for ${d.name} (you can still pick it) · 📝 = draft week`,
      { reply_markup: kb },
    );
  }));

  async function give(ctx: BotContext, driverId: number, shiftId: number, force: boolean) {
    const res = await assignDriver(db, shiftId, driverId, me(ctx).id, force);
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
      const why = overrideWhy(res.driver.name, res.check.reasons);
      return ctx.editMessageText(`⚠️ ${shiftShort(s)}\n\nHeads up:\n${why}\n\nGive it to ${res.driver.name} anyway?`, {
        reply_markup: new InlineKeyboard()
          .text("⚠️ Yes, give it anyway", `dgf:${driverId}:${shiftId}`)
          .row()
          .text("« Pick another shift", `dg:${driverId}`),
      });
    }
    await ctx.answerCallbackQuery({ text: "Done ✅" });
    log.info({ shiftId, driverId, overridden: res.overridden }, "owner gave shift from driver page");
    const told = await services.changes.assigned(res.shift, res.newDriver, res.previous, res.points);
    await showProfile(
      ctx,
      driverId,
      `✅ ${res.newDriver.name} now has ${shiftShort(res.shift)}.${told ? " They've been told." : " (Draft week: they'll see it when you publish.)"}`,
    );
  }

  c.callbackQuery(/^dga:(\d+):(\d+)$/, (ctx) => give(ctx, Number(ctx.match[1]), Number(ctx.match[2]), false));
  c.callbackQuery(/^dgf:(\d+):(\d+)$/, (ctx) => give(ctx, Number(ctx.match[1]), Number(ctx.match[2]), true));

  // ------------------------------------------------------------ take off a shift

  c.callbackQuery(/^dt:(\d+)$/, tap(async (ctx) => {
    const d = await getDriver(db, Number(ctx.match[1]));
    if (!d?.active) return showProfile(ctx, Number(ctx.match[1]));
    const mine = (await upcoming(d.id)).filter((r) => r.startsAt > new Date());
    if (!mine.length) return ctx.editMessageText(`${d.name} has no upcoming shifts.`, { reply_markup: back(d.id) });
    const kb = new InlineKeyboard();
    for (const r of mine) kb.text(`${mark(r)} ${shiftShort(r)}`, `dtx:${d.id}:${r.id}`).row();
    kb.text("« Back", cb.driverPage(d.id));
    await ctx.editMessageText(`➖ Take ${d.name} off which shift?`, { reply_markup: kb });
  }));

  c.callbackQuery(/^dtx:(\d+):(\d+)$/, tap(async (ctx) => {
    const driverId = Number(ctx.match[1]);
    const s = await getShift(db, Number(ctx.match[2]));
    if (!s || s.driverId !== driverId) return showProfile(ctx, driverId, "That shift has changed. Here's the latest.");
    const after = isLive(s)
      ? `\n\nThe shift becomes open and ${s.driverName} is told. You can then give it to someone else or offer it to everyone from 🆓 Open shifts.`
      : "";
    await ctx.editMessageText(`Take ${s.driverName} off ${shiftShort(s)}?${after}`, {
      reply_markup: new InlineKeyboard().text("➖ Yes, take off", `dty:${driverId}:${s.id}`).row().text("« Back", `dt:${driverId}`),
    });
  }));

  c.callbackQuery(/^dty:(\d+):(\d+)$/, async (ctx) => {
    const driverId = Number(ctx.match[1]);
    const s = await getShift(db, Number(ctx.match[2]));
    if (!s || s.driverId !== driverId) {
      await ctx.answerCallbackQuery({ text: "They're not on that shift any more." });
      return showProfile(ctx, driverId);
    }
    const res = await unassignDriver(db, s.id, me(ctx).id);
    if (!res) {
      await ctx.answerCallbackQuery({ text: "Nobody is on that shift." });
      return showProfile(ctx, driverId);
    }
    await ctx.answerCallbackQuery({ text: "Done ✅" });
    log.info({ shiftId: s.id, driverId }, "owner took driver off shift from driver page");
    const told = await services.changes.unassigned(res.shift, res.previous, res.points);
    await showProfile(ctx, driverId, `➖ ${res.previous.name} is off ${shiftShort(res.shift)}.${told ? " They've been told, and the shift is open now." : ""}`);
  });

  // ------------------------------------------------------------ history

  c.callbackQuery(/^dph:(\d+)$/, tap(async (ctx) => {
    const d = await getDriver(db, Number(ctx.match[1]));
    if (!d) return ctx.editMessageText("That driver no longer exists.");
    const text = await historyMessage(db, d, zone);
    await ctx.editMessageText(text, { reply_markup: back(d.id) });
  }));

  return c;
}
