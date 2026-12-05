import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { drivers, settings, type Driver } from "../src/db/schema.js";
import { bootstrapOwner } from "../src/domain/owner.js";
import {
  generateWeek,
  publishWeek,
  rotationFor,
  setRotationLine,
  stateOf,
  weekShifts,
} from "../src/domain/schedule.js";
import { tick } from "../src/jobs/tick.js";
import { createWeekly } from "../src/services/weekly.js";
import type { Notifier } from "../src/bot/notify.js";
import { createLogger } from "../src/logger.js";
import { setupTestDb } from "./helpers/db.js";

const TZ = "America/Anchorage";
const ANCHOR = "2027-01-04"; // a Monday
const WEEK = "2027-01-11"; // anchor + 1 week
const log = createLogger("silent", false);

let db: Db;
let pool: pg.Pool;
let reset: () => Promise<void>;
let ownerId: number;

beforeAll(async () => {
  ({ db, pool, reset } = await setupTestDb());
});
afterAll(async () => pool?.end());
beforeEach(async () => {
  await reset();
  await db.update(settings).set({ value: ANCHOR }).where(eq(settings.key, "rotation_anchor_week"));
  ownerId = (await bootstrapOwner(db, 42)).driver.id;
});

/** n connected drivers on positions 0..n-1. */
async function team(n: number) {
  return db
    .insert(drivers)
    .values(Array.from({ length: n }, (_, i) => ({ name: `D${i}`, tgUserId: 1000 + i, rotationPosition: i })))
    .returning();
}

function fakeNotifier() {
  const sent: { to: string; text: string }[] = [];
  const notify: Notifier = {
    dm: async (d: Driver, text: string) => {
      sent.push({ to: d.name, text });
      return undefined;
    },
    dmUser: async () => undefined,
    toAdmins: async (text: string) => {
      sent.push({ to: "admins", text });
    },
  };
  return { notify, sent };
}

describe("generateWeek", () => {
  it("builds 31 draft shifts with the right instants and default cars", async () => {
    await team(9);
    const res = await generateWeek(db, WEEK, TZ);
    expect(res).toEqual({ kind: "created", filled: 31, empty: 0 });

    const rows = await weekShifts(db, WEEK, TZ);
    expect(rows).toHaveLength(31);
    expect(stateOf(rows)).toBe("draft");
    const mon = rows.filter((r) => r.date === WEEK);
    expect(mon.map((r) => `${r.code}:${r.vehicleLabel}`)).toEqual(["M1:Car 1", "M2:Car 2", "D:Car 3", "E1:Car 4", "E2:Car 5"]);
    expect(mon[0]!.startsAt.toISOString()).toBe("2027-01-11T15:00:00.000Z"); // 6am AKST
    // Week index 1: position 0 works line L2 (Wed, Thu M2; Fri M1; Sat M).
    expect(rows.filter((r) => r.driverName === "D0").map((r) => `${r.date.slice(8)}${r.code}`)).toEqual(["13M2", "14M2", "15M1", "16M"]);
  });

  it("is idempotent, rebuilds drafts on request, and never touches a published week", async () => {
    await team(2);
    expect((await generateWeek(db, WEEK, TZ)).kind).toBe("created");
    expect((await generateWeek(db, WEEK, TZ)).kind).toBe("exists");
    expect((await generateWeek(db, WEEK, TZ, { replaceDraft: true })).kind).toBe("created");
    expect(await weekShifts(db, WEEK, TZ)).toHaveLength(31);

    expect(await publishWeek(db, WEEK, TZ, ownerId)).toBe(31);
    expect(await publishWeek(db, WEEK, TZ, ownerId)).toBe(0);
    expect((await generateWeek(db, WEEK, TZ, { replaceDraft: true })).kind).toBe("published");
  });

  it("concurrent generation creates one week", async () => {
    await team(9);
    const results = await Promise.all([generateWeek(db, WEEK, TZ), generateWeek(db, WEEK, TZ)]);
    expect(results.map((r) => r.kind).sort()).toEqual(["created", "exists"]);
    expect(await weekShifts(db, WEEK, TZ)).toHaveLength(31);
  });

  it("leaves empty slots for missing or unconnected drivers", async () => {
    await db.insert(drivers).values([
      { name: "Peter", tgUserId: 1, rotationPosition: 0 },
      { name: "Unlinked", tgUserId: null, rotationPosition: 1 },
    ]);
    const res = await generateWeek(db, WEEK, TZ);
    expect(res).toMatchObject({ kind: "created", filled: 4 });
  });

  it("keeps the Sunday→Monday rest rule against the previous week", async () => {
    await team(9);
    const prev = "2027-01-04";
    await generateWeek(db, prev, TZ);
    await generateWeek(db, WEEK, TZ);
    const sunEvening = (await weekShifts(db, prev, TZ)).find((r) => r.date === "2027-01-10" && r.shiftType === "evening")!;
    const monMornings = (await weekShifts(db, WEEK, TZ)).filter((r) => r.date === WEEK && r.shiftType === "morning");
    expect(monMornings.map((r) => r.driverId)).not.toContain(sunEvening.driverId);
  });
});

describe("rotation lines", () => {
  it("sets a line for a week and swaps when it's taken", async () => {
    const [a, b] = await team(2); // a: pos 0, b: pos 1
    // In WEEK (index 1): a works L2 (line 1), b works L3 (line 2).
    let view = await rotationFor(db, WEEK);
    expect(view.map((x) => [x.driver.name, x.line])).toEqual([["D0", 1], ["D1", 2]]);

    const res = await setRotationLine(db, a!.id, 2, WEEK, ownerId); // a takes b's line
    expect(res?.swappedWith?.name).toBe("D1");
    view = await rotationFor(db, WEEK);
    expect(view.map((x) => [x.driver.name, x.line])).toEqual([["D0", 2], ["D1", 1]]);

    await setRotationLine(db, b!.id, null, WEEK, ownerId);
    view = await rotationFor(db, WEEK);
    expect(view.map((x) => [x.driver.name, x.line])).toEqual([["D0", 2], ["D1", null]]);
  });
});

describe("tick", () => {
  // Thu 2027-01-07 12:00 AKST = 21:00 UTC. Next week = 2027-01-11.
  const thuNoon = new Date("2027-01-07T21:00:00Z");
  const thuMorning = new Date("2027-01-07T20:59:00Z");
  const satNoon = new Date("2027-01-09T21:00:00Z");

  it("does nothing before Thursday noon", async () => {
    await team(9);
    const { notify, sent } = fakeNotifier();
    const weekly = createWeekly({ db, notify, zone: TZ, log });
    expect(await tick(thuMorning, { db, log, zone: TZ, weekly })).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it("generates and previews once, even when run twice in the same minute", async () => {
    await team(9);
    const { notify, sent } = fakeNotifier();
    const weekly = createWeekly({ db, notify, zone: TZ, log });
    const deps = { db, log, zone: TZ, weekly };
    const [a, b] = await Promise.all([tick(thuNoon, deps), tick(thuNoon, deps)]);
    expect([...a, ...b].sort()).toEqual(["generate", "preview"]);
    expect(await tick(thuNoon, deps)).toEqual([]);
    expect(sent.filter((m) => m.to === "admins")).toHaveLength(1);
    expect(stateOf(await weekShifts(db, WEEK, TZ))).toBe("draft");
  });

  it("reminds on Saturday only if still a draft, once", async () => {
    await team(9);
    const { notify, sent } = fakeNotifier();
    const weekly = createWeekly({ db, notify, zone: TZ, log });
    const deps = { db, log, zone: TZ, weekly };
    await tick(thuNoon, deps);
    expect(await tick(satNoon, deps)).toEqual(["draft_reminder"]);
    expect(await tick(satNoon, deps)).toEqual([]);
    expect(sent.filter((m) => m.to === "admins")).toHaveLength(2);
  });

  it("skips the Saturday reminder once published", async () => {
    await team(9);
    const { notify } = fakeNotifier();
    const weekly = createWeekly({ db, notify, zone: TZ, log });
    const deps = { db, log, zone: TZ, weekly };
    await tick(thuNoon, deps);
    await weekly.publish(WEEK, ownerId);
    expect(await tick(satNoon, deps)).toEqual([]);
  });

  it("catches up after downtime (first tick on Friday still generates)", async () => {
    await team(9);
    const { notify } = fakeNotifier();
    const weekly = createWeekly({ db, notify, zone: TZ, log });
    expect(await tick(new Date("2027-01-08T18:00:00Z"), { db, log, zone: TZ, weekly })).toEqual(["generate", "preview"]);
  });
});

describe("publish", () => {
  it("DMs every connected driver their own week once, and the owner the grid", async () => {
    const crew = await team(3);
    await db.insert(drivers).values({ name: "NotConnected", rotationPosition: 5 });
    const { notify, sent } = fakeNotifier();
    const weekly = createWeekly({ db, notify, zone: TZ, log });
    await generateWeek(db, WEEK, TZ);

    const res = await weekly.publish(WEEK, ownerId);
    expect(res).toEqual({ changed: 31, notified: 3 });
    const d0 = sent.find((m) => m.to === "D0")!.text;
    expect(d0).toContain("Wed Jan 13 · Morning 6a–2p · Car 2");
    expect(d0).toContain("Sat Jan 16 · Morning 6a–2p · Car 1");
    expect(sent.some((m) => m.to === "NotConnected")).toBe(false);
    expect(sent.filter((m) => m.to === "admins")).toHaveLength(1);

    // Publishing again (double tap, retry) sends nothing new.
    expect(await weekly.publish(WEEK, ownerId)).toEqual({ changed: 0, notified: 0 });
    expect(sent).toHaveLength(crew.length + 1);
  });
});
