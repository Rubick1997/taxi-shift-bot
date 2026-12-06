import { and, asc, gt, gte, inArray, isNull, lte, ne, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { shifts, vehicles } from "../db/schema.js";

/** Local dates between `from` and `to` (inclusive) that have at least one non-cancelled shift. */
export async function datesWithShifts(db: Db, from: string, to: string): Promise<Set<string>> {
  return new Set(
    (
      await db
        .selectDistinct({ date: shifts.date })
        .from(shifts)
        .where(and(gte(shifts.date, from), lte(shifts.date, to), ne(shifts.status, "cancelled")))
    ).map((r) => r.date),
  );
}

/** Shifts without a driver from now through `lastDay` (open, published or draft), soonest first. */
export async function unfilledShiftIds(db: Db, lastDay: string): Promise<{ id: number }[]> {
  return db
    .select({ id: shifts.id })
    .from(shifts)
    .where(
      and(
        inArray(shifts.status, ["open", "published", "draft"]),
        isNull(shifts.driverId),
        gte(shifts.startsAt, new Date()),
        lte(shifts.date, lastDay),
      ),
    )
    .orderBy(asc(shifts.startsAt));
}

export async function activeVehicles(db: Db) {
  return db.select().from(vehicles).where(eq(vehicles.active, true)).orderBy(asc(vehicles.label));
}

/** Up to 30 upcoming driverless, non-cancelled shifts through `lastDay`, soonest first. */
export async function giveableShiftIds(db: Db, lastDay: string): Promise<{ id: number }[]> {
  return db
    .select({ id: shifts.id })
    .from(shifts)
    .where(and(isNull(shifts.driverId), ne(shifts.status, "cancelled"), gt(shifts.startsAt, new Date()), lte(shifts.date, lastDay)))
    .orderBy(asc(shifts.startsAt))
    .limit(30);
}

/** Up to 60 upcoming published/open shifts, soonest first (for the test-reminders menu). */
export async function testableShiftIds(db: Db): Promise<{ id: number }[]> {
  return db
    .select({ id: shifts.id })
    .from(shifts)
    .where(and(inArray(shifts.status, ["published", "open"]), gt(shifts.startsAt, new Date())))
    .orderBy(asc(shifts.startsAt))
    .limit(60);
}
