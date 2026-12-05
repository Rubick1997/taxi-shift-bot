# Taxi Shift Bot

Telegram bot for driver shift scheduling. The full spec is in [CLAUDE.md](CLAUDE.md).

## Run it locally

Needs Node 22+ and Docker.

1. **Create a dev bot.** In Telegram, message @BotFather → `/newbot`. Use a
   separate bot for local testing from the one you'll deploy: two processes
   polling the same token kick each other off (Telegram 409).
2. **Configure.** `cp .env.example .env` and fill in `BOT_TOKEN` and
   `OWNER_TELEGRAM_ID`. If you don't know your Telegram id, put any number,
   start the bot, send it `/id`, then fix `.env` and restart.
3. **Start Postgres:** `npm run db:up` (Docker, port 5434).
4. **Start the bot:** `npm install` then `npm run dev`. Migrations and seed
   run automatically on boot.

## Testing from phones

Nothing to expose. The bot uses long polling: your laptop pulls updates from
Telegram, so phones on any network (Wi-Fi or cellular) can talk to it as long
as `npm run dev` is running. No tunnel, no LAN IP, no firewall changes.

Open `t.me/<your_dev_bot>` on the phone and tap Start. The bot stops
answering when your laptop sleeps or the process stops.

## Scripts

| Script | Does |
|---|---|
| `npm run dev` | Run with reload on file changes |
| `npm test` | Unit tests (vitest) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` / `npm start` | Compile to `dist/` and run it |
| `npm run db:up` / `db:down` | Local Postgres in Docker |
| `npm run db:generate` | New migration after editing `src/db/schema.ts` |
| `npm run db:migrate` / `db:seed` | Apply by hand (boot also does both) |
| `npm run db:studio` | Browse the database |

## Deploy (later)

`render.yaml` is a Render Blueprint: one paid Starter Background Worker and
one paid Postgres. Set `BOT_TOKEN` (the production bot) and
`OWNER_TELEGRAM_ID` in the Render dashboard.
