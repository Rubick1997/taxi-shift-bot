import type { BotContext } from "./context.js";
import { MINUTE_MS } from "../util.js";

/**
 * "Ask, then wait for the answer" without the user typing a command and
 * its argument in one go. One pending question per user, kept in memory
 * (a restart just forgets it), expiring after 10 minutes.
 */
export type Pending = { kind: "add_driver_name" };

const TTL_MS = 10 * MINUTE_MS;
const pending = new Map<number, Pending & { expires: number }>();

export async function ask(ctx: BotContext, question: Pending, text: string, placeholder?: string) {
  pending.set(ctx.from!.id, { ...question, expires: Date.now() + TTL_MS });
  await ctx.reply(`${text}\n\n(Changed your mind? Tap any button in the menu.)`, {
    reply_markup: { force_reply: true, input_field_placeholder: placeholder },
  });
}

/** The user's open question, if still valid. */
export function waitingFor(userId: number): Pending | undefined {
  const p = pending.get(userId);
  if (!p) return undefined;
  if (p.expires < Date.now()) {
    pending.delete(userId);
    return undefined;
  }
  return p;
}

export function clearPending(userId: number) {
  pending.delete(userId);
}
