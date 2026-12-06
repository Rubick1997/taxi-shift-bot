import { DateTime } from "luxon";
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { drivers, events, jobRuns, shifts, slots, vehicles } from "../db/schema.js";
import { planWeek, schedulablePattern } from "./regular.js";
import { shiftInstants, weekDates, weekStartOf, type ShiftType } from "./time.js";

// ---------------------------------------------------------------- once

/** Claim a one-time job key. True only for the first caller. */
export async function claimOnce(db: Db, key: string): Promise<boolean> {
  const rows = await db.insert(jobRuns).values({ key }).onConflictDoNothing().returning();
  return rows.length > 0;
}

/** Undo a claim when the work failed, so the next tick retries. */
export async function releaseOnce(db: Db, key: string) {
  await db.delete(jobRuns).where(eq(jobRuns.key, key));
}

export function nextWeekStart(now: Date, zone: string): string {
  return DateTime.fromISO(weekStartOf(now, zone)).plus({ weeks: 1 }).toISODate()!;
}

// ---------------------------------------------------------------- reading

export type ShiftRow = {
  id: number;
  date: string;
  code: string;
  shiftType: ShiftType;
  status: "draft" | "published" | "open" | "cancelled";
  startsAt: Date;
  endsAt: Date;
  driverId: number | null;
  driverName: string | null;
  vehicleLabel: string;
  confirmedAt: Date | null;
};

const SLOT_ORDER = ["M1", "M2", "M", "D", "E1", "E2", "E"];

function sortRows(rows: ShiftRow[]) {
  return rows.sort((a, b) => a.date.localeCompare(b.date) || SLOT_ORDER.indexOf(a.code) - SLOT_ORDER.indexOf(b.code));
}

function rowsQuery(db: Db) {
  return db
    .select({
      id: shifts.id,
      date: shifts.date,
      code: slots.code,
      shiftType: shifts.shiftType,
      status: shifts.status,
      startsAt: shifts.startsAt,
      endsAt: shifts.endsAt,
      driverId: shifts.driverId,
      driverName: drivers.name,
      vehicleLabel: vehicles.label,
      confirmedAt: shifts.confirmedAt,
    })
    .from(shifts)
    .innerJoin(slots, eq(slots.id, shifts.slotId))
    .innerJoin(vehicles, eq(vehicles.id, shifts.vehicleId))
    .leftJoin(drivers, eq(drivers.id, shifts.driverId));
}

/** All non-cancelled shifts of a week, in display order. */
export async function weekShifts(db: Db, weekStart: string, zone: string): Promise<ShiftRow[]> {
  const days = weekDates(weekStart, zone);
  const rows = await rowsQuery(db).where(
    and(gte(shifts.date, days[0]!), lte(shifts.date, days[6]!), ne(shifts.status, "cancelled")),
  );
  return sortRows(rows);
}

/** Non-cancelled shifts on specific local dates, in display order. */
export async function shiftsOn(db: Db, dates: string[]): Promise<ShiftRow[]> {
  const rows = await rowsQuery(db).where(and(inArray(shifts.date, dates), ne(shifts.status, "cancelled")));
  return sortRows(rows);
}

/** The next unconfirmed, assigned, published shifts (for /simulate hints). */
export async function upcomingUnconfirmed(db: Db, now: Date, limit = 3): Promise<ShiftRow[]> {
  const rows = await rowsQuery(db)
    .where(and(eq(shifts.status, "published"), isNotNull(shifts.driverId), isNull(shifts.confirmedAt), gt(shifts.startsAt, now)))
    .orderBy(asc(shifts.startsAt))
    .limit(limit);
  return rows;
}

/** A driver's published (or open-but-theirs) shifts between two dates. */
export async function driverShifts(db: Db, driverId: number, from: string, to: string): Promise<ShiftRow[]> {
  const rows = await rowsQuery(db).where(
    and(
      eq(shifts.driverId, driverId),
      eq(shifts.status, "published"),
      gte(shifts.date, from),
      lte(shifts.date, to),
    ),
  );
  return sortRows(rows);
}

/** A driver's shifts between two dates in any live or draft state (for the owner). */
export async function driverUpcoming(db: Db, driverId: number, from: string, to: string): Promise<ShiftRow[]> {
  const rows = await rowsQuery(db).where(
    and(eq(shifts.driverId, driverId), ne(shifts.status, "cancelled"), gte(shifts.date, from), lte(shifts.date, to)),
  );
  return sortRows(rows);
}

export type WeekState = "none" | "draft" | "published";

export function stateOf(rows: { status: string }[]): WeekState {
  if (!rows.length) return "none";
  return rows.some((r) => r.status === "draft") ? "draft" : "published";
}

// ---------------------------------------------------------------- generating

export type GenerateResult =
  | { kind: "created"; filled: number; empty: number }
  | { kind: "exists" } // a draft is already there
  | { kind: "published" }; // too late, already published

/**
 * Build a week from the drivers' regular shifts as a draft. With `replaceDraft`,
 * an existing draft (not yet published) is thrown away and rebuilt.
 */
export async function generateWeek(
  db: Db,
  weekStart: string,
  zone: string,
  opts: { replaceDraft?: boolean; actorId?: number | null } = {},
): Promise<GenerateResult> {
  const days = weekDates(weekStart, zone);
  return db.transaction(async (tx) => {
    // One generator at a time (the ticker and the /generate command can race).
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('generate-week'))`);

    const existing = await tx
      .select({ id: shifts.id, status: shifts.status })
      .from(shifts)
      .where(and(gte(shifts.date, days[0]!), lte(shifts.date, days[6]!)));
    const state = stateOf(existing.filter((s) => s.status !== "cancelled"));
    if (state === "published") return { kind: "published" } as const;
    if (state === "draft" && !opts.replaceDraft) return { kind: "exists" } as const;
    if (existing.length) {
      await tx.delete(shifts).where(inArray(shifts.id, existing.map((s) => s.id)));
    }

    // No rest/cap filtering: the owner approved each pattern when saving it.
    const plan = planWeek(days, await schedulablePattern(tx));

    const slotRows = await tx.select().from(slots);
    const slotId = (code: string, dayType: string) => {
      const s = slotRows.find((r) => r.code === code && r.dayType === dayType);
      if (!s) throw new Error(`slot ${code}/${dayType} missing`);
      return s;
    };

    await tx
      .insert(shifts)
      .values(
        plan.map((p) => {
          const slot = slotId(p.code, p.dayType);
          return {
            date: p.date,
            slotId: slot.id,
            shiftType: p.shiftType,
            ...shiftInstants(p.date, p.shiftType, zone),
            driverId: p.driverId,
            vehicleId: slot.defaultVehicleId,
            status: "draft" as const,
          };
        }),
      )
      .onConflictDoNothing();

    const filled = plan.filter((p) => p.driverId !== null).length;
    await tx.insert(events).values({
      actorDriverId: opts.actorId ?? null,
      type: "week_generated",
      payload: { weekStart, filled, empty: plan.length - filled, replaced: existing.length > 0 },
    });
    return { kind: "created", filled, empty: plan.length - filled } as const;
  });
}

// ---------------------------------------------------------------- publishing

/** Draft → published. Returns how many shifts changed (0 = nothing to publish). */
export async function publishWeek(db: Db, weekStart: string, zone: string, actorId: number | null) {
  const days = weekDates(weekStart, zone);
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(shifts)
      .set({ status: "published" })
      .where(and(gte(shifts.date, days[0]!), lte(shifts.date, days[6]!), eq(shifts.status, "draft")))
      .returning({ id: shifts.id });
    if (rows.length) {
      await tx.insert(events).values({ actorDriverId: actorId, type: "published", payload: { weekStart, shifts: rows.length } });
    }
    return rows.length;
  });
}
