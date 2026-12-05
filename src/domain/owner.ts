import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { drivers, events } from "../db/schema.js";

/**
 * Make sure the Telegram user in OWNER_TELEGRAM_ID exists as an admin.
 * The owner is a person in `drivers` with is_admin = true and no rotation
 * position, so they never get scheduled unless assigned by hand.
 */
export async function bootstrapOwner(db: Db, ownerTgId: number) {
  const [existing] = await db.select().from(drivers).where(eq(drivers.tgUserId, ownerTgId));
  if (existing) {
    if (!existing.isAdmin || !existing.active) {
      await db
        .update(drivers)
        .set({ isAdmin: true, active: true })
        .where(eq(drivers.id, existing.id));
    }
    return { driver: { ...existing, isAdmin: true, active: true }, created: false };
  }
  const [driver] = await db
    .insert(drivers)
    .values({ name: "Owner", tgUserId: ownerTgId, isAdmin: true })
    .returning();
  await db.insert(events).values({ type: "owner_bootstrapped", payload: { driverId: driver!.id } });
  return { driver: driver!, created: true };
}
