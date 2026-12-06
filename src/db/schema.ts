import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  serial,
  smallint,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";

export const dayType = pgEnum("day_type", ["weekday", "weekend"]);
export const shiftType = pgEnum("shift_type", ["morning", "midday", "evening"]);
export const shiftStatus = pgEnum("shift_status", ["draft", "published", "open", "cancelled"]);
export const notificationKind = pgEnum("notification_kind", [
  "publish",
  "reminder",
  "reping",
  "owner_unconfirmed",
  "owner_unfilled",
]);

const tsz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const drivers = pgTable("drivers", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  // Telegram user ids fit in 52 bits, so a JS number is safe.
  tgUserId: bigint("tg_user_id", { mode: "number" }).unique(),
  // One-time personal link code (t.me/<bot>?start=<code>). Cleared when used.
  inviteCode: text("invite_code").unique(),
  inviteExpiresAt: tsz("invite_expires_at"),
  isAdmin: boolean("is_admin").notNull().default(false),
  active: boolean("active").notNull().default(true),
  // Legacy: the old 9-line rotation. Unused since regular shifts replaced it;
  // kept (with its unique constraint) so the migration stays non-destructive.
  rotationPosition: integer("rotation_position"),
  // Set when Telegram returns 403 (driver blocked the bot); cleared on /start.
  blockedAt: tsz("blocked_at"),
  createdAt: tsz("created_at").notNull().defaultNow(),
},
  // Legacy (see rotationPosition).
  (t) => [unique("drivers_rotation_position_uq").on(t.rotationPosition)],
);

export const vehicles = pgTable("vehicles", {
  id: serial("id").primaryKey(),
  label: text("label").notNull().unique(),
  active: boolean("active").notNull().default(true),
});

export const slots = pgTable(
  "slots",
  {
    id: serial("id").primaryKey(),
    code: text("code").notNull(),
    dayType: dayType("day_type").notNull(),
    shiftType: shiftType("shift_type").notNull(),
    defaultVehicleId: integer("default_vehicle_id")
      .notNull()
      .references(() => vehicles.id),
  },
  // "D" exists on both weekdays and weekends, so the code alone isn't unique.
  (t) => [unique("slots_code_day_type_uq").on(t.code, t.dayType)],
);

export const shifts = pgTable(
  "shifts",
  {
    id: serial("id").primaryKey(),
    date: date("date", { mode: "string" }).notNull(), // local business date, YYYY-MM-DD
    slotId: integer("slot_id")
      .notNull()
      .references(() => slots.id),
    shiftType: shiftType("shift_type").notNull(),
    startsAt: tsz("starts_at").notNull(),
    endsAt: tsz("ends_at").notNull(),
    driverId: integer("driver_id").references(() => drivers.id),
    vehicleId: integer("vehicle_id")
      .notNull()
      .references(() => vehicles.id),
    status: shiftStatus("status").notNull().default("draft"),
    confirmedAt: tsz("confirmed_at"),
  },
  (t) => [
    unique("shifts_date_slot_uq").on(t.date, t.slotId),
    index("shifts_starts_at_idx").on(t.startsAt),
    index("shifts_driver_date_idx").on(t.driverId, t.date),
  ],
);

export const notifications = pgTable(
  "notifications",
  {
    id: serial("id").primaryKey(),
    shiftId: integer("shift_id")
      .notNull()
      .references(() => shifts.id, { onDelete: "cascade" }),
    driverId: integer("driver_id")
      .notNull()
      .references(() => drivers.id),
    kind: notificationKind("kind").notNull(),
    sentAt: tsz("sent_at").notNull().defaultNow(),
    tgMessageId: bigint("tg_message_id", { mode: "number" }),
  },
  (t) => [unique("notifications_idem_uq").on(t.shiftId, t.driverId, t.kind)],
);

export const offers = pgTable(
  "offers",
  {
    id: serial("id").primaryKey(),
    shiftId: integer("shift_id")
      .notNull()
      .references(() => shifts.id, { onDelete: "cascade" }),
    createdAt: tsz("created_at").notNull().defaultNow(),
    filledBy: integer("filled_by").references(() => drivers.id),
    filledAt: tsz("filled_at"),
  },
  // Postgres doesn't index FK columns; offers are looked up (and cascaded) by shift.
  (t) => [index("offers_shift_idx").on(t.shiftId)],
);

export const offerMessages = pgTable(
  "offer_messages",
  {
    offerId: integer("offer_id")
      .notNull()
      .references(() => offers.id, { onDelete: "cascade" }),
    driverId: integer("driver_id")
      .notNull()
      .references(() => drivers.id),
    tgChatId: bigint("tg_chat_id", { mode: "number" }).notNull(),
    tgMessageId: bigint("tg_message_id", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.offerId, t.driverId] })],
);

/**
 * "Do this once" keys for jobs that aren't tied to one shift, e.g.
 * "preview:2027-01-11" or "publish:2027-01-11:7". Insert first, act only if
 * the insert happened: the ticker can run twice without sending twice.
 */
export const jobRuns = pgTable("job_runs", {
  key: text("key").primaryKey(),
  at: tsz("at").notNull().defaultNow(),
});

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
});

export const events = pgTable(
  "events",
  {
    id: serial("id").primaryKey(),
    at: tsz("at").notNull().default(sql`now()`),
    actorDriverId: integer("actor_driver_id").references(() => drivers.id), // null = system
    type: text("type").notNull(),
    shiftId: integer("shift_id").references(() => shifts.id, { onDelete: "set null" }),
    payload: jsonb("payload").notNull().default({}),
  },
  (t) => [
    index("events_at_idx").on(t.at),
    index("events_shift_idx").on(t.shiftId),
    // /history <driver> filters by actor.
    index("events_actor_idx").on(t.actorDriverId),
  ],
);

/**
 * A driver's repeating weekly pattern ("regular shifts"): every week is
 * built from these. weekday is 1=Mon..7=Sun (Luxon/ISO numbering).
 */
export const regularShifts = pgTable(
  "regular_shifts",
  {
    id: serial("id").primaryKey(),
    driverId: integer("driver_id")
      .notNull()
      .references(() => drivers.id, { onDelete: "cascade" }),
    weekday: smallint("weekday").notNull(),
    shiftType: shiftType("shift_type").notNull(),
    createdAt: tsz("created_at").notNull().defaultNow(),
  },
  (t) => [
    unique("regular_shifts_driver_day_type_uq").on(t.driverId, t.weekday, t.shiftType),
    check("regular_shifts_weekday_ck", sql`${t.weekday} between 1 and 7`),
  ],
);

/**
 * Points ledger: +1 for covering an empty live shift, -1 when that cover
 * is undone, -10 when the owner marks $50 paid. Balance = sum(delta).
 */
export const points = pgTable(
  "points",
  {
    id: serial("id").primaryKey(),
    driverId: integer("driver_id")
      .notNull()
      .references(() => drivers.id),
    delta: integer("delta").notNull(),
    reason: text("reason").notNull(), // covered | cover_undone | paid
    shiftId: integer("shift_id").references(() => shifts.id, { onDelete: "set null" }),
    actorDriverId: integer("actor_driver_id").references(() => drivers.id),
    at: tsz("at").notNull().defaultNow(),
  },
  (t) => [index("points_driver_idx").on(t.driverId), index("points_shift_idx").on(t.shiftId)],
);

export type Driver = typeof drivers.$inferSelect;
export type Vehicle = typeof vehicles.$inferSelect;
export type Slot = typeof slots.$inferSelect;
export type Shift = typeof shifts.$inferSelect;
