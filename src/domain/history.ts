import { DateTime } from "luxon";
import { and, asc, desc, eq, gte, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.js";
import { drivers, events, shifts, slots, vehicles } from "../db/schema.js";
import { driverShifts, type ShiftRow } from "./schedule.js";

export type EventRow = {
  id: number;
  at: Date;
  type: string;
  actorName: string | null;
  shiftId: number | null;
  shiftDate: string | null;
  shiftType: "morning" | "midday" | "evening" | null;
  vehicleLabel: string | null;
  payload: Record<string, unknown>;
};

const actor = alias(drivers, "actor");

function eventsQuery(db: Db) {
  return db
    .select({
      id: events.id,
      at: events.at,
      type: events.type,
      actorName: actor.name,
      shiftId: events.shiftId,
      shiftDate: shifts.date,
      shiftType: shifts.shiftType,
      vehicleLabel: vehicles.label,
      payload: events.payload,
    })
    .from(events)
    .leftJoin(actor, eq(actor.id, events.actorDriverId))
    .leftJoin(shifts, eq(shifts.id, events.shiftId))
    .leftJoin(vehicles, eq(vehicles.id, shifts.vehicleId));
}

/** A driver's shifts and the events about them, over the last `days` days. */
export async function driverHistory(db: Db, driverId: number, zone: string, now = new Date(), days = 30) {
  const today = DateTime.fromJSDate(now, { zone });
  const from = today.minus({ days }).toISODate()!;
  const to = today.toISODate()!;
  const since = today.minus({ days }).toJSDate();
  const shiftRows: ShiftRow[] = await driverShifts(db, driverId, from, to);
  const eventRows = (await eventsQuery(db)
    .where(
      and(
        gte(events.at, since),
        or(eq(events.actorDriverId, driverId), sql`(${events.payload}->>'driverId')::int = ${driverId}`),
      ),
    )
    .orderBy(desc(events.at))
    .limit(60)) as EventRow[];
  return { shifts: shiftRows, events: eventRows, from, to };
}

/** Every shift (any status), oldest first, for the spreadsheet export. */
export async function allShifts(db: Db) {
  return db
    .select({
      id: shifts.id,
      date: shifts.date,
      slot: slots.code,
      shiftType: shifts.shiftType,
      startsAt: shifts.startsAt,
      endsAt: shifts.endsAt,
      vehicle: vehicles.label,
      driver: drivers.name,
      status: shifts.status,
      confirmedAt: shifts.confirmedAt,
    })
    .from(shifts)
    .innerJoin(slots, eq(slots.id, shifts.slotId))
    .innerJoin(vehicles, eq(vehicles.id, shifts.vehicleId))
    .leftJoin(drivers, eq(drivers.id, shifts.driverId))
    .orderBy(asc(shifts.date), asc(shifts.startsAt), asc(slots.code));
}

/** Every event, oldest first, for the spreadsheet export. */
export async function allEvents(db: Db) {
  return (await eventsQuery(db).orderBy(asc(events.at), asc(events.id))) as EventRow[];
}

/** Driver names by id, to turn payload ids into names. */
export async function driverNames(db: Db) {
  const rows = await db.select({ id: drivers.id, name: drivers.name }).from(drivers);
  return new Map(rows.map((r) => [r.id, r.name]));
}

