import type { Message } from "grammy/types";
import type { Driver } from "../../src/db/schema.js";
import type { Notifier } from "../../src/bot/notify.js";
import type { Db } from "../../src/db/client.js";
import { createServices } from "../../src/services/index.js";
import { createLogger } from "../../src/logger.js";

export const silentLog = createLogger("silent", false);

/** Records every message instead of calling Telegram. */
export function fakeNotifier() {
  const sent: { to: string; text: string; buttons: string[] }[] = [];
  const edits: { chatId: number; messageId: number; text: string }[] = [];
  const files: { name: string; data: string; caption: string }[] = [];
  let nextId = 1;
  const buttons = (opts: unknown) =>
    (((opts as { reply_markup?: { inline_keyboard?: { callback_data?: string }[][] } })?.reply_markup?.inline_keyboard ?? [])
      .flat()
      .map((b) => b.callback_data ?? ""));
  const notify: Notifier = {
    dm: async (d: Driver, text: string, opts?: unknown) => {
      sent.push({ to: d.name, text, buttons: buttons(opts) });
      return { message_id: nextId++, chat: { id: d.tgUserId ?? 0 } } as Message.TextMessage;
    },
    dmUser: async () => undefined,
    toAdmins: async (text: string, opts?: unknown) => {
      sent.push({ to: "admins", text, buttons: buttons(opts) });
    },
    edit: async (chatId: number, messageId: number, text: string) => {
      edits.push({ chatId, messageId, text });
    },
    filesToAdmins: async (fs: { name: string; data: string }[], caption: string) => {
      files.push(...fs.map((f) => ({ ...f, caption })));
    },
  };
  return { notify, sent, edits, files };
}

/** Services + tick deps wired to a fake notifier. */
export function fakeDeps(db: Db, zone: string) {
  const { notify, sent, edits, files } = fakeNotifier();
  const services = createServices({ db, notify, zone, log: silentLog });
  return { deps: { db, log: silentLog, zone, ...services }, sent, edits, files, services };
}
