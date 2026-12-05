import type { Context } from "grammy";
import type { Driver } from "../db/schema.js";

export type BotContext = Context & {
  /** The linked driver row for ctx.from, if any (owner included). */
  driver?: Driver;
};
