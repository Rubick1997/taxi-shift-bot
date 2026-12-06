import { DateTime } from "luxon";
import { and, eq, gt, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { drivers, notifications, shifts, settings } from "../db/schema.js";
import { getShift, type ShiftDetail } from "../domain/confirm.js";
import type { Logger } from "../logger.js";
import { reminderText, repingText } from "../bot/format/messages.js";
import { shiftShort } from "../bot/format/shift.js";
import { shiftConfirmKeyboard } from "../bot/ui/keyboards.js";
import { BROADCAST_GAP_MS, type Notifier } from "../bot/notify.js";
import { HOUR_MS, MINUTE_MS, sleep } from "../util.js";

/** Local time of the re-ping on the day before, if still unconfirmed. */
export const REPING_LOCAL = { hour: 21, minute: 0 };
/** Alert the owner this long before an unconfirmed shift starts. */
export const OWNER_ALERT_LEAD_MS = 2 * HOUR_MS;
/** Don't re-ping sooner than this after the first reminder (e.g. catching up). */
const MIN_REPING_GAP_MS = 30 * MINUTE_MS;

type Kind = "reminder" | "reping" | "owner_unconfirmed";


export type Reminders = ReturnType<typeof createReminders>;

export function createReminders(deps: { db: Db; notify: Notifier; zone: string; log: Logger }) {
  const { db, notify, zone, log } = deps;

  async function reminderTime(): Promise<{ hour: number; minute: number }> {
    const [row] = await db.select().from(settings).where(eq(settings.key, "reminder_local_time"));
    const m = typeof row?.value === "string" ? /^(\d{1,2}):(\d{2})$/.exec(row.value) : null;
    return m ? { hour: Number(m[1]), minute: Number(m[2]) } : { hour: 18, minute: 0 };
  }

  /**
   * Claim (shift, driver, kind) in `notifications`, then send. Only the
   * first claim sends, so double ticks and restarts never duplicate. If the
   * send throws (network), the claim is released so the next tick retries.
   */
  async function sendOnce(
    now: Date,
    shiftId: number,
    driverId: number,
    kind: Kind,
    send: () => Promise<number | undefined>,
  ) {
    const [claim] = await db
      .insert(notifications)
      .values({ shiftId, driverId, kind, sentAt: now }) // the tick's clock, not the DB's
      .onConflictDoNothing()
      .returning({ id: notifications.id });
    if (!claim) return false;
    try {
      const msgId = await send();
      if (msgId) await db.update(notifications).set({ tgMessageId: msgId }).where(eq(notifications.id, claim.id));
      return true;
    } catch (err) {
      await db.delete(notifications).where(eq(notifications.id, claim.id));
      log.error({ err, shiftId, kind }, "send failed; will retry next tick");
      return false;
    }
  }

  /** Runs every minute from tick(). Returns the kinds it sent. */
  async function run(now: Date): Promise<string[]> {
    const ran: string[] = [];
    // Unconfirmed, assigned, published shifts starting in the next ~2 days.
    const horizon = new Date(now.getTime() + 48 * HOUR_MS);
    const rows = await db
      .select({ id: shifts.id, driverId: shifts.driverId, date: shifts.date, startsAt: shifts.startsAt })
      .from(shifts)
      .where(
        and(
          eq(shifts.status, "published"),
          isNotNull(shifts.driverId),
          isNull(shifts.confirmedAt),
          gt(shifts.startsAt, now),
          lte(shifts.startsAt, horizon),
        ),
      );
    // The query already filters on driver_id IS NOT NULL; narrow the type to match.
    const due = rows.flatMap(({ driverId, ...s }) => (driverId === null ? [] : [{ ...s, driverId }]));
    if (!due.length) return ran;

    const at = await reminderTime();
    const team = await db.select().from(drivers).where(inArray(drivers.id, [...new Set(due.map((s) => s.driverId))]));
    const byId = new Map(team.map((d) => [d.id, d]));
    const sent = await db
      .select()
      .from(notifications)
      .where(inArray(notifications.shiftId, due.map((s) => s.id)));
    const sentAt = (shiftId: number, driverId: number, kind: Kind) =>
      sent.find((n) => n.shiftId === shiftId && n.driverId === driverId && n.kind === kind)?.sentAt;

    for (const s of due) {
      const driver = byId.get(s.driverId);
      if (!driver) continue;
      const dayBefore = DateTime.fromISO(s.date, { zone }).minus({ days: 1 });
      const reminderAt = dayBefore.set({ ...at, second: 0, millisecond: 0 }).toJSDate();
      const repingAt = dayBefore.set({ ...REPING_LOCAL, second: 0, millisecond: 0 }).toJSDate();
      const ownerAt = new Date(s.startsAt.getTime() - OWNER_ALERT_LEAD_MS);
      const detail = async () => (await getShift(db, s.id))!;

      const dmWithButtons = (kind: "reminder" | "reping", text: (d: ShiftDetail) => string) =>
        sendOnce(now, s.id, driver.id, kind, async () => {
          const msg = await notify.dm(driver, text(await detail()), { reply_markup: shiftConfirmKeyboard(s.id) });
          return msg?.message_id;
        });

      if (now >= reminderAt && !sentAt(s.id, driver.id, "reminder")) {
        if (await dmWithButtons("reminder", (d) => reminderText(d, now, zone))) ran.push("reminder");
        await sleep(BROADCAST_GAP_MS);
        continue; // re-ping at the earliest on a later tick
      }

      const first = sentAt(s.id, driver.id, "reminder");
      if (
        now >= repingAt &&
        first &&
        now.getTime() - first.getTime() >= MIN_REPING_GAP_MS &&
        !sentAt(s.id, driver.id, "reping")
      ) {
        if (await dmWithButtons("reping", (d) => repingText(d, now, zone))) ran.push("reping");
        await sleep(BROADCAST_GAP_MS);
      }

      if (now >= ownerAt && !sentAt(s.id, driver.id, "owner_unconfirmed")) {
        const ok = await sendOnce(now, s.id, driver.id, "owner_unconfirmed", async () => {
          await notify.toAdmins(`⚠️ ${driver.name} hasn't confirmed ${shiftShort(await detail())}.`);
          return undefined;
        });
        if (ok) ran.push("owner_unconfirmed");
      }
    }
    return ran;
  }

  /** Telegram message ids of a shift's reminder/re-ping, to clean up buttons. */
  async function reminderMessages(shiftId: number) {
    return db
      .select({ driverId: notifications.driverId, tgMessageId: notifications.tgMessageId })
      .from(notifications)
      .where(and(eq(notifications.shiftId, shiftId), inArray(notifications.kind, ["reminder", "reping"]), isNotNull(notifications.tgMessageId)));
  }

  return { run, reminderMessages };
}
