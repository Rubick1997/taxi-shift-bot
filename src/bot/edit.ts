import { Composer, InlineKeyboard } from "grammy";
import { DateTime } from "luxon";
import { and, asc, eq, gte, inArray, isNull, lte, ne } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { shifts, vehicles, type Driver } from "../db/schema.js";
import { assignDriver, candidates, setVehicle, unassignDriver } from "../domain/assign.js";
import { getDriver } from "../domain/drivers.js";
import { getShift, type ShiftDetail } from "../domain/confirm.js";
import { REASON_TEXT } from "../domain/eligibility.js";
import { nextWeekStart, shiftsOn } from "../domain/schedule.js";
import type { Logger } from "../logger.js";
import type { Services } from "../services/index.js";
import type { BotContext } from "./context.js";
import { SHIFT_EMOJI, dayLabel, shiftFull, shiftShort, whoLabel } from "./format.js";
import type { Notifier } from "./notify.js";

// Shift editor callback data (≤ 64 bytes):
//   sl              day list                 sd:<date>        shifts on a day
//   ss:<s>          shift card               sp:<s>           driver picker
//   sa:<s>:<d>      assign d                 sf:<s>:<d>       assign d despite warnings
//   su:<s>          remove driver (ask)      sux:<s>          remove driver (confirmed)
//   sv:<s>          car picker               svs:<s>:<v>      set car v
//   so:<s>          offer to drivers         ed:<week>        "Edit" on the draft preview

const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

/** Owner: change who drives which shift, and which car. Behind the admin gate. */
export function editHandlers(db: Db, services: Services, notify: Notifier, log: Logger, zone: string) {
  const c = new Composer<BotContext>();
  const { offers } = services;

  const today = () => DateTime.now().setZone(zone).toISODate()!;
  const lastDay = () => DateTime.fromISO(nextWeekStart(new Date(), zone)).plus({ days: 6 }).toISODate()!;
  const isLive = (s: ShiftDetail) => s.status === "published" || s.status === "open";

  // ------------------------------------------------------------ pickers

  /** Days from today to the end of next week that have shifts. */
  async function dayList(intro: string) {
    const rows = await db
      .selectDistinct({ date: shifts.date })
      .from(shifts)
      .where(and(gte(shifts.date, today()), lte(shifts.date, lastDay()), ne(shifts.status, "cancelled")))
      .orderBy(asc(shifts.date));
    if (!rows.length) return { text: "No shifts from today through next week. Build next week with /generate.", kb: undefined };
    const kb = new InlineKeyboard();
    rows.forEach((r, i) => {
      kb.text(DateTime.fromISO(r.date).toFormat("ccc d"), `sd:${r.date}`);
      if (i % 4 === 3) kb.row();
    });
    return { text: `${intro}\n\nPick a day:`, kb };
  }

  async function dayView(date: string) {
    const rows = await shiftsOn(db, [date]);
    const kb = new InlineKeyboard();
    for (const r of rows) kb.text(`${SHIFT_EMOJI[r.shiftType]} ${r.vehicleLabel} · ${whoLabel(r, true)}`, `ss:${r.id}`).row();
    kb.text("« Days", "sl");
    return { text: `${dayLabel(date)}: pick a shift`, kb };
  }

  function cardText(s: ShiftDetail, note?: string) {
    const who =
      s.driverName
        ? `${s.driverName}${s.confirmedAt ? " ✅ confirmed" : s.status === "draft" ? "" : " ⏳ not confirmed yet"}`
        : s.status === "open"
          ? "🆓 nobody (open)"
          : "— nobody —";
    const status = s.status === "draft" ? "📝 Draft (drivers don't see it yet)" : s.status === "open" ? "🆓 Open" : "✅ Published";
    return [`✏️ ${shiftFull(s)}`, `Driver: ${who}`, status, ...(note ? ["", note] : [])].join("\n");
  }

  function cardKeyboard(s: ShiftDetail) {
    const kb = new InlineKeyboard();
    kb.text(s.driverId ? "👤 Change driver" : "👤 Assign driver", `sp:${s.id}`).row();
    if (s.driverId) kb.text("➖ Remove driver", `su:${s.id}`).row();
    if (!s.driverId && isLive(s) && s.startsAt > new Date()) kb.text("📣 Offer to drivers", `so:${s.id}`).row();
    kb.text("🚗 Change car", `sv:${s.id}`).row();
    kb.text("« Back", `sd:${s.date}`);
    return kb;
  }

  async function showCard(ctx: BotContext, shiftId: number, note?: string) {
    const s = await getShift(db, shiftId);
    if (!s || s.status === "cancelled") return ctx.editMessageText("That shift no longer exists.");
    await ctx.editMessageText(cardText(s, note), { reply_markup: cardKeyboard(s) });
  }

  // ------------------------------------------------------------ entry points

  const entry = (intro: string) => async (ctx: BotContext) => {
    const v = await dayList(intro);
    await ctx.reply(v.text, { reply_markup: v.kb });
  };
  c.command("assign", entry("👤 Assign or change a shift's driver."));
  c.command("unassign", entry("➖ Take a driver off a shift. It becomes open."));
  c.command("vehicle", entry("🚗 Change the car for a shift."));

  // Draft preview "✏️ Edit" button.
  c.callbackQuery(/^ed:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const v = await dayList("✏️ Edit the schedule.");
    await ctx.reply(v.text, { reply_markup: v.kb });
  });

  c.command("offer", async (ctx) => {
    const open = await db
      .select({ id: shifts.id })
      .from(shifts)
      .where(
        and(
          inArray(shifts.status, ["open", "published"]),
          isNull(shifts.driverId),
          gte(shifts.startsAt, new Date()),
          lte(shifts.date, lastDay()),
        ),
      )
      .orderBy(asc(shifts.startsAt));
    if (!open.length) return ctx.reply("No unfilled shifts from now through next week. 🎉");
    const kb = new InlineKeyboard();
    for (const { id } of open.slice(0, 40)) {
      const s = (await getShift(db, id))!;
      kb.text(`${s.status === "open" ? "🆓" : "—"} ${shiftShort(s)}`, `so:${id}`).row();
    }
    await ctx.reply("📣 Which shift should I offer to the drivers? (🆓 = a driver dropped it)", { reply_markup: kb });
  });

  c.callbackQuery("sl", async (ctx) => {
    await ctx.answerCallbackQuery();
    const v = await dayList("✏️ Edit the schedule.");
    await ctx.editMessageText(v.text, { reply_markup: v.kb });
  });

  c.callbackQuery(/^sd:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!isDate(ctx.match[1]!)) return;
    const v = await dayView(ctx.match[1]!);
    await ctx.editMessageText(v.text, { reply_markup: v.kb });
  });

  c.callbackQuery(/^ss:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await showCard(ctx, Number(ctx.match[1]));
  });

  // ------------------------------------------------------------ assign

  c.callbackQuery(/^sp:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const s = await getShift(db, Number(ctx.match[1]));
    if (!s) return ctx.editMessageText("That shift no longer exists.");
    const list = (await candidates(db, s)).filter((x) => x.driver.id !== s.driverId);
    if (!list.length) return showCard(ctx, s.id, "No other drivers. Add one with /adddriver.");
    list.sort((a, b) => Number(b.check.ok) - Number(a.check.ok));
    const kb = new InlineKeyboard();
    for (const x of list) kb.text(`${x.check.ok ? "" : "⚠️ "}${x.driver.name}`, `sa:${s.id}:${x.driver.id}`).row();
    kb.text("« Back", `ss:${s.id}`);
    await ctx.editMessageText(`Who should drive ${shiftShort(s)}?\n⚠️ = breaks a rule (you can still pick them).`, { reply_markup: kb });
  });

  async function doAssign(ctx: BotContext, shiftId: number, driverId: number, force: boolean) {
    const res = await assignDriver(db, shiftId, driverId, ctx.driver!.id, force);
    if (res.kind === "gone") {
      await ctx.answerCallbackQuery({ text: "That shift or driver no longer exists." });
      return showCard(ctx, shiftId);
    }
    if (res.kind === "same") {
      await ctx.answerCallbackQuery({ text: "Already on it." });
      return showCard(ctx, shiftId);
    }
    if (res.kind === "needs_override") {
      await ctx.answerCallbackQuery();
      const why = res.check.reasons.map((r) => `• ${res.driver.name} ${REASON_TEXT[r]}`).join("\n");
      return ctx.editMessageText(`⚠️ Heads up:\n${why}\n\nAssign anyway?`, {
        reply_markup: new InlineKeyboard()
          .text("⚠️ Assign anyway", `sf:${shiftId}:${driverId}`)
          .row()
          .text("« Pick someone else", `sp:${shiftId}`),
      });
    }
    await ctx.answerCallbackQuery({ text: `${res.newDriver.name} assigned` });
    log.info({ shiftId, driverId, overridden: res.overridden }, "owner assigned");
    if (isLive(res.shift)) {
      await notifyChange(res.shift, res.newDriver, res.previous);
      await offers.closeMessages(res.shift, res.newDriver);
    }
    await showCard(ctx, shiftId, isLive(res.shift) ? `👍 ${res.newDriver.name} has been told.` : undefined);
  }

  async function notifyChange(s: ShiftDetail, added?: Driver, removed?: Driver) {
    if (added) await notify.dm(added, `📅 New shift for you: ${shiftFull(s)}\n\nYou'll get a reminder the day before.`);
    if (removed) await notify.dm(removed, `ℹ️ You're no longer on ${shiftFull(s)}. The owner changed the schedule.`);
  }

  c.callbackQuery(/^sa:(\d+):(\d+)$/, (ctx) => doAssign(ctx, Number(ctx.match[1]), Number(ctx.match[2]), false));
  c.callbackQuery(/^sf:(\d+):(\d+)$/, (ctx) => doAssign(ctx, Number(ctx.match[1]), Number(ctx.match[2]), true));

  // ------------------------------------------------------------ remove driver

  c.callbackQuery(/^su:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const s = await getShift(db, Number(ctx.match[1]));
    if (!s?.driverName) return showCard(ctx, Number(ctx.match[1]));
    const after = isLive(s) ? " The shift becomes open and they're told." : "";
    await ctx.editMessageText(`Take ${s.driverName} off ${shiftShort(s)}?${after}`, {
      reply_markup: new InlineKeyboard().text("➖ Yes, remove", `sux:${s.id}`).row().text("« Back", `ss:${s.id}`),
    });
  });

  c.callbackQuery(/^sux:(\d+)$/, async (ctx) => {
    const res = await unassignDriver(db, Number(ctx.match[1]), ctx.driver!.id);
    if (!res) {
      await ctx.answerCallbackQuery({ text: "Nobody is on that shift." });
      return showCard(ctx, Number(ctx.match[1]));
    }
    await ctx.answerCallbackQuery({ text: `${res.previous.name} removed` });
    log.info({ shiftId: res.shift.id, driverId: res.previous.id }, "owner unassigned");
    if (isLive(res.shift)) await notifyChange(res.shift, undefined, res.previous);
    await showCard(ctx, res.shift.id, isLive(res.shift) ? "It's open now. Assign someone, or offer it to the drivers." : undefined);
  });

  // ------------------------------------------------------------ car

  c.callbackQuery(/^sv:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const s = await getShift(db, Number(ctx.match[1]));
    if (!s) return ctx.editMessageText("That shift no longer exists.");
    const cars = await db.select().from(vehicles).where(eq(vehicles.active, true)).orderBy(asc(vehicles.label));
    // Other shifts at overlapping times already using each car.
    const sameDay = (await shiftsOn(db, [s.date])).filter((r) => r.id !== s.id && r.startsAt < s.endsAt && s.startsAt < r.endsAt);
    const kb = new InlineKeyboard();
    cars.forEach((v, i) => {
      const clash = sameDay.some((r) => r.vehicleLabel === v.label);
      kb.text(`${v.label === s.vehicleLabel ? "• " : ""}${v.label}${clash ? " ⚠️" : ""}`, `svs:${s.id}:${v.id}`);
      if (i % 2 === 1) kb.row();
    });
    kb.row().text("« Back", `ss:${s.id}`);
    await ctx.editMessageText(`Which car for ${shiftShort(s)}?\n⚠️ = already used by another shift at that time.`, { reply_markup: kb });
  });

  c.callbackQuery(/^svs:(\d+):(\d+)$/, async (ctx) => {
    const res = await setVehicle(db, Number(ctx.match[1]), Number(ctx.match[2]), ctx.driver!.id);
    if (!res) {
      await ctx.answerCallbackQuery({ text: "That shift or car no longer exists." });
      return;
    }
    await ctx.answerCallbackQuery({ text: res.changed ? `Now ${res.shift.vehicleLabel}` : "No change" });
    if (res.changed && isLive(res.shift) && res.shift.driverId) {
      const d = await getDriver(db, res.shift.driverId);
      if (d) await notify.dm(d, `🚗 Car change: ${dayLabel(res.shift.date)} your shift is now in ${res.shift.vehicleLabel}.`);
    }
    await showCard(ctx, res.shift.id, res.changed && res.shift.driverName && isLive(res.shift) ? `👍 ${res.shift.driverName} has been told.` : undefined);
  });

  // ------------------------------------------------------------ offer

  c.callbackQuery(/^so:(\d+)$/, async (ctx) => {
    const res = await offers.broadcast(Number(ctx.match[1]), ctx.driver!.id);
    if (res.kind === "not_open") {
      await ctx.answerCallbackQuery({ text: "That shift has a driver, isn't published, or already started.", show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery({ text: res.sent ? `Sent to ${res.sent}` : "Nobody new to send to" });
    const summary = offers.broadcastSummary(res.shift, res.sent, res.eligible.length);
    const msg = ctx.callbackQuery.message;
    if (msg?.text?.startsWith("✏️")) await showCard(ctx, res.shift.id, summary);
    else await ctx.editMessageText(summary);
  });

  return c;
}
