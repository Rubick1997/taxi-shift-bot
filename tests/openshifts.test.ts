import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { drivers, events, settings, shifts, vehicles, type Driver } from "../src/db/schema.js";
import { bootstrapOwner } from "../src/domain/owner.js";
import { generateWeek, publishWeek } from "../src/domain/schedule.js";
import { cantMakeIt } from "../src/domain/confirm.js";
import { assignDriver, setVehicle, unassignDriver } from "../src/domain/assign.js";
import { createOffer, openOffer, takeOffer } from "../src/domain/offers.js";
import { tick } from "../src/jobs/tick.js";
import { setupTestDb } from "./helpers/db.js";
import { fakeDeps } from "./helpers/fakes.js";

const TZ = "America/Anchorage";
const WEEK = "2027-01-11"; // index 1: pos0→L2, pos1→L3, pos2→L4
// Mon Jan 11 M2 (06:00 AKST = 15:00Z) is D1's (L3). D2 has Mon E1 (L4). D0 is off Monday.
const BEFORE = new Date("2027-01-10T12:00:00Z"); // Sun morning, well before

let db: Db;
let pool: pg.Pool;
let reset: () => Promise<void>;
let ownerId: number;
let d: Driver[]; // D0..D2 in rotation, D3 connected but not in rotation
let monM2: number;
let monE1: number;

beforeAll(async () => {
  ({ db, pool, reset } = await setupTestDb());
});
afterAll(async () => pool?.end());
beforeEach(async () => {
  await reset();
  await db.update(settings).set({ value: "2027-01-04" }).where(eq(settings.key, "rotation_anchor_week"));
  ownerId = (await bootstrapOwner(db, 42)).driver.id;
  d = await db
    .insert(drivers)
    .values([
      { name: "D0", tgUserId: 1000, rotationPosition: 0 },
      { name: "D1", tgUserId: 1001, rotationPosition: 1 },
      { name: "D2", tgUserId: 1002, rotationPosition: 2 },
      { name: "D3", tgUserId: 1003 },
    ])
    .returning();
  d.sort((a, b) => a.name.localeCompare(b.name));
  await generateWeek(db, WEEK, TZ);
  await publishWeek(db, WEEK, TZ, ownerId);
  const mon = await db.query.shifts.findMany({ where: eq(shifts.date, WEEK) });
  monM2 = mon.find((s) => s.driverId === d[1]!.id)!.id;
  monE1 = mon.find((s) => s.driverId === d[2]!.id)!.id;
});

async function shift(id: number) {
  const [row] = await db.select().from(shifts).where(eq(shifts.id, id));
  return row!;
}

describe("can't make it → offer → take", () => {
  it("offers to eligible drivers only, never the one who dropped it", async () => {
    await cantMakeIt(db, monM2, d[1]!.id, BEFORE);
    const res = await createOffer(db, monM2, null, BEFORE);
    expect(res.kind).toBe("created");
    if (res.kind === "not_open") return;
    // D1 dropped it; D2 works Monday evening (same day). D0 and D3 are free.
    expect(res.eligible.map((x) => x.name).sort()).toEqual(["D0", "D3"]);
    expect((await createOffer(db, monM2, null, BEFORE)).kind).toBe("existing");
  });

  it("two drivers tap Take at the same moment: exactly one wins", async () => {
    await cantMakeIt(db, monM2, d[1]!.id, BEFORE);
    const res = await createOffer(db, monM2, null, BEFORE);
    if (res.kind === "not_open") throw new Error();
    const [a, b] = await Promise.all([takeOffer(db, res.offerId, d[0]!.id, BEFORE), takeOffer(db, res.offerId, d[3]!.id, BEFORE)]);
    const kinds = [a.kind, b.kind].sort();
    expect(kinds).toEqual(["already_filled", "taken"]);
    const winner = a.kind === "taken" ? d[0]! : d[3]!;
    const loser = a.kind === "taken" ? b : a;
    expect(loser.kind === "already_filled" && loser.by).toBe(winner.name);
    const row = await shift(monM2);
    expect(row).toMatchObject({ driverId: winner.id, status: "published" });
    expect(row.confirmedAt).not.toBeNull(); // taking counts as confirming
    expect(await openOffer(db, monM2)).toBeUndefined();
    expect(await db.select().from(events).where(eq(events.type, "taken"))).toHaveLength(1);
  });

  it("re-checks the rules at tap time", async () => {
    await cantMakeIt(db, monM2, d[1]!.id, BEFORE);
    const res = await createOffer(db, monM2, null, BEFORE);
    if (res.kind === "not_open") throw new Error();
    // D2 already works Monday evening.
    expect(await takeOffer(db, res.offerId, d[2]!.id, BEFORE)).toEqual({ kind: "not_eligible", reasons: ["same_day"] });
    // Too late once it started.
    expect((await takeOffer(db, res.offerId, d[0]!.id, new Date("2027-01-11T15:00:00Z"))).kind).toBe("started");
  });

  it("one driver can't grab two same-day shifts by tapping two offers at once", async () => {
    await cantMakeIt(db, monM2, d[1]!.id, BEFORE);
    await cantMakeIt(db, monE1, d[2]!.id, BEFORE);
    const o1 = await createOffer(db, monM2, null, BEFORE);
    const o2 = await createOffer(db, monE1, null, BEFORE);
    if (o1.kind === "not_open" || o2.kind === "not_open") throw new Error();
    const results = await Promise.all([takeOffer(db, o1.offerId, d[3]!.id, BEFORE), takeOffer(db, o2.offerId, d[3]!.id, BEFORE)]);
    expect(results.filter((r) => r.kind === "taken")).toHaveLength(1);
    expect(results.find((r) => r.kind !== "taken")).toEqual({ kind: "not_eligible", reasons: ["same_day"] });
  });
});

describe("owner assign / unassign / vehicle", () => {
  it("assigns an eligible driver, closing any open offer", async () => {
    await cantMakeIt(db, monM2, d[1]!.id, BEFORE);
    await createOffer(db, monM2, null, BEFORE);
    const res = await assignDriver(db, monM2, d[0]!.id, ownerId);
    expect(res.kind).toBe("assigned");
    expect(await shift(monM2)).toMatchObject({ driverId: d[0]!.id, status: "published", confirmedAt: null });
    expect(await openOffer(db, monM2)).toBeUndefined();
  });

  it("warns on a rule break, and logs owner_override when forced", async () => {
    const res = await assignDriver(db, monM2, d[2]!.id, ownerId);
    expect(res).toMatchObject({ kind: "needs_override", check: { ok: false, reasons: ["same_day"] } });
    expect((await shift(monM2)).driverId).toBe(d[1]!.id); // unchanged

    const forced = await assignDriver(db, monM2, d[2]!.id, ownerId, true);
    expect(forced).toMatchObject({ kind: "assigned", overridden: true });
    if (forced.kind === "assigned") expect(forced.previous?.name).toBe("D1");
    const [ev] = await db.select().from(events).where(eq(events.type, "owner_override"));
    expect(ev!.payload).toMatchObject({ driverId: d[2]!.id, previousDriverId: d[1]!.id, reasons: ["same_day"] });
  });

  it("unassign makes a published shift open, a draft stays a draft", async () => {
    const res = await unassignDriver(db, monM2, ownerId);
    expect(res?.previous.name).toBe("D1");
    expect(await shift(monM2)).toMatchObject({ driverId: null, status: "open" });
    expect(await unassignDriver(db, monM2, ownerId)).toBeUndefined();

    await generateWeek(db, "2027-01-18", TZ);
    const withDriver = (await db.select().from(shifts).where(eq(shifts.date, "2027-01-18"))).find((s) => s.driverId)!;
    await unassignDriver(db, withDriver.id, ownerId);
    expect(await shift(withDriver.id)).toMatchObject({ driverId: null, status: "draft" });
  });

  it("changes the car and logs it", async () => {
    const [car5] = await db.select().from(vehicles).where(eq(vehicles.label, "Car 5"));
    const res = await setVehicle(db, monM2, car5!.id, ownerId);
    expect(res).toMatchObject({ changed: true, shift: { vehicleLabel: "Car 5" } });
    expect((await setVehicle(db, monM2, car5!.id, ownerId))?.changed).toBe(false);
    expect(await db.select().from(events).where(eq(events.type, "vehicle_changed"))).toHaveLength(1);
  });
});

describe("offer messages and alerts (services)", () => {
  it("broadcast DMs eligible drivers once; filling edits the others to 'Filled by'", async () => {
    const { deps, sent, edits } = fakeDeps(db, TZ);
    await cantMakeIt(db, monM2, d[1]!.id, new Date());
    const res = await deps.offers.broadcast(monM2, null);
    if (res.kind === "not_open") throw new Error();
    expect(sent.filter((m) => m.to !== "admins").map((m) => m.to).sort()).toEqual(["D0", "D3"]);
    expect(sent[0]!.buttons).toEqual([`t:${res.offerId}`]);
    // Sending again reaches nobody new.
    const again = await deps.offers.broadcast(monM2, null);
    expect(again.kind !== "not_open" && again.sent).toBe(0);

    const taken = await takeOffer(db, res.offerId, d[0]!.id);
    if (taken.kind !== "taken") throw new Error(taken.kind);
    sent.length = 0;
    await deps.offers.closeMessages(taken.shift, d[0]!);
    expect(edits.map((e) => e.text.split("\n").pop())).toContain("Filled by D0.");
    // Edits are silent, so new messages go out too: the driver who dropped it
    // hears it's covered, the other offered driver hears there's nothing to
    // do, and the taker gets nothing extra.
    expect(sent.map((m) => m.to).sort()).toEqual(["D1", "D3"]);
    const byTo = Object.fromEntries(sent.map((m) => [m.to, m]));
    expect(byTo.D1!.text).toMatch(/^✅ Good news: D0 is covering your .*\. You're all set\.$/);
    expect(byTo.D3!.text).toMatch(/^✅ Covered: .* was taken by D0\. Nothing to do\.$/);
    expect(sent.every((m) => m.buttons.length === 0)).toBe(true);
  });

  it("alerts the owner once when an open shift is unfilled 3h before start", async () => {
    const { deps, sent } = fakeDeps(db, TZ);
    await cantMakeIt(db, monM2, d[1]!.id, BEFORE);
    const threeHBefore = new Date("2027-01-11T12:00:00Z"); // Mon 03:00 local, start 06:00
    const justBefore = new Date("2027-01-11T11:59:00Z");
    expect(await deps.offers.unfilledAlerts(justBefore)).toEqual([]);
    expect(await tick(threeHBefore, deps)).toContain("owner_unfilled");
    expect(await tick(threeHBefore, deps)).not.toContain("owner_unfilled");
    const alert = sent.find((m) => m.text.startsWith("⚠️ Still no driver"))!;
    expect(alert.text).toContain("Mon, Jan 11 Morning (Car 2). It starts in 3h.");
  });
});
