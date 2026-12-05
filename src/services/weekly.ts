import { DateTime } from "luxon";
import { InlineKeyboard } from "grammy";
import { and, eq, isNotNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { drivers } from "../db/schema.js";
import { claimOnce, driverShifts, publishWeek, releaseOnce, stateOf, weekShifts } from "../domain/schedule.js";
import type { Logger } from "../logger.js";
import { driverWeek, weekGrid } from "../bot/format.js";
import { BROADCAST_GAP_MS, type Notifier } from "../bot/notify.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const publishKeyboard = (weekStart: string) =>
  new InlineKeyboard().text("✅ Publish", `p:${weekStart}`).text("✏️ Edit", `ed:${weekStart}`);

export type Weekly = ReturnType<typeof createWeekly>;

/** Week-level actions shared by the ticker and the owner's buttons. */
export function createWeekly(deps: { db: Db; notify: Notifier; zone: string; log: Logger }) {
  const { db, notify, zone, log } = deps;

  async function grid(weekStart: string) {
    const rows = await weekShifts(db, weekStart, zone);
    const state = stateOf(rows);
    return { rows, state, text: weekGrid(rows, weekStart, state) };
  }

  /** Run `work` once per key; if it throws, release the key so it's retried. */
  async function once(key: string, work: () => Promise<void>): Promise<boolean> {
    if (!(await claimOnce(db, key))) return false;
    try {
      await work();
      return true;
    } catch (err) {
      await releaseOnce(db, key);
      throw err;
    }
  }

  /** Draft preview with a Publish button, to every admin. */
  async function sendPreview(weekStart: string, intro = "📝 Next week's schedule is ready for review.") {
    const { text, state } = await grid(weekStart);
    if (state !== "draft") return false;
    await notify.toAdmins(`${intro}\n\n${text}`, { reply_markup: publishKeyboard(weekStart) });
    return true;
  }

  /**
   * Publish a draft week and DM every connected driver their shifts. Safe to
   * call again: drivers already told about this week are skipped.
   */
  async function publish(weekStart: string, actorId: number | null) {
    const changed = await publishWeek(db, weekStart, zone, actorId);
    const { state, text } = await grid(weekStart);
    if (state !== "published") return { changed, notified: 0 };

    const to = DateTime.fromISO(weekStart).plus({ days: 6 }).toISODate()!;
    const team = await db
      .select()
      .from(drivers)
      .where(and(eq(drivers.isAdmin, false), eq(drivers.active, true), isNotNull(drivers.tgUserId)));
    let notified = 0;
    for (const d of team) {
      const sent = await once(`publish:${weekStart}:${d.id}`, async () => {
        const mine = await driverShifts(db, d.id, weekStart, to);
        await notify.dm(d, driverWeek(mine, weekStart));
      });
      if (sent) {
        notified++;
        await sleep(BROADCAST_GAP_MS);
      }
    }
    await once(`publish_grid:${weekStart}`, () => notify.toAdmins(`📣 Published. ${notified} driver(s) got their shifts.\n\n${text}`));
    log.info({ weekStart, changed, notified }, "week published");
    return { changed, notified };
  }

  return { grid, once, sendPreview, publish };
}
