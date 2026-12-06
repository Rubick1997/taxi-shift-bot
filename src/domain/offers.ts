import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { drivers, events, offerMessages, offers, shifts, type Driver } from "../db/schema.js";
import { candidates, eligibility } from "./assign.js";
import { getShift, type ShiftDetail } from "./confirm.js";
import type { Reason } from "./eligibility.js";
import { awardCover, type PointChange } from "./points.js";

/** The shift's current unfilled offer, if any. */
export async function openOffer(db: Db, shiftId: number) {
  const [row] = await db
    .select()
    .from(offers)
    .where(and(eq(offers.shiftId, shiftId), isNull(offers.filledBy)))
    .orderBy(desc(offers.id))
    .limit(1);
  return row;
}

export type CreateOfferResult =
  | { kind: "created" | "existing"; offerId: number; shift: ShiftDetail; eligible: Driver[] }
  | { kind: "not_open" }; // has a driver, is a draft, already started, or gone

/**
 * Make an unfilled live shift an open offer and work out who may take it.
 * The driver who dropped it is left out. Reuses an existing unfilled offer.
 */
export async function createOffer(db: Db, shiftId: number, actorId: number | null, now = new Date()): Promise<CreateOfferResult> {
  const shift = await getShift(db, shiftId);
  if (!shift || shift.driverId !== null || shift.startsAt <= now) return { kind: "not_open" };
  if (shift.status !== "open" && shift.status !== "published") return { kind: "not_open" };

  if (shift.status === "published") {
    await db.update(shifts).set({ status: "open" }).where(and(eq(shifts.id, shiftId), isNull(shifts.driverId)));
  }
  const existing = await openOffer(db, shiftId);
  const offerId =
    existing?.id ??
    (await db.insert(offers).values({ shiftId }).returning())[0]!.id;
  if (!existing) {
    await db.insert(events).values({ actorDriverId: actorId, type: "offered", shiftId, payload: { offerId } });
  }

  const dropped = await db
    .select({ id: events.actorDriverId })
    .from(events)
    .where(and(eq(events.shiftId, shiftId), eq(events.type, "cant_make_it")));
  const droppedIds = new Set(dropped.map((d) => d.id));
  const eligible = (await candidates(db, shift))
    .filter((c) => c.check.ok && !droppedIds.has(c.driver.id))
    .map((c) => c.driver);
  return { kind: existing ? "existing" : "created", offerId, shift: { ...shift, status: "open" }, eligible };
}

export async function recordOfferMessage(db: Db, offerId: number, driverId: number, chatId: number, messageId: number) {
  await db.insert(offerMessages).values({ offerId, driverId, tgChatId: chatId, tgMessageId: messageId }).onConflictDoNothing();
}

export async function offerMessagesFor(db: Db, shiftId: number) {
  return db
    .select({ offerId: offerMessages.offerId, driverId: offerMessages.driverId, chatId: offerMessages.tgChatId, messageId: offerMessages.tgMessageId })
    .from(offerMessages)
    .innerJoin(offers, eq(offers.id, offerMessages.offerId))
    .where(eq(offers.shiftId, shiftId));
}

export type TakeResult =
  | { kind: "taken"; shift: ShiftDetail; driver: Driver; points?: PointChange }
  | { kind: "already_filled"; by: string | null }
  | { kind: "not_eligible"; reasons: Reason[] }
  | { kind: "started" }
  | { kind: "gone" };

/**
 * A driver taps 🙋 Take shift. First tap wins: the shift is claimed with one
 * conditional UPDATE (… WHERE driver_id IS NULL) and the row count decides.
 * Eligibility is re-checked under a per-driver lock, so one driver can't
 * grab two shifts on the same day by tapping two offers at once.
 */
export async function takeOffer(db: Db, offerId: number, driverId: number, now = new Date()): Promise<TakeResult> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${driverId})`);
    const [offer] = await tx.select().from(offers).where(eq(offers.id, offerId));
    const [driver] = await tx.select().from(drivers).where(eq(drivers.id, driverId));
    if (!offer || !driver) return { kind: "gone" } as const;
    const [shift] = await tx.select().from(shifts).where(eq(shifts.id, offer.shiftId));
    if (!shift || shift.status === "cancelled") return { kind: "gone" } as const;

    const filledName = async () => {
      const id = shift.driverId ?? offer.filledBy;
      if (!id) return null;
      const [d] = await tx.select({ name: drivers.name }).from(drivers).where(eq(drivers.id, id));
      return d?.name ?? null;
    };
    if (shift.driverId !== null || offer.filledBy !== null) return { kind: "already_filled", by: await filledName() } as const;
    if (shift.startsAt <= now) return { kind: "started" } as const;

    const check = await eligibility(tx, driver, shift);
    if (!check.ok) return { kind: "not_eligible", reasons: check.reasons } as const;

    const claimed = await tx
      .update(shifts)
      .set({ driverId, status: "published", confirmedAt: now })
      .where(and(eq(shifts.id, shift.id), isNull(shifts.driverId)))
      .returning({ id: shifts.id });
    if (claimed.length === 0) {
      const [now2] = await tx.select({ driverId: shifts.driverId }).from(shifts).where(eq(shifts.id, shift.id));
      const [d] = now2?.driverId ? await tx.select({ name: drivers.name }).from(drivers).where(eq(drivers.id, now2.driverId)) : [];
      return { kind: "already_filled", by: d?.name ?? null } as const;
    }
    await tx.update(offers).set({ filledBy: driverId, filledAt: now }).where(eq(offers.id, offerId));
    await tx.insert(events).values({ actorDriverId: driverId, type: "taken", shiftId: shift.id, payload: { offerId } });
    // Covering an empty live shift earns a point (`shift` is the state before the claim).
    const points = await awardCover(tx, shift, driverId, driverId);
    return { kind: "taken", shift: (await getShift(tx, shift.id))!, driver, points } as const;
  });
}
