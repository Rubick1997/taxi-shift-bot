import type { Driver } from "../db/schema.js";
import type { ShiftDetail } from "../domain/confirm.js";
import { shiftFull } from "../bot/format/shift.js";
import type { Notifier } from "../bot/notify.js";
import type { Offers } from "./offers.js";
import type { PointChange } from "../domain/points.js";
import type { PointsService } from "./points.js";

export const isLive = (s: { status: string }) => s.status === "published" || s.status === "open";

export type Changes = ReturnType<typeof createChanges>;

/**
 * What happens around an owner's schedule change: drivers on a live
 * (published) shift are told, and leftover offer messages are closed.
 * Draft weeks are silent: drivers don't see drafts.
 */
export function createChanges(deps: { notify: Notifier; offers: Offers; points: PointsService }) {
  const { notify, offers, points } = deps;

  /** `pointChanges` come from assignDriver/unassignDriver; they're announced after the schedule news. */
  async function assigned(shift: ShiftDetail, added: Driver, removed?: Driver, pointChanges: PointChange[] = []) {
    if (!isLive(shift)) return false;
    await notify.dm(added, `📅 New shift for you: ${shiftFull(shift)}\n\nYou'll get a reminder the day before.`);
    if (removed) await notify.dm(removed, `ℹ️ You're no longer on ${shiftFull(shift)}. The owner changed the schedule.`);
    await offers.closeMessages(shift, added);
    await points.announce(pointChanges);
    return true;
  }

  async function unassigned(shift: ShiftDetail, removed: Driver, pointChange?: PointChange) {
    if (!isLive(shift)) return false;
    await notify.dm(removed, `ℹ️ You're no longer on ${shiftFull(shift)}. The owner changed the schedule.`);
    await points.announce(pointChange);
    return true;
  }

  return { assigned, unassigned };
}
