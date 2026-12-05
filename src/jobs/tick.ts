import type { Db } from "../db/client.js";
import type { Logger } from "../logger.js";

export type TickDeps = { db: Db; log: Logger; zone: string };

/**
 * Runs every minute. Each job asks the database "what is due at `now`?"
 * and must be idempotent (notifications table), so running twice in the
 * same minute sends nothing twice. Jobs arrive in milestones 3–6.
 */
export async function tick(now: Date, deps: TickDeps): Promise<string[]> {
  const ran: string[] = [];
  deps.log.trace({ now: now.toISOString() }, "tick");
  return ran;
}
