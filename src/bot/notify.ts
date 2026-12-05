import { GrammyError, InputFile, type Api } from "grammy";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { drivers, type Driver } from "../db/schema.js";
import { reachableAdmins } from "../domain/drivers.js";
import type { Logger } from "../logger.js";

type SendOpts = Parameters<Api["sendMessage"]>[2];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Gap between messages in a broadcast, to stay well under Telegram limits. */
export const BROADCAST_GAP_MS = 50;

export type Notifier = ReturnType<typeof createNotifier>;

export function createNotifier(api: Api, db: Db, log: Logger) {
  const isBlocked = (err: unknown) => err instanceof GrammyError && err.error_code === 403;

  /** DM a driver. On 403 (they blocked the bot) mark them and tell the owner. */
  async function dm(driver: Driver, text: string, opts?: SendOpts) {
    if (!driver.tgUserId) return undefined;
    try {
      return await api.sendMessage(driver.tgUserId, text, opts);
    } catch (err) {
      if (!isBlocked(err)) throw err;
      log.warn({ driverId: driver.id }, "driver blocked the bot");
      if (!driver.blockedAt) {
        await db.update(drivers).set({ blockedAt: new Date() }).where(eq(drivers.id, driver.id));
        if (!driver.isAdmin) {
          await toAdmins(`⚠️ ${driver.name} has blocked the bot, so they won't get messages. Ask them to open the bot and tap Start.`);
        }
      }
      return undefined;
    }
  }

  /** Message a Telegram user who isn't a driver yet (sign-up flow). */
  async function dmUser(tgUserId: number, text: string, opts?: SendOpts) {
    try {
      return await api.sendMessage(tgUserId, text, opts);
    } catch (err) {
      if (!isBlocked(err)) throw err;
      log.warn({ tgUserId }, "user blocked the bot");
      return undefined;
    }
  }

  /** Send to every admin, one at a time. */
  async function toAdmins(text: string, opts?: SendOpts) {
    const admins = await reachableAdmins(db);
    for (const [i, admin] of admins.entries()) {
      if (i > 0) await sleep(BROADCAST_GAP_MS);
      await dm(admin, text, opts);
    }
  }

  /** Replace a sent message's text and drop its buttons. Best effort. */
  async function edit(chatId: number, messageId: number, text: string) {
    try {
      await api.editMessageText(chatId, messageId, text);
    } catch (err) {
      log.debug({ err, chatId, messageId }, "edit failed (deleted, unchanged or too old)");
    }
  }

  /** Send files (e.g. CSV backups) to every admin. */
  async function filesToAdmins(files: { name: string; data: string }[], caption: string) {
    const admins = await reachableAdmins(db);
    for (const admin of admins) {
      for (const [i, f] of files.entries()) {
        await api.sendDocument(admin.tgUserId!, new InputFile(Buffer.from(f.data, "utf8"), f.name), {
          caption: i === 0 ? caption : undefined,
        });
        await sleep(BROADCAST_GAP_MS);
      }
    }
  }

  return { dm, dmUser, toAdmins, edit, filesToAdmins };
}
