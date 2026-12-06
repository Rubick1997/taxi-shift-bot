import { REASON_TEXT, type Reason } from "../../domain/eligibility.js";
import { dayLabel, relDay, shiftFull, shiftWhat, type ShiftLike } from "./shift.js";

export const PRIVATE_BOT =
  "🔒 This is a private bot for our drivers.\n\nIf you drive for us, ask the owner for your personal link.";

/**
 * A message the owner can forward to the driver as-is. Includes a manual
 * fallback, because some apps and in-app browsers won't open t.me links.
 */
export function inviteMessage(name: string, botUsername: string, code: string, link: string): string {
  const first = name.split(" ")[0];
  return (
    `Hi ${first}! Tap the button below (or this link), then press Start, to get your taxi shifts and reminders in Telegram:\n\n${link}\n\n` +
    `If it doesn't open: in Telegram, search for @${botUsername}, open it and send:\n/start ${code}`
  );
}

export function reminderText(s: ShiftLike, now: Date, zone: string): string {
  return `🔔 ${relDay(s.date, now, zone)}: ${shiftWhat(s)}\n${dayLabel(s.date)}\n\nPlease confirm you'll be there.`;
}

export function repingText(s: ShiftLike, now: Date, zone: string): string {
  return `🔔 Still need your answer for ${relDay(s.date, now, zone).toLowerCase()}: ${shiftWhat(s)}\n${dayLabel(s.date)}`;
}

export function offerText(s: ShiftLike): string {
  return `🆓 Open shift: ${shiftFull(s)}\n\nWant it? The first driver to tap gets it.`;
}

/** "• Peter can't work two shifts in one day" lines for an override warning. */
export function overrideWhy(name: string, reasons: Reason[]): string {
  return reasons.map((r) => `• ${name} ${REASON_TEXT[r]}`).join("\n");
}
