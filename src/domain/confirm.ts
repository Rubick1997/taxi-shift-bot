import { and, eq, isNull } from "drizzle-orm";
import type { Db, DbOrTx } from "../db/client.js";
import { drivers, events, shifts, slots, vehicles } from "../db/schema.js";
import type { ShiftType } from "./time.js";
import { undoCover, type PointChange } from "./points.js";

export type ShiftDetail = {
  id: number;
  date: string;
  code: string;
  shiftType: ShiftType;
  status: "draft" | "published" | "open" | "cancelled";
  startsAt: Date;
  endsAt: Date;
  confirmedAt: Date | null;
  driverId: number | null;
  driverName: string | null;
  vehicleLabel: string;
};

export async function getShift(db: DbOrTx, id: number): Promise<ShiftDetail | undefined> {
  const [row] = await db
    .select({
      id: shifts.id,
      date: shifts.date,
      code: slots.code,
      shiftType: shifts.shiftType,
      status: shifts.status,
      startsAt: shifts.startsAt,
      endsAt: shifts.endsAt,
      confirmedAt: shifts.confirmedAt,
      driverId: shifts.driverId,
      driverName: drivers.name,
      vehicleLabel: vehicles.label,
    })
    .from(shifts)
    .innerJoin(slots, eq(slots.id, shifts.slotId))
    .innerJoin(vehicles, eq(vehicles.id, shifts.vehicleId))
    .leftJoin(drivers, eq(drivers.id, shifts.driverId))
    .where(eq(shifts.id, id));
  return row;
}

export type ConfirmResult =
  | { kind: "confirmed"; shift: ShiftDetail }
  | { kind: "already"; shift: ShiftDetail }
  | { kind: "not_yours" } // reassigned, opened, or never theirs
  | { kind: "over"; shift: ShiftDetail }; // shift already ended

/** Driver taps ✅ Confirm. */
export async function confirmShift(db: Db, shiftId: number, driverId: number, now = new Date()): Promise<ConfirmResult> {
  const shift = await getShift(db, shiftId);
  if (!shift || shift.driverId !== driverId || shift.status !== "published") return { kind: "not_yours" };
  if (shift.endsAt <= now) return { kind: "over", shift };
  if (shift.confirmedAt) return { kind: "already", shift };

  const [row] = await db
    .update(shifts)
    .set({ confirmedAt: now })
    .where(and(eq(shifts.id, shiftId), eq(shifts.driverId, driverId), isNull(shifts.confirmedAt)))
    .returning({ id: shifts.id });
  if (!row) return { kind: "already", shift }; // double tap raced
  await db.insert(events).values({ actorDriverId: driverId, type: "confirmed", shiftId });
  return { kind: "confirmed", shift: { ...shift, confirmedAt: now } };
}

export type CantResult =
  | { kind: "opened"; shift: ShiftDetail; points?: PointChange }
  | { kind: "not_yours" }
  | { kind: "started"; shift: ShiftDetail }; // too late: call the owner

/**
 * Driver can't work a shift: it becomes 'open' with no driver. Atomic on
 * driver_id, so it can't release a shift that was already reassigned.
 */
export async function cantMakeIt(db: Db, shiftId: number, driverId: number, now = new Date()): Promise<CantResult> {
  const shift = await getShift(db, shiftId);
  if (!shift || shift.driverId !== driverId || shift.status !== "published") return { kind: "not_yours" };
  if (shift.startsAt <= now) return { kind: "started", shift };

  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(shifts)
      .set({ driverId: null, status: "open", confirmedAt: null })
      .where(and(eq(shifts.id, shiftId), eq(shifts.driverId, driverId), eq(shifts.status, "published")))
      .returning({ id: shifts.id });
    if (!row) return { kind: "not_yours" } as const;
    await tx.insert(events).values({ actorDriverId: driverId, type: "cant_make_it", shiftId, payload: { driverId } });
    // If they had covered this shift, the point goes back.
    const points = await undoCover(tx, shiftId, driverId, driverId);
    return { kind: "opened", shift: { ...shift, driverId: null, driverName: null, status: "open" as const }, points } as const;
  });
}
