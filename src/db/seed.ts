import { fileURLToPath } from "node:url";
import { DateTime } from "luxon";
import { eq } from "drizzle-orm";
import type { Db } from "./client.js";
import { settings, slots, vehicles } from "./schema.js";
import { weekStartOf, type DayType, type ShiftType } from "../domain/time.js";

const VEHICLES = ["Car 1", "Car 2", "Car 3", "Car 4", "Car 5"];

const SLOTS: { code: string; dayType: DayType; shiftType: ShiftType; vehicle: string }[] = [
  { code: "M1", dayType: "weekday", shiftType: "morning", vehicle: "Car 1" },
  { code: "M2", dayType: "weekday", shiftType: "morning", vehicle: "Car 2" },
  { code: "D", dayType: "weekday", shiftType: "midday", vehicle: "Car 3" },
  { code: "E1", dayType: "weekday", shiftType: "evening", vehicle: "Car 4" },
  { code: "E2", dayType: "weekday", shiftType: "evening", vehicle: "Car 5" },
  { code: "M", dayType: "weekend", shiftType: "morning", vehicle: "Car 1" },
  { code: "D", dayType: "weekend", shiftType: "midday", vehicle: "Car 3" },
  { code: "E", dayType: "weekend", shiftType: "evening", vehicle: "Car 4" },
];

/**
 * Idempotent: safe to run on every boot. Inserts missing rows only and
 * never overwrites values the owner may have changed.
 */
export async function seed(db: Db, zone: string, now: Date = new Date()) {
  await db
    .insert(vehicles)
    .values(VEHICLES.map((label) => ({ label })))
    .onConflictDoNothing({ target: vehicles.label });

  const vehicleRows = await db.select().from(vehicles);
  const vehicleId = new Map(vehicleRows.map((v) => [v.label, v.id]));

  await db
    .insert(slots)
    .values(
      SLOTS.map((s) => {
        const id = vehicleId.get(s.vehicle);
        if (id === undefined) throw new Error(`seed: missing vehicle ${s.vehicle}`);
        return { code: s.code, dayType: s.dayType, shiftType: s.shiftType, defaultVehicleId: id };
      }),
    )
    .onConflictDoNothing({ target: [slots.code, slots.dayType] });

  await db
    .insert(settings)
    .values([
      // Legacy: the old rotation's anchor. Unused since regular shifts; kept so seeding stays unchanged.
      { key: "rotation_anchor_week", value: weekStartOf(DateTime.fromJSDate(now), zone) },
      { key: "reminder_local_time", value: "18:00" },
    ])
    .onConflictDoNothing({ target: settings.key });
}

export async function getSetting<T>(db: Db, key: string): Promise<T | undefined> {
  const [row] = await db.select().from(settings).where(eq(settings.key, key));
  return row?.value as T | undefined;
}

// `npm run db:seed`
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { createDb } = await import("./client.js");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const { db, pool } = createDb(url);
  await seed(db, process.env.TIMEZONE ?? "America/Anchorage");
  await pool.end();
  console.log("seed applied");
}
