import type { Db } from "../db/client.js";
import type { Logger } from "../logger.js";
import type { Notifier } from "../bot/notify.js";
import { createReminders } from "./reminders.js";
import { createWeekly } from "./weekly.js";
import { createOffers } from "./offers.js";
import { createChanges } from "./changes.js";
import { createPoints } from "./points.js";

export type Services = ReturnType<typeof createServices>;

/** Everything the ticker and the bot handlers share. */
export function createServices(deps: { db: Db; notify: Notifier; zone: string; log: Logger }) {
  const offers = createOffers(deps);
  const points = createPoints(deps);
  return {
    weekly: createWeekly(deps),
    reminders: createReminders(deps),
    offers,
    changes: createChanges({ notify: deps.notify, offers, points }),
    points,
    notify: deps.notify,
  };
}
