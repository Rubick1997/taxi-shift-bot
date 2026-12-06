import cron from "node-cron";
import { GrammyError } from "grammy";
import { loadEnv } from "./env.js";
import { createLogger } from "./logger.js";
import { createDb } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { seed } from "./db/seed.js";
import { bootstrapOwner } from "./domain/owner.js";
import { createBot, registerCommands } from "./bot/index.js";
import { tick } from "./jobs/tick.js";

const env = loadEnv();
const log = createLogger(env.LOG_LEVEL, env.NODE_ENV !== "production");
const { db, pool } = createDb(env.DATABASE_URL);

await runMigrations(db);
await seed(db, env.TIMEZONE);
const owner = await bootstrapOwner(db, env.OWNER_TELEGRAM_ID);
log.info({ ownerDriverId: owner.driver.id, created: owner.created }, "owner ready");

const { bot, services } = createBot(env.BOT_TOKEN, db, log, env.TIMEZONE, {
  allowSimulate: env.NODE_ENV !== "production",
});
try {
  await registerCommands(bot, db, log);
} catch (err) {
  if (err instanceof GrammyError && err.error_code === 401) {
    log.fatal("Telegram rejected BOT_TOKEN (401). Copy it again from @BotFather.");
    await pool.end();
    process.exit(1);
  }
  throw err;
}

let ticking = false;
const ticker = cron.schedule("* * * * *", async () => {
  if (ticking) return; // never overlap ticks
  ticking = true;
  try {
    await tick(new Date(), { db, log, zone: env.TIMEZONE, ...services });
  } catch (err) {
    log.error({ err }, "tick failed");
  } finally {
    ticking = false;
  }
});

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, "shutting down");
  let code = 0;
  try {
    await ticker.stop();
    // Stop long polling first so the next instance doesn't get a 409.
    await bot.stop();
    await pool.end();
  } catch (err) {
    log.error({ err }, "error during shutdown");
    code = 1;
  }
  process.exit(code);
}
// A stray rejection must not silently kill (or wedge) the single poller.
process.on("unhandledRejection", (err) => log.error({ err }, "unhandled rejection"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));

await bot.start({
  // Don't replay messages sent while the bot was down for a long time.
  drop_pending_updates: false,
  allowed_updates: ["message", "callback_query"],
  onStart: (me) => log.info({ username: me.username, tz: env.TIMEZONE }, `bot @${me.username} polling`),
});
