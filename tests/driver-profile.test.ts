import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { drivers, settings, shifts, type Driver } from "../src/db/schema.js";
import { bootstrapOwner } from "../src/domain/owner.js";
import { driverUpcoming, generateWeek, publishWeek } from "../src/domain/schedule.js";
import { removeDriver } from "../src/domain/drivers.js";
import { assignDriver, unassignDriver } from "../src/domain/assign.js";
import { setupTestDb } from "./helpers/db.js";
import { fakeDeps } from "./helpers/fakes.js";

const TZ = "America/Anchorage";
const WEEK = "2027-01-11"; // published
const NEXT = "2027-01-18"; // draft
const BEFORE = new Date("2027-01-10T12:00:00Z");

let db: Db;
let pool: pg.Pool;
let reset: () => Promise<void>;
let ownerId: number;
let d: Driver[];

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
    ])
    .returning();
  d.sort((a, b) => a.name.localeCompare(b.name));
  await generateWeek(db, WEEK, TZ);
  await publishWeek(db, WEEK, TZ, ownerId);
  await generateWeek(db, NEXT, TZ);
});

describe("driver page", () => {
  it("lists a driver's shifts in both published and draft weeks", async () => {
    const rows = await driverUpcoming(db, d[0]!.id, WEEK, "2027-01-24");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((r) => r.status === "published")).toBe(true);
    expect(rows.some((r) => r.status === "draft")).toBe(true);
    expect(rows.every((r) => r.driverId === d[0]!.id)).toBe(true);
  });

  it("tells drivers about changes on live shifts only", async () => {
    const { services, sent } = fakeDeps(db, TZ);
    const live = (await driverUpcoming(db, d[0]!.id, WEEK, "2027-01-17"))[0]!;
    const draft = (await driverUpcoming(db, d[0]!.id, NEXT, "2027-01-24"))[0]!;

    const a = await assignDriver(db, live.id, d[1]!.id, ownerId, true);
    expect(a.kind).toBe("assigned");
    if (a.kind !== "assigned") return;
    expect(await services.changes.assigned(a.shift, a.newDriver, a.previous)).toBe(true);
    expect(sent.map((m) => m.to)).toEqual(["D1", "D0"]);
    expect(sent[0]!.text).toMatch(/New shift for you/);
    expect(sent[1]!.text).toMatch(/no longer on/);

    sent.length = 0;
    const u = await unassignDriver(db, draft.id, ownerId);
    expect(await services.changes.unassigned(u!.shift, u!.previous)).toBe(false);
    expect(sent).toEqual([]);
  });

  it("removing a driver frees their shifts that haven't started", async () => {
    const mine = await driverUpcoming(db, d[0]!.id, WEEK, "2027-01-24");
    const res = await removeDriver(db, d[0]!.id, ownerId, BEFORE);
    expect(res!.freed).toBe(mine.length);
    const after = await db.select().from(shifts).where(eq(shifts.driverId, d[0]!.id));
    expect(after).toEqual([]);
    const freed = await db.select().from(shifts);
    for (const m of mine) {
      const s = freed.find((x) => x.id === m.id)!;
      expect(s.status).toBe(m.status === "draft" ? "draft" : "open");
    }
  });

  it("removing keeps shifts that already started", async () => {
    const mine = await driverUpcoming(db, d[0]!.id, WEEK, "2027-01-24");
    const later = new Date(mine[0]!.startsAt.getTime() + 60_000);
    const res = await removeDriver(db, d[0]!.id, ownerId, later);
    expect(res!.freed).toBe(mine.length - 1);
    const [kept] = await db.select().from(shifts).where(eq(shifts.id, mine[0]!.id));
    expect(kept!.driverId).toBe(d[0]!.id);
  });
});
