import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { events, points, shifts, type Driver } from "../src/db/schema.js";
import { bootstrapOwner } from "../src/domain/owner.js";
import { generateWeek, publishWeek } from "../src/domain/schedule.js";
import { cantMakeIt } from "../src/domain/confirm.js";
import { assignDriver, unassignDriver } from "../src/domain/assign.js";
import { createOffer, takeOffer } from "../src/domain/offers.js";
import { removeDriver } from "../src/domain/drivers.js";
import { balanceOf, balances, markPaid, reachedPayout } from "../src/domain/points.js";
import { setupTestDb } from "./helpers/db.js";
import { fakeDeps } from "./helpers/fakes.js";
import { team } from "./helpers/regular.js";

const TZ = "America/Anchorage";
const WEEK = "2027-01-11"; // published
const NEXT = "2027-01-18"; // draft
const BEFORE = new Date("2027-01-10T12:00:00Z");

let db: Db;
let pool: pg.Pool;
let reset: () => Promise<void>;
let ownerId: number;
let d: Driver[]; // D0 Wed–Sat mornings, D1 Mon–Tue mornings + Sun mid-day, D2 Mon–Thu evenings, D3 none
let monM1: number; // D1's

beforeAll(async () => {
  ({ db, pool, reset } = await setupTestDb());
});
afterAll(async () => pool?.end());
beforeEach(async () => {
  await reset();
  ownerId = (await bootstrapOwner(db, 42)).driver.id;
  d = await team(db, 4, [1, 2, 3, null]);
  await generateWeek(db, WEEK, TZ);
  await publishWeek(db, WEEK, TZ, ownerId);
  await generateWeek(db, NEXT, TZ);
  const [s] = await db.select().from(shifts).where(and(eq(shifts.date, WEEK), eq(shifts.driverId, d[1]!.id)));
  monM1 = s!.id;
});

/** A published shift nobody was ever put on, on a given date. */
async function emptyLive(date: string) {
  const [s] = await db.select().from(shifts).where(and(eq(shifts.date, date), isNull(shifts.driverId), eq(shifts.status, "published")));
  return s!.id;
}

/** D1 drops Monday morning and an offer goes out. */
async function dropAndOffer() {
  await cantMakeIt(db, monM1, d[1]!.id, BEFORE);
  const offer = await createOffer(db, monM1, null, BEFORE);
  if (offer.kind === "not_open") throw new Error("not open");
  return offer.offerId;
}

/** Give a driver `n` points straight in the ledger (as if earned earlier). */
async function seedPoints(driverId: number, n: number) {
  await db.insert(points).values(Array.from({ length: n }, () => ({ driverId, delta: 1, reason: "covered" })));
}

describe("earning points", () => {
  it("+1 for taking an open shift, logged and told to the driver", async () => {
    const offerId = await dropAndOffer();
    const res = await takeOffer(db, offerId, d[3]!.id, BEFORE);
    expect(res).toMatchObject({ kind: "taken", points: { driverId: d[3]!.id, shiftId: monM1, delta: 1, balance: 1 } });
    expect(await balanceOf(db, d[3]!.id)).toBe(1);
    const [ev] = await db.select().from(events).where(eq(events.type, "points_awarded"));
    expect(ev).toMatchObject({ shiftId: monM1, actorDriverId: d[3]!.id, payload: { driverId: d[3]!.id, balance: 1 } });

    const { services, sent } = fakeDeps(db, TZ);
    if (res.kind === "taken") await services.points.announce(res.points);
    expect(sent).toEqual([
      { to: "D3", text: "⭐ +1 point for covering Mon, Jan 11 Morning (Car 1). You have 1 point (10 points = $50).", buttons: [] },
    ]);
  });

  it("+1 when the owner puts a driver on an empty live shift (open or never filled)", async () => {
    await cantMakeIt(db, monM1, d[1]!.id, BEFORE);
    const a = await assignDriver(db, monM1, d[0]!.id, ownerId);
    expect(a).toMatchObject({ kind: "assigned", points: [{ driverId: d[0]!.id, delta: 1, balance: 1 }] });

    const neverFilled = await emptyLive("2027-01-12"); // Tue: no driver was ever on its evening/mid-day slots
    const b = await assignDriver(db, neverFilled, d[3]!.id, ownerId, true);
    expect(b).toMatchObject({ kind: "assigned", points: [{ driverId: d[3]!.id, delta: 1 }] });
  });

  it("nothing for a draft week (normal scheduling) or for replacing someone on a filled shift", async () => {
    const [draft] = await db.select().from(shifts).where(and(eq(shifts.date, NEXT), isNull(shifts.driverId)));
    expect(await assignDriver(db, draft!.id, d[3]!.id, ownerId, true)).toMatchObject({ kind: "assigned", points: [] });

    expect(await assignDriver(db, monM1, d[3]!.id, ownerId, true)).toMatchObject({ kind: "assigned", points: [] });
    expect(await db.select().from(points)).toEqual([]);
  });

  it("nothing for the driver who said they can't make it, when they get it back", async () => {
    const offerId = await dropAndOffer();
    expect(await takeOffer(db, offerId, d[1]!.id, BEFORE)).toMatchObject({ kind: "taken", points: undefined });
    await cantMakeIt(db, monM1, d[1]!.id, BEFORE);
    expect(await assignDriver(db, monM1, d[1]!.id, ownerId)).toMatchObject({ kind: "assigned", points: [] });
    expect(await balanceOf(db, d[1]!.id)).toBe(0);
  });
});

describe("losing the point again", () => {
  it("when the coverer says they can't make it after all", async () => {
    await takeOffer(db, await dropAndOffer(), d[3]!.id, BEFORE);
    const res = await cantMakeIt(db, monM1, d[3]!.id, BEFORE);
    expect(res).toMatchObject({ kind: "opened", points: { driverId: d[3]!.id, delta: -1, balance: 0 } });
    expect(await db.select().from(events).where(eq(events.type, "points_removed"))).toHaveLength(1);

    const { services, sent } = fakeDeps(db, TZ);
    if (res.kind === "opened") await services.points.announce(res.points);
    expect(sent[0]!.text).toBe("⭐ −1 point: you're no longer covering Mon, Jan 11 Morning (Car 1). You have 0 points.");
  });

  it("when the owner takes them off or gives the shift to someone else, once only", async () => {
    await takeOffer(db, await dropAndOffer(), d[3]!.id, BEFORE);
    const u = await unassignDriver(db, monM1, ownerId);
    expect(u!.points).toMatchObject({ driverId: d[3]!.id, delta: -1, balance: 0 });

    // Covered again by the owner (+1), then reassigned: the coverer loses it, the new driver gains nothing.
    expect((await assignDriver(db, monM1, d[3]!.id, ownerId)).kind).toBe("assigned");
    expect(await balanceOf(db, d[3]!.id)).toBe(1);
    const r = await assignDriver(db, monM1, d[0]!.id, ownerId);
    expect(r).toMatchObject({ kind: "assigned", points: [{ driverId: d[3]!.id, delta: -1, balance: 0 }] });
    expect(await balanceOf(db, d[0]!.id)).toBe(0);

    // A driver with no point for the shift loses nothing.
    expect((await unassignDriver(db, monM1, ownerId))!.points).toBeUndefined();
  });

  it("when the driver is removed from the team", async () => {
    await takeOffer(db, await dropAndOffer(), d[3]!.id, BEFORE);
    await removeDriver(db, d[3]!.id, ownerId, BEFORE);
    expect(await balanceOf(db, d[3]!.id)).toBe(0);
  });
});

describe("payout milestones", () => {
  it("tells the admins at 10 and 20 points, not at 11, with a Mark paid button", async () => {
    const sam = d[3]!;
    const { services, sent } = fakeDeps(db, TZ);
    const cover = async (date: string) => {
      const res = await assignDriver(db, await emptyLive(date), sam.id, ownerId, true);
      if (res.kind !== "assigned") throw new Error(res.kind);
      await services.points.announce(res.points);
      return res.points[0]!;
    };

    await seedPoints(sam.id, 9);
    expect((await cover("2027-01-12")).balance).toBe(10);
    let admin = sent.filter((m) => m.to === "admins");
    expect(admin).toHaveLength(1);
    expect(admin[0]!.text).toBe("🎉 D3 has 10 points = $50. After you pay D3, tap 💵 Mark $50 paid.");
    expect(admin[0]!.buttons).toEqual([`pq:${sam.id}:n`]);

    expect((await cover("2027-01-13")).balance).toBe(11);
    expect(sent.filter((m) => m.to === "admins")).toHaveLength(1);

    await seedPoints(sam.id, 8);
    expect((await cover("2027-01-14")).balance).toBe(20);
    admin = sent.filter((m) => m.to === "admins");
    expect(admin).toHaveLength(2);
    expect(admin[1]!.text).toContain("D3 has 20 points = $100");
  });

  it("only a +1 landing on a multiple of 10 counts", () => {
    const c = { driverId: 1, shiftId: 1 };
    expect(reachedPayout({ ...c, delta: 1, balance: 10 })).toBe(true);
    expect(reachedPayout({ ...c, delta: 1, balance: 30 })).toBe(true);
    expect(reachedPayout({ ...c, delta: 1, balance: 11 })).toBe(false);
    expect(reachedPayout({ ...c, delta: -1, balance: 10 })).toBe(false);
  });
});

describe("mark $50 paid", () => {
  it("takes 10 points off and logs it", async () => {
    await seedPoints(d[0]!.id, 13);
    const res = await markPaid(db, d[0]!.id, ownerId);
    expect(res).toMatchObject({ kind: "paid", balance: 3 });
    const [ev] = await db.select().from(events).where(eq(events.type, "points_paid"));
    expect(ev!.payload).toMatchObject({ driverId: d[0]!.id, points: 10, dollars: 50, balance: 3 });
    expect((await balances(db)).find((b) => b.id === d[0]!.id)!.balance).toBe(3);
  });

  it("refuses below 10 points and changes nothing", async () => {
    await seedPoints(d[0]!.id, 9);
    expect(await markPaid(db, d[0]!.id, ownerId)).toEqual({ kind: "not_enough", balance: 9 });
    expect(await balanceOf(db, d[0]!.id)).toBe(9);
  });

  it("two taps at once at 10 points deduct only once", async () => {
    await seedPoints(d[0]!.id, 10);
    const res = await Promise.all([markPaid(db, d[0]!.id, ownerId), markPaid(db, d[0]!.id, ownerId)]);
    expect(res.map((r) => r.kind).sort()).toEqual(["not_enough", "paid"]);
    expect(await balanceOf(db, d[0]!.id)).toBe(0);
  });

  it("two taps in a row at 10 points deduct only once", async () => {
    await seedPoints(d[0]!.id, 10);
    expect((await markPaid(db, d[0]!.id, ownerId)).kind).toBe("paid");
    expect(await markPaid(db, d[0]!.id, ownerId)).toEqual({ kind: "not_enough", balance: 0 });
    expect(await db.select().from(points).where(eq(points.reason, "paid"))).toHaveLength(1);
  });
});
