import type { Context } from "grammy";
import type { Driver } from "../db/schema.js";

export type BotContext = Context & {
  /** The linked driver row for ctx.from, if any (owner included). */
  driver?: Driver;
};

/** The linked driver for this update; throws if the attach middleware didn't set one. */
export function me(ctx: BotContext): Driver {
  if (!ctx.driver) throw new Error("me(): no linked driver on this update (is the handler behind the gate?)");
  return ctx.driver;
}
