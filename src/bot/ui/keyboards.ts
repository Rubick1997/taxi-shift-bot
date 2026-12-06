import { InlineKeyboard } from "grammy";
import { PAYOUT_DOLLARS } from "../../domain/points.js";
import type { ShiftRow } from "../../domain/schedule.js";
import { SHIFT_NAME, dayLabel } from "../format/shift.js";
import type { Driver } from "../../db/schema.js";
import { cb } from "../callbacks.js";

// Callback data must stay ≤ 64 bytes. Prefix table: ../callbacks.ts.

export function driverPickerKeyboard(list: Driver[], prefix: string) {
  const kb = new InlineKeyboard();
  for (const d of list) kb.text(d.active ? d.name : `${d.name} (removed)`, `${prefix}:${d.id}`).row();
  return kb.text("Cancel", "x");
}

export const yesCancelKeyboard = (yes: string, data: string) =>
  new InlineKeyboard().text(yes, data).text("Cancel", "x");

export const shiftConfirmKeyboard = (shiftId: number) =>
  new InlineKeyboard().text("✅ Confirm", cb.confirm(shiftId)).text("🚫 Can't make it", cb.cantMake(shiftId));

export const takeKeyboard = (offerId: number) => new InlineKeyboard().text("🙋 Take shift", cb.take(offerId));

/** "💵 Mark $50 paid" (callback pq:<driver>:<origin>, origin n = from a notification). */
export const markPaidKeyboard = (driverId: number, origin: "n" | "p" | "l") =>
  new InlineKeyboard().text(`💵 Mark $${PAYOUT_DOLLARS} paid`, cb.markPaid(driverId, origin));

export const publishKeyboard = (weekStart: string) =>
  new InlineKeyboard().text("✅ Publish", cb.publish(weekStart)).text("✏️ Edit", cb.editWeek(weekStart));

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

export const backKeyboard = (data: string) => new InlineKeyboard().text("« Back", data);

export const allDriversKeyboard = () => new InlineKeyboard().text("« All drivers", cb.allDrivers);

/** "Yes, I can't make it" / "No, keep it" (backData = where "No" goes). */
export const cantMakeConfirmKeyboard = (shiftId: number, backData: string) =>
  new InlineKeyboard().text("🚫 Yes, I can't make it", cb.cantMakeYes(shiftId)).row().text("« No, keep it", backData);
