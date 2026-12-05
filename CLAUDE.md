# Taxi Shift Bot — Handoff for Claude Code

> **How to use:** put this file in an empty repo as `CLAUDE.md` (or paste it as your first message), then tell Claude Code:
> *"Read CLAUDE.md and build milestone 1. Stop after each milestone so I can test."*

---

## 1. What we're building

A Telegram bot that replaces the owner's phone calls for **driver shift scheduling** at a small taxi business in a small Alaska town.

- 9 drivers, 5 vehicles, 1 owner (admin).
- **Scheduling only.** No ride tracking, no fares, no payroll, no labor-law logic, no customer-facing features, no website.
- Customers keep calling the business phone as they do today. They never touch the bot.
- The owner and the drivers interact only through Telegram chats with the bot (buttons first, commands second).

### Shifts and staffing

| Shift | Time (local) | Mon–Fri drivers | Sat–Sun drivers |
|---|---|---|---|
| Morning | 06:00–14:00 | 2 | 1 |
| Mid-day | 10:00–18:00 | 1 | 1 |
| Evening | 14:00–22:00 | 2 | 1 |

31 driver-shifts per week.

### Fixed vehicle per slot (no vehicle conflicts, ever)

| Slot code | Days | Vehicle |
|---|---|---|
| M1 | Mon–Fri | Car 1 |
| M2 | Mon–Fri | Car 2 |
| D | Mon–Fri | Car 3 |
| E1 | Mon–Fri | Car 4 |
| E2 | Mon–Fri | Car 5 |
| M | Sat–Sun | Car 1 |
| D | Sat–Sun | Car 3 |
| E | Sat–Sun | Car 4 |

The owner can override a shift's vehicle (e.g. a car is in the shop).

---

## 2. Stack (decided — don't substitute)

- **Node 22 + TypeScript** (strict)
- **grammY** with **long polling** (no webhooks)
- **Postgres** via **Drizzle ORM** + drizzle-kit migrations
- **Luxon** for all date/time work
- **node-cron** running one `* * * * *` ticker inside the same process
- **zod** for env validation, **pino** for logs, **vitest** for tests
- **Hosting: Render** — one **Background Worker** (paid Starter, never the free tier: it sleeps) + one **paid Render Postgres** (free Postgres expires after 30 days)
- Exactly **one** running instance. Handle `SIGTERM` with `bot.stop()` so deploys don't cause Telegram 409 conflicts.

### Environment variables

```
BOT_TOKEN=            # from @BotFather
DATABASE_URL=         # Render Postgres internal URL
OWNER_TELEGRAM_ID=    # bootstraps the first admin
TIMEZONE=America/Anchorage
```

---

## 3. Time rules

- Business timezone: `America/Anchorage` (read from `TIMEZONE`).
- Store every instant as `timestamptz` in UTC. Build shift start/end from local wall-clock time with Luxon (`DateTime.fromObject({...}, { zone: TIMEZONE })`).
- Never encode "6pm reminder" as a cron expression. The ticker runs every minute and asks the database "what is due now?". This makes DST automatic.
- Week = Monday 00:00 to Sunday 23:59 local.

---

## 4. Data model

```
drivers        id, name, tg_user_id (bigint, unique, nullable until linked),
               invite_code (unique), is_admin (bool), active (bool),
               rotation_position (int, 0–8, nullable), created_at

vehicles       id, label ("Car 1"), active

slots          id, code ("M1","M2","D","E1","E2","M","E"),
               day_type ('weekday'|'weekend'), shift_type ('morning'|'midday'|'evening'),
               default_vehicle_id

shifts         id, date (local date), slot_id, shift_type,
               starts_at, ends_at (timestamptz),
               driver_id (nullable), vehicle_id,
               status ('draft'|'published'|'open'|'cancelled'),
               confirmed_at (nullable)
               UNIQUE (date, slot_id)

notifications  id, shift_id, driver_id, kind
               ('publish'|'reminder'|'reping'|'owner_unconfirmed'|'owner_unfilled'),
               sent_at, tg_message_id
               UNIQUE (shift_id, driver_id, kind)        -- idempotency

offers         id, shift_id, created_at, filled_by (nullable), filled_at
offer_messages offer_id, driver_id, tg_chat_id, tg_message_id

settings       key, value (jsonb)
               -- rotation_anchor_week (ISO date of a Monday)
               -- reminder_local_time ("18:00")

events         id, at, actor_driver_id (nullable = system), type, shift_id, payload jsonb
               -- full history: assigned, confirmed, cant_make_it, offered,
               -- taken, owner_override, vehicle_changed, published
```

`events` is the history log. Write to it from every state change.

---

## 5. Rota generation (template, not a solver)

Nine rotating "lines". Each driver has a `rotation_position` (0–8). In week `w` (weeks since `rotation_anchor_week`), a driver works line `((rotation_position + w) mod 9) + 1`.

| Line | Mon | Tue | Wed | Thu | Fri | Sat | Sun | Shifts |
|---|---|---|---|---|---|---|---|---|
| L1 | M1 | M1 | M1 | M1 | — | — | — | 4 |
| L2 | — | — | M2 | M2 | M1 | M | — | 4 |
| L3 | M2 | M2 | — | — | — | — | D | 3 |
| L4 | E1 | E1 | E1 | E1 | — | — | — | 4 |
| L5 | E2 | E2 | — | — | E1 | E | — | 4 |
| L6 | — | — | E2 | E2 | E2 | — | — | 3 |
| L7 | — | — | D | — | M2 | — | M | 3 |
| L8 | D | — | — | — | D | — | E | 3 |
| L9 | — | D | — | D | — | D | — | 3 |

Properties to enforce with tests: exact 2/1/2 weekday and 1/1/1 weekend coverage; nobody works an evening and then the next day's morning (this includes Sunday→Monday across the line shift); each driver gets 3–4 shifts per week.

If there aren't exactly 9 active drivers with positions, generate what you can and leave unmatched slots with `driver_id = NULL`. The owner fills them with `/assign`.

### `canWork(driver, shift)`: single eligibility function

Used by **every** assignment path (generator, offers, owner override warnings):
- driver is active and linked to Telegram
- no other shift on the same date
- not an evening the day before a morning shift (and not a morning the day after an evening shift)
- at most 5 shifts in that week

An owner override may break these rules. The bot warns, asks for confirmation, then logs `owner_override`.

---

## 6. Flows

### 6.1 Onboarding
1. Owner: `/adddriver Maria`. The bot creates the driver and replies with a personal link `t.me/<bot>?start=<invite_code>`.
2. Owner sends the link to Maria (or sets up her phone in person).
3. Maria taps it, then Start. The bot links `tg_user_id` and greets her.
4. `/relink Maria` issues a new code (new phone or new account).

**Decided (milestone 2):** the bot is closed to strangers. No self sign-up.
- Anyone who isn't a connected, active driver (or the owner) only ever sees "🔒 private bot, ask the owner for your personal link". Every other command and button is gated. Only `/id` (shows the caller's own id, for owner setup) answers strangers.
- Invite codes: 128-bit random, single use, expire after 7 days (`drivers.invite_expires_at`).
- `/adddriver` replies with a note for the owner plus a separate message to forward to the driver as-is.
- `/relink` disconnects the current Telegram account immediately (lost/stolen phone) and issues a new link. It also brings back removed drivers and replaces expired links.
- `/removedriver` deactivates, disconnects and kills any unused link. History stays.
- The owner gets a DM when a driver connects, or tries an expired link.

### 6.2 Weekly cycle
- **Thursday 12:00 local:** generate next week as `draft`. DM the owner a preview grid with **[✅ Publish]** and **[✏️ Edit]** (Edit opens the assign picker).
- **Saturday 12:00, if still a draft:** remind the owner.
- **Publish:** set `published` and DM each driver their week, e.g. `Mon 6a–2p · Car 1`. Also send the full grid to the owner.

### 6.3 Reminders and confirmation
- **Day before, 18:00 local:** DM the driver: `Tomorrow: Morning 6a–2p, Car 1` with **[✅ Confirm]** **[🚫 Can't make it]**.
- **Unconfirmed at 21:00 the day before:** re-ping the driver once.
- **Unconfirmed 2 hours before start:** alert the owner: `⚠️ Ali hasn't confirmed Tue Morning (Car 2)`.
- After a tap, edit the original message to show the result ("✅ Confirmed") so the old buttons disappear.

### 6.4 "Can't make it" → open shift
1. Set the shift to `open` with `driver_id = NULL`, log the event, and notify the owner.
2. Create an `offer`. DM every driver who passes `canWork` with **[🙋 Take shift]**.
3. First tap wins, in one atomic statement:
   `UPDATE shifts SET driver_id=$1, status='published', confirmed_at=now() WHERE id=$2 AND driver_id IS NULL`
   and check the row count.
4. Edit every other offer message to `Filled by Sam`. Tell the owner.
5. If still open 3 hours before start, alert the owner again (`owner_unfilled`).

### 6.5 Owner commands (admins only, checked by `tg_user_id`)
Each command works with no arguments by opening button pickers (day → slot → driver), so the owner rarely types.

| Command | Does |
|---|---|
| `/week` / `/week next` | Grid for this or next week, with ✅ next to confirmed shifts |
| `/who` | Today and tomorrow: who's on, confirmed or not, open shifts |
| `/assign` | Pick a shift and a driver (warns if `canWork` fails) |
| `/unassign` | Remove a driver from a shift, which becomes open |
| `/offer` | Push an open shift to eligible drivers |
| `/vehicle` | Change a shift's car |
| `/publish` | Publish next week's draft |
| `/adddriver <name>`, `/removedriver`, `/relink`, `/drivers` | Manage drivers |
| `/history <name>` | That driver's last 30 days of shifts and events |
| `/export` | Send CSVs (shifts and events) as Telegram documents |

### 6.6 Driver commands
`/myshifts` (this week and next), `/help`. Everything else is buttons.

---

### 6.7 Usability (decided after milestone 5)

The users aren't technical. Everything is tapping; the only typing is a
driver's name, and only when the bot asks for it.
- A persistent menu at the bottom of the chat. Owner: 👀 Today & tomorrow ·
  📅 Schedule · ✏️ Change a shift · 🆓 Open shifts · 👥 Drivers · ⚙️ More.
  Drivers: 📅 My shifts · ❓ Help. Slash commands still work as shortcuts but
  are never required, and messages never tell people to type a command.
- Step by step: "➕ Add a driver" asks for the name (force-reply); tapping a
  menu button cancels the question.
- Dates are picked on a week calendar (Mo–Su, ◀ ▶), never typed. Weeks are
  browsed with ◀ Previous / Next ▶.
- Plain wording: "Morning 6am–2pm", "Mon, Dec 7", "Car 1". History reads as
  sentences ("Peter couldn't make Tue, Dec 8 Morning").
- Testing tools (⚙️ More → 🧪 Test reminders) are buttons too, and are off in
  production.

## 7. Engineering rules

- **Callback data ≤ 64 bytes.** Use short prefixes: `c:<shiftId>` confirm, `x:<shiftId>` can't make it, `t:<offerId>` take, `p:<weekStart>` publish.
- **Idempotent sends:** insert the `notifications` row first (`ON CONFLICT DO NOTHING`), send only if it was inserted, then store `tg_message_id`.
- **Rate limits:** send broadcasts sequentially with roughly 50 ms between messages, and honour `retry_after` on 429 (use `@grammyjs/auto-retry`).
- **Ticker:** one function `tick(now)` that runs every due job. Keep it pure enough to unit-test with a fake clock.
- **Blocked bot:** if a driver blocked the bot (403), mark it, skip them, and tell the owner.
- **Backups:** Render paid Postgres backups, plus `/export` and an automatic weekly CSV to the owner every Monday.
- No secrets in code. No driver phone numbers shown in messages.

### Suggested layout
```
src/
  index.ts          bot + ticker bootstrap, SIGTERM handling
  env.ts
  db/schema.ts, db/client.ts, db/seed.ts   (vehicles, slots, settings)
  domain/time.ts        Luxon helpers (shift instants, week math)
  domain/rota.ts        template + generateWeek()
  domain/eligibility.ts canWork()
  domain/offers.ts      open/take logic
  jobs/tick.ts          due-job dispatcher
  bot/owner.ts, bot/driver.ts, bot/keyboards.ts, bot/format.ts
tests/
```

---

## 8. Milestones (stop after each one)

1. **Skeleton:** repo, env, Drizzle schema and migrations, seed (5 cars, 8 slots), bot replies to `/start`, owner bootstrap, deployed to Render.
2. **Drivers:** `/adddriver`, deep-link linking, `/drivers`, `/relink`, `/removedriver`.
3. **Rota:** `generateWeek()`, `canWork()`, the tests in §9, `/week`, the draft preview, Publish, the publish DMs.
4. **Reminders:** ticker, day-before reminder, Confirm button, re-ping, owner alert, `/who`.
5. **Open shifts:** Can't make it, offers, first-tap-wins, `/assign`, `/unassign`, `/offer`, `/vehicle`.
6. **History and backup:** `events` everywhere, `/history`, `/export`, weekly CSV.

## 9. Required tests

- Template coverage: every week of the 9-week cycle meets 2/1/2 and 1/1/1.
- Rest rule holds within each week and across every Sunday→Monday boundary of the cycle.
- `canWork` cases (same day, evening→morning, weekly cap, inactive, unlinked).
- Shift instants are correct in `America/Anchorage` across the March and November DST changes.
- Two concurrent "take" calls: exactly one wins.
- `tick()` is idempotent: running it twice at the same minute sends nothing twice.

## 10. Open questions for the owner (don't block on these; use the defaults)

- Do all 9 drivers have smartphones with Telegram and working data in town? *(Default: yes.)*
- Use the 9-week rotation, or his own fixed weekly pattern? *(Default: rotation. A fixed pattern is the same template with rotation turned off.)*
- Reminder time *(default 18:00 the day before)* and the "unconfirmed" alert lead time *(default 2 hours)*.
- Car names and the drivers' names and starting rotation order.
