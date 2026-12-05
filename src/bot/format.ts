import { DateTime } from "luxon";
import type { Driver } from "../db/schema.js";

export const PRIVATE_BOT =
  "🔒 This is a private bot for our drivers.\n\nIf you drive for us, ask the owner for your personal link.";

export function shortDate(d: Date, zone: string): string {
  return DateTime.fromJSDate(d, { zone }).toFormat("ccc LLL d");
}

export function driverStatus(d: Driver, zone: string, now = new Date()): string {
  if (d.tgUserId) return d.blockedAt ? "⛔ blocked the bot" : "✅ connected";
  if (d.inviteCode && d.inviteExpiresAt && d.inviteExpiresAt > now) {
    return `⏳ link not used yet (until ${shortDate(d.inviteExpiresAt, zone)})`;
  }
  return "⌛ link expired, use /relink";
}

export function driverLine(d: Driver, i: number, zone: string): string {
  const pos = d.rotationPosition === null ? "" : ` · line ${d.rotationPosition + 1}`;
  return `${i + 1}. ${d.name} — ${driverStatus(d, zone)}${pos}`;
}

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
