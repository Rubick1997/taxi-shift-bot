import { and, asc, eq, sql } from "drizzle-orm";
import type { Db, DbOrTx } from "../db/client.js";
import { drivers, events, points } from "../db/schema.js";

/**
 * Points for covering shifts. A driver earns 1 point for taking a live
 * shift that had no driver (🙋 Take, or the owner giving it to them), and
 * loses it again if they stop covering it. 10 points = $50; the bot can't
 * pay, so the owner marks a payout once he has paid.
 */
export const POINTS_PER_PAYOUT = 10;
export const PAYOUT_DOLLARS = 50;

/** A ledger entry worth telling people about (the driver, and admins at a milestone). */
export type PointChange = { driverId: number; shiftId: number; delta: 1 | -1; balance: number };

const sumDelta = sql<number>`coalesce(sum(${points.delta}), 0)::int`;

export async function balanceOf(db: DbOrTx, driverId: number): Promise<number> {
  const [row] = await db.select({ n: sumDelta }).from(points).where(eq(points.driverId, driverId));
  return row?.n ?? 0;
}

/** Every active non-admin driver with their balance, by name. */
export async function balances(db: Db) {
  return db
    .select({ id: drivers.id, name: drivers.name, balance: sql<number>`coalesce(sum(${points.delta}), 0)::int` })
    .from(drivers)
    .leftJoin(points, eq(points.driverId, drivers.id))
    .where(and(eq(drivers.active, true), eq(drivers.isAdmin, false)))
    .groupBy(drivers.id, drivers.name)
    .orderBy(asc(drivers.name));
}

/** Net cover points a driver holds for one shift (0 or 1 in practice). */
async function netForShift(tx: DbOrTx, driverId: number, shiftId: number): Promise<number> {
  const [row] = await tx
    .select({ n: sumDelta })
    .from(points)
    .where(and(eq(points.driverId, driverId), eq(points.shiftId, shiftId), sql`${points.reason} in ('covered', 'cover_undone')`));
  return row?.n ?? 0;
}

/** True if the driver said "can't make it" on this shift before. */
async function droppedIt(tx: DbOrTx, driverId: number, shiftId: number): Promise<boolean> {
  const rows = await tx
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.shiftId, shiftId), eq(events.type, "cant_make_it"), eq(events.actorDriverId, driverId)))
    .limit(1);
  return rows.length > 0;
}

export const isLiveStatus = (status: string) => status === "published" || status === "open";

/**
 * +1 for covering an empty live shift. Call inside the transaction that
 * put the driver on it, with the shift's state *before* the change. No
 * point for draft weeks (normal scheduling), for a shift that had a
 * driver, for getting back a shift you dropped, or twice for one shift.
 */
export async function awardCover(
  tx: DbOrTx,
  before: { id: number; status: string; driverId: number | null },
  driverId: number,
  actorId: number | null,
): Promise<PointChange | undefined> {
  if (before.driverId !== null || !isLiveStatus(before.status)) return undefined;
  if (await droppedIt(tx, driverId, before.id)) return undefined;
  if ((await netForShift(tx, driverId, before.id)) > 0) return undefined;
  await tx.insert(points).values({ driverId, delta: 1, reason: "covered", shiftId: before.id, actorDriverId: actorId });
  const balance = await balanceOf(tx, driverId);
  await tx.insert(events).values({
    actorDriverId: actorId,
    type: "points_awarded",
    shiftId: before.id,
    payload: { driverId, delta: 1, balance },
  });
  return { driverId, shiftId: before.id, delta: 1, balance };
}

/**
 * The driver stopped covering a shift (can't make it, taken off, replaced,
 * removed): take back its point, but only if they hold one for it.
 */
export async function undoCover(
  tx: DbOrTx,
  shiftId: number,
  driverId: number,
  actorId: number | null,
): Promise<PointChange | undefined> {
  if ((await netForShift(tx, driverId, shiftId)) <= 0) return undefined;
  await tx.insert(points).values({ driverId, delta: -1, reason: "cover_undone", shiftId, actorDriverId: actorId });
  const balance = await balanceOf(tx, driverId);
  await tx.insert(events).values({
    actorDriverId: actorId,
    type: "points_removed",
    shiftId,
    payload: { driverId, delta: -1, balance },
  });
  return { driverId, shiftId, delta: -1, balance };
}

/** A +1 that lands on a new multiple of 10 (10, 20, …): time to tell the owner. */
export const reachedPayout = (c: PointChange) => c.delta > 0 && c.balance > 0 && c.balance % POINTS_PER_PAYOUT === 0;

export type PaidResult =
  | { kind: "paid"; balance: number; driver: typeof drivers.$inferSelect }
  | { kind: "not_enough"; balance: number }
  | { kind: "gone" };

/**
 * Owner marks $50 paid: −10 points if the balance is at least 10. Two quick
 * taps are serialised by a per-driver lock, so the second one sees the new
 * balance and is refused (no double deduction at 10–19 points).
 */
export async function markPaid(db: Db, driverId: number, actorId: number): Promise<PaidResult> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('points'), ${driverId})`);
    const [driver] = await tx.select().from(drivers).where(eq(drivers.id, driverId));
    if (!driver || driver.isAdmin) return { kind: "gone" } as const;
    const before = await balanceOf(tx, driverId);
    if (before < POINTS_PER_PAYOUT) return { kind: "not_enough", balance: before } as const;
    await tx.insert(points).values({ driverId, delta: -POINTS_PER_PAYOUT, reason: "paid", actorDriverId: actorId });
    const balance = before - POINTS_PER_PAYOUT;
    await tx.insert(events).values({
      actorDriverId: actorId,
      type: "points_paid",
      payload: { driverId, points: POINTS_PER_PAYOUT, dollars: PAYOUT_DOLLARS, balance },
    });
    return { kind: "paid", balance, driver } as const;
  });
}

/** "$50" for 10–19 points, "$100" for 20–29, … */
export const dollarsFor = (balance: number) => Math.floor(Math.max(balance, 0) / POINTS_PER_PAYOUT) * PAYOUT_DOLLARS;
