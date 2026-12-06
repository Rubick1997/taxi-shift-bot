import type { Db } from "../db/client.js";
import { getShift } from "../domain/confirm.js";
import { getDriver } from "../domain/drivers.js";
import { PAYOUT_DOLLARS, POINTS_PER_PAYOUT, dollarsFor, reachedPayout, type PointChange } from "../domain/points.js";
import type { Logger } from "../logger.js";
import { PAYOUT_RULE, pointsWord } from "../bot/format/driver.js";
import { shiftShort } from "../bot/format/shift.js";
import { markPaidKeyboard } from "../bot/ui/keyboards.js";
import type { Notifier } from "../bot/notify.js";

export type PointsService = ReturnType<typeof createPoints>;

/** Telling drivers (and, at 10, 20, …, the owner) about point changes. */
export function createPoints(deps: { db: Db; notify: Notifier; log: Logger }) {
  const { db, notify, log } = deps;

  async function announceOne(c: PointChange) {
    const driver = await getDriver(db, c.driverId);
    const shift = await getShift(db, c.shiftId);
    if (!driver || !shift) return;
    const what = shiftShort(shift);
    const text =
      c.delta > 0
        ? `⭐ +1 point for covering ${what}. You have ${pointsWord(c.balance)} (${PAYOUT_RULE}).`
        : `⭐ −1 point: you're no longer covering ${what}. You have ${pointsWord(c.balance)}.`;
    await notify.dm(driver, text);
    if (reachedPayout(c)) {
      await notify.toAdmins(
        `🎉 ${driver.name} has ${pointsWord(c.balance)} = $${dollarsFor(c.balance)}. After you pay ${driver.name}, tap 💵 Mark $${PAYOUT_DOLLARS} paid.`,
        { reply_markup: markPaidKeyboard(driver.id, "n") },
      );
    }
  }

  /**
   * Best effort: a failed message is logged and never breaks the take or
   * assign flow that earned the point (the ledger is already written).
   */
  async function announce(changes: (PointChange | undefined)[] | PointChange | undefined) {
    const list = (Array.isArray(changes) ? changes : [changes]).filter((c): c is PointChange => c !== undefined);
    for (const c of list) {
      try {
        await announceOne(c);
      } catch (err) {
        log.warn({ err, ...c }, "points message failed");
      }
    }
  }

  return { announce };
}
