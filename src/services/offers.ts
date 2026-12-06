import { InlineKeyboard } from "grammy";
import type { Db } from "../db/client.js";
import type { Driver } from "../db/schema.js";
import type { ShiftDetail } from "../domain/confirm.js";
import { createOffer, offerMessagesFor, recordOfferMessage } from "../domain/offers.js";
import { claimOnce, releaseOnce } from "../domain/schedule.js";
import { and, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import { drivers, events, shifts } from "../db/schema.js";
import { getShift } from "../domain/confirm.js";
import type { Logger } from "../logger.js";
import { offerText, shiftFull, shiftShort } from "../bot/format.js";
import { BROADCAST_GAP_MS, type Notifier } from "../bot/notify.js";

/** Alert the owner when an open shift still has no driver this close to start. */
export const UNFILLED_ALERT_LEAD_MS = 3 * 3600_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const takeKeyboard = (offerId: number) => new InlineKeyboard().text("🙋 Take shift", `t:${offerId}`);

export type Offers = ReturnType<typeof createOffers>;

/** Offer broadcasting and the "filled" clean-up, shared by bot and ticker. */
export function createOffers(deps: { db: Db; notify: Notifier; log: Logger }) {
  const { db, notify, log } = deps;

  /**
   * Open the shift (if needed) and DM every eligible driver a Take button.
   * Drivers who already got this offer aren't messaged again.
   */
  async function broadcast(shiftId: number, actorId: number | null) {
    const res = await createOffer(db, shiftId, actorId);
    if (res.kind === "not_open") return res;
    const already = new Set((await offerMessagesFor(db, shiftId)).filter((m) => m.offerId === res.offerId).map((m) => m.driverId));
    let sent = 0;
    for (const d of res.eligible) {
      if (already.has(d.id)) continue;
      const msg = await notify.dm(d, offerText(res.shift), { reply_markup: takeKeyboard(res.offerId) });
      if (msg) {
        await recordOfferMessage(db, res.offerId, d.id, msg.chat.id, msg.message_id);
        sent++;
      }
      await sleep(BROADCAST_GAP_MS);
    }
    log.info({ shiftId, offerId: res.offerId, sent, eligible: res.eligible.length }, "offer broadcast");
    return { ...res, sent };
  }

  /**
   * After a shift is filled (taken or assigned), turn every other offer
   * message into "Filled by X" so nobody taps a dead button.
   */
  async function closeMessages(shift: ShiftDetail, filledBy: Driver, exceptMessageId?: number) {
    const msgs = await offerMessagesFor(db, shift.id);
    for (const m of msgs) {
      if (m.messageId === exceptMessageId) continue;
      const text = m.driverId === filledBy.id ? `✅ It's yours: ${shiftFull(shift)}` : `🆓 ${shiftFull(shift)}\n\nFilled by ${filledBy.name}.`;
      await notify.edit(m.chatId, m.messageId, text);
    }

    // Edits are silent in Telegram, so send a new message too: to the driver
    // who couldn't make it ("you're covered") and to everyone else who was
    // offered the shift ("nothing to do"). Once each; never to the taker.
    const dropped = await db
      .select({ id: events.actorDriverId })
      .from(events)
      .where(and(eq(events.shiftId, shift.id), eq(events.type, "cant_make_it")));
    const droppedIds = new Set(dropped.map((r) => r.id).filter((id): id is number => id !== null));
    const ids = [...new Set([...droppedIds, ...msgs.map((m) => m.driverId)])].filter((id) => id !== filledBy.id);
    if (!ids.length) return;
    const team = await db.select().from(drivers).where(inArray(drivers.id, ids));
    for (const [i, d] of team.entries()) {
      if (i > 0) await sleep(BROADCAST_GAP_MS);
      const text = droppedIds.has(d.id)
        ? `✅ Good news: ${filledBy.name} is covering your ${shiftShort(shift)}. You're all set.`
        : `✅ Covered: ${shiftShort(shift)} was taken by ${filledBy.name}. Nothing to do.`;
      try {
        await notify.dm(d, text);
      } catch (err) {
        log.warn({ err, driverId: d.id, shiftId: shift.id }, "covered notice failed");
      }
    }
  }

  /** Owner-facing summary after a broadcast. */
  function broadcastSummary(shift: ShiftDetail, sent: number, eligible: number) {
    if (eligible === 0) return `🆓 ${shiftShort(shift)} is open, but no driver can take it (rest rules or weekly limit). Open 🆓 Open shifts to pick someone anyway.`;
    return `📣 Offered ${shiftShort(shift)} to ${eligible} driver(s). First to tap gets it; I'll tell you who.` + (sent < eligible ? ` (${eligible - sent} already had it.)` : "");
  }

  /** Ticker job: open shifts starting within 3h get one owner alert each. */
  async function unfilledAlerts(now: Date): Promise<string[]> {
    const soon = new Date(now.getTime() + UNFILLED_ALERT_LEAD_MS);
    const rows = await db
      .select({ id: shifts.id })
      .from(shifts)
      .where(and(eq(shifts.status, "open"), isNull(shifts.driverId), gt(shifts.startsAt, now), lte(shifts.startsAt, soon)));
    const ran: string[] = [];
    for (const { id } of rows) {
      const key = `unfilled:${id}`;
      if (!(await claimOnce(db, key))) continue;
      try {
        const shift = (await getShift(db, id))!;
        const mins = Math.round((shift.startsAt.getTime() - now.getTime()) / 60_000);
        const when = mins >= 90 ? `${Math.round(mins / 60)}h` : `${mins} min`;
        await notify.toAdmins(`⚠️ Still no driver for ${shiftShort(shift)}. It starts in ${when}.

Open 🆓 Open shifts to pick someone or offer it again.`);
        ran.push("owner_unfilled");
      } catch (err) {
        await releaseOnce(db, key);
        log.error({ err, shiftId: id }, "unfilled alert failed; will retry");
      }
    }
    return ran;
  }

  return { broadcast, closeMessages, broadcastSummary, unfilledAlerts };
}
