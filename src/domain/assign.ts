import { DateTime } from "luxon";
import { and, eq, gte, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import type { Db, DbOrTx } from "../db/client.js";
import { drivers, events, offers, shifts, vehicles, type Driver } from "../db/schema.js";
import { canWork, type Eligibility, type ShiftRef } from "./eligibility.js";
import { getShift, type ShiftDetail } from "./confirm.js";
import { awardCover, undoCover, type PointChange } from "./points.js";

/**
 * Each driver's other shifts around `date`: the whole Mon–Sun week plus the
 * day before and after (for the rest rule across the week boundary).
 */
export async function shiftsAround(
  db: DbOrTx,
  driverIds: number[],
  date: string,
  excludeShiftId?: number,
): Promise<Map<number, ShiftRef[]>> {
  const d = DateTime.fromISO(date);
  const from = DateTime.min(d.startOf("week"), d.minus({ days: 1 })).toISODate()!;
  const to = DateTime.max(d.endOf("week"), d.plus({ days: 1 })).toISODate()!;
  const out = new Map<number, ShiftRef[]>(driverIds.map((id) => [id, []]));
  if (!driverIds.length) return out;
  const rows = await db
    .select({ id: shifts.id, driverId: shifts.driverId, date: shifts.date, shiftType: shifts.shiftType })
    .from(shifts)
    .where(
      and(
        inArray(shifts.driverId, driverIds),
        gte(shifts.date, from),
        lte(shifts.date, to),
        ne(shifts.status, "cancelled"),
      ),
    );
  for (const r of rows) {
    if (r.id === excludeShiftId) continue;
    out.get(r.driverId!)!.push({ date: r.date, shiftType: r.shiftType });
  }
  return out;
}

/** canWork() for one driver against a shift, using the database. */
export async function eligibility(db: DbOrTx, driver: Driver, shift: { id: number } & ShiftRef): Promise<Eligibility> {
  const around = await shiftsAround(db, [driver.id], shift.date, shift.id);
  return canWork(driver, shift, around.get(driver.id) ?? []);
}

/** Every active non-admin driver with their eligibility for a shift. */
export async function candidates(db: Db, shift: { id: number } & ShiftRef) {
  const team = await db
    .select()
    .from(drivers)
    .where(and(eq(drivers.isAdmin, false), eq(drivers.active, true)))
    .orderBy(drivers.name);
  const around = await shiftsAround(db, team.map((d) => d.id), shift.date, shift.id);
  return team.map((d) => ({ driver: d, check: canWork(d, shift, around.get(d.id) ?? []) }));
}

export type AssignResult =
  | { kind: "assigned"; shift: ShiftDetail; previous: Driver | undefined; newDriver: Driver; overridden: boolean; points: PointChange[] }
  | { kind: "needs_override"; check: Extract<Eligibility, { ok: false }>; driver: Driver }
  | { kind: "same" }
  | { kind: "gone" }; // shift or driver no longer exists / is cancelled

/**
 * Owner puts a driver on a shift (fill, swap, or reassign). If canWork fails
 * and `force` is false, nothing changes and the reasons come back so the bot
 * can ask. With `force`, it's logged as owner_override.
 */
export async function assignDriver(
  db: Db,
  shiftId: number,
  driverId: number,
  actorId: number,
  force = false,
): Promise<AssignResult> {
  return db.transaction(async (tx) => {
    // Serialise changes to this driver's schedule (eligibility, then write).
    await tx.execute(sql`select pg_advisory_xact_lock(${driverId})`);
    const [shift] = await tx.select().from(shifts).where(eq(shifts.id, shiftId)).for("update");
    const [driver] = await tx.select().from(drivers).where(eq(drivers.id, driverId));
    if (!shift || shift.status === "cancelled" || !driver || !driver.active || driver.isAdmin) return { kind: "gone" } as const;
    if (shift.driverId === driverId) return { kind: "same" } as const;

    const check = await eligibility(tx, driver, shift);
    if (!check.ok && !force) return { kind: "needs_override", check, driver } as const;

    const [previous] = shift.driverId ? await tx.select().from(drivers).where(eq(drivers.id, shift.driverId)) : [];
    await tx
      .update(shifts)
      .set({
        driverId,
        confirmedAt: null,
        // Drafts stay drafts; anything live (published/open) becomes published.
        status: shift.status === "draft" ? "draft" : "published",
      })
      .where(eq(shifts.id, shiftId));
    // Any open offer for this shift is now closed.
    await tx
      .update(offers)
      .set({ filledBy: driverId, filledAt: new Date() })
      .where(and(eq(offers.shiftId, shiftId), isNull(offers.filledBy)));
    await tx.insert(events).values({
      actorDriverId: actorId,
      type: check.ok ? "assigned" : "owner_override",
      shiftId,
      payload: { driverId, previousDriverId: shift.driverId, reasons: check.ok ? [] : check.reasons },
    });
    // Points: the replaced driver loses a cover point they held for this
    // shift; filling an empty live shift earns one (drafts earn nothing).
    const points = [
      shift.driverId ? await undoCover(tx, shiftId, shift.driverId, actorId) : undefined,
      await awardCover(tx, shift, driverId, actorId),
    ].filter((p): p is PointChange => p !== undefined);
    const detail = (await getShift(tx, shiftId))!;
    return { kind: "assigned", shift: detail, previous, newDriver: driver, overridden: !check.ok, points } as const;
  });
}

/** Owner takes the driver off a shift. A live shift becomes open. */
export async function unassignDriver(db: Db, shiftId: number, actorId: number) {
  return db.transaction(async (tx) => {
    const [shift] = await tx.select().from(shifts).where(eq(shifts.id, shiftId)).for("update");
    if (!shift || !shift.driverId || shift.status === "cancelled") return undefined;
    const [previous] = await tx.select().from(drivers).where(eq(drivers.id, shift.driverId));
    await tx
      .update(shifts)
      .set({ driverId: null, confirmedAt: null, status: shift.status === "draft" ? "draft" : "open" })
      .where(eq(shifts.id, shiftId));
    await tx.insert(events).values({ actorDriverId: actorId, type: "unassigned", shiftId, payload: { driverId: shift.driverId } });
    const points = await undoCover(tx, shiftId, shift.driverId, actorId);
    return { previous: previous!, shift: (await getShift(tx, shiftId))!, points };
  });
}

/** Owner changes the car for one shift (e.g. a car is in the shop). */
export async function setVehicle(db: Db, shiftId: number, vehicleId: number, actorId: number) {
  return db.transaction(async (tx) => {
    const [shift] = await tx.select().from(shifts).where(eq(shifts.id, shiftId));
    const [vehicle] = await tx.select().from(vehicles).where(eq(vehicles.id, vehicleId));
    if (!shift || !vehicle || shift.status === "cancelled") return undefined;
    if (shift.vehicleId === vehicleId) return { changed: false as const, shift: (await getShift(tx, shiftId))! };
    await tx.update(shifts).set({ vehicleId }).where(eq(shifts.id, shiftId));
    await tx.insert(events).values({
      actorDriverId: actorId,
      type: "vehicle_changed",
      shiftId,
      payload: { from: shift.vehicleId, to: vehicleId },
    });
    return { changed: true as const, shift: (await getShift(tx, shiftId))! };
  });
}
