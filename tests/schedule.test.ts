import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { drivers, events, regularShifts } from "../src/db/schema.js";
import { bootstrapOwner } from "../src/domain/owner.js";
import { generateWeek, publishWeek, stateOf, weekShifts } from "../src/domain/schedule.js";
import { regularFor, saveRegular, maskOf, MASK_MON_FRI } from "../src/domain/regular.js";
import { removeDriver } from "../src/domain/drivers.js";
import { tick } from "../src/jobs/tick.js";
import { setupTestDb } from "./helpers/db.js";
import { fakeDeps } from "./helpers/fakes.js";
import { giveRegular, team as makeTeam } from "./helpers/regular.js";

const TZ = "America/Anchorage";
const WEEK = "2027-01-11"; // a Monday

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
  ownerId = (await bootstrapOwner(db, 42)).driver.id;
});

/** n connected drivers D0.., driver i on pattern i (9 together fill every slot). */
const team = (n: number, patterns?: (number | null)[]) => makeTeam(db, n, patterns);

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
    // D1's pattern is Wed–Sat mornings; D0 (lower id) has Wed/Thu M1, so D1 gets M2 there.
    expect(rows.filter((r) => r.driverName === "D1").map((r) => `${r.date.slice(8)}${r.code}`)).toEqual(["13M2", "14M2", "15M1", "16M"]);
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

  it("skips unconnected, removed and admin drivers, leaving their slots empty", async () => {
    const [peter, unlinked, gone] = await db
      .insert(drivers)
      .values([
        { name: "Peter", tgUserId: 1 },
        { name: "Unlinked", tgUserId: null },
        { name: "Gone", tgUserId: 3, active: false },
      ])
      .returning();
    await giveRegular(db, peter!.id, [[1, "morning"], [2, "morning"], [3, "morning"], [4, "morning"]]);
    await giveRegular(db, unlinked!.id, [[5, "morning"]]);
    await giveRegular(db, gone!.id, [[6, "morning"]]);
    await giveRegular(db, ownerId, [[1, "evening"]]); // admins are never built in
    const res = await generateWeek(db, WEEK, TZ);
    expect(res).toEqual({ kind: "created", filled: 4, empty: 27 });
    const rows = await weekShifts(db, WEEK, TZ);
    expect(rows).toHaveLength(31);
    expect(rows.filter((r) => r.driverId !== null).every((r) => r.driverName === "Peter" && r.code === "M1")).toBe(true);
    // Everything else stays empty for the owner.
    expect(rows.filter((r) => r.date === WEEK && r.shiftType === "evening").map((r) => r.driverId)).toEqual([null, null]);
  });

  it("fills a shift type's slots in order by driver id (M1 then M2), extras ignored", async () => {
    const [a, b, c] = await team(3, [null, null, null]);
    // All three want Monday morning; capacity is 2. Saturday has room for 1.
    for (const d of [c!, a!, b!]) await giveRegular(db, d.id, [[1, "morning"], [6, "morning"]]);
    await generateWeek(db, WEEK, TZ);
    const rows = await weekShifts(db, WEEK, TZ);
    const at = (date: string, code: string) => rows.find((r) => r.date === date && r.code === code)!.driverId;
    expect(at(WEEK, "M1")).toBe(a!.id);
    expect(at(WEEK, "M2")).toBe(b!.id);
    expect(at("2027-01-16", "M")).toBe(a!.id);
    expect(rows.filter((r) => r.driverId === c!.id)).toEqual([]);
  });

  it("doesn't drop shifts for rest or weekly-limit rules (the owner approved the pattern)", async () => {
    const [d] = await db.insert(drivers).values({ name: "Busy", tgUserId: 9 }).returning();
    // Every evening plus Mon/Tue mornings: same day twice, evening→morning, and 9 a week.
    await giveRegular(db, d!.id, [
      ...[1, 2, 3, 4, 5, 6, 7].map((w) => [w, "evening"] as [number, "evening"]),
      [1, "morning"],
      [2, "morning"],
    ]);
    expect(await generateWeek(db, WEEK, TZ)).toMatchObject({ filled: 9 });
  });

  it("a rebuild (replaceDraft) picks up changed regular shifts", async () => {
    const [a] = await team(1);
    await generateWeek(db, WEEK, TZ);
    expect((await weekShifts(db, WEEK, TZ)).filter((r) => r.driverId === a!.id)).toHaveLength(4);

    expect(await saveRegular(db, a!.id, "morning", 0, ownerId)).toMatchObject({ kind: "saved", changed: true });
    expect(await saveRegular(db, a!.id, "evening", MASK_MON_FRI, ownerId)).toMatchObject({ kind: "saved", changed: true });
    // Not rebuilt yet: the draft keeps the old pattern.
    expect((await generateWeek(db, WEEK, TZ)).kind).toBe("exists");
    await generateWeek(db, WEEK, TZ, { replaceDraft: true });
    const mine = (await weekShifts(db, WEEK, TZ)).filter((r) => r.driverId === a!.id);
    expect(mine.map((r) => `${r.date.slice(8)}${r.code}`)).toEqual(["11E1", "12E1", "13E1", "14E1", "15E1"]);
  });
});

describe("saving regular shifts", () => {
  it("refuses a day that's already full and names who has it", async () => {
    const [a, b, c] = await team(3, [null, null, null]);
    expect((await saveRegular(db, a!.id, "morning", maskOf([1, 6]), ownerId)).kind).toBe("saved");
    expect((await saveRegular(db, b!.id, "morning", maskOf([1]), ownerId)).kind).toBe("saved");
    // Monday has 2 morning places (both taken); Saturday 1 (taken).
    expect(await saveRegular(db, c!.id, "morning", maskOf([1, 2]), ownerId)).toEqual({ kind: "full", weekday: 1, names: ["D0", "D1"] });
    expect(await saveRegular(db, c!.id, "morning", maskOf([6]), ownerId)).toEqual({ kind: "full", weekday: 6, names: ["D0"] });
    expect(await regularFor(db, c!.id)).toEqual([]);
    expect((await saveRegular(db, c!.id, "morning", maskOf([2, 3]), ownerId)).kind).toBe("saved");
  });

  it("two saves racing for the last place: only one gets it", async () => {
    const [a, b] = await team(2, [null, null]);
    const res = await Promise.all([
      saveRegular(db, a!.id, "midday", maskOf([7]), ownerId),
      saveRegular(db, b!.id, "midday", maskOf([7]), ownerId),
    ]);
    expect(res.map((r) => r.kind).sort()).toEqual(["full", "saved"]);
    expect(await db.select().from(regularShifts)).toHaveLength(1);
  });

  it("warns about rule problems unless forced, and logs the change", async () => {
    const [a] = await team(1, [null]);
    await saveRegular(db, a!.id, "evening", maskOf([7]), ownerId);
    const res = await saveRegular(db, a!.id, "morning", maskOf([1, 7]), ownerId);
    expect(res).toEqual({
      kind: "problems",
      problems: [{ kind: "same_day", weekday: 7 }, { kind: "no_rest", weekday: 7 }],
    });
    expect((await regularFor(db, a!.id)).length).toBe(1); // nothing saved

    expect(await saveRegular(db, a!.id, "morning", maskOf([1, 7]), ownerId, true)).toMatchObject({ kind: "saved", changed: true });
    expect(await regularFor(db, a!.id)).toHaveLength(3);
    const ev = await db.select().from(events).where(eq(events.type, "regular_changed"));
    expect(ev.at(-1)!.payload).toMatchObject({ driverId: a!.id, shiftType: "morning", weekdays: [1, 7] });

    // Saving the same days again changes nothing and logs nothing.
    expect(await saveRegular(db, a!.id, "morning", maskOf([1, 7]), ownerId, true)).toMatchObject({ changed: false });
    expect(await db.select().from(events).where(eq(events.type, "regular_changed"))).toHaveLength(ev.length);
  });

  it("removing a driver frees their regular shifts", async () => {
    const [a] = await team(1);
    expect(await regularFor(db, a!.id)).toHaveLength(4);
    await removeDriver(db, a!.id, ownerId);
    expect(await regularFor(db, a!.id)).toEqual([]);
    expect(await saveRegular(db, a!.id, "morning", 1, ownerId)).toEqual({ kind: "gone" });
  });
});

describe("tick", () => {
  // Thu 2027-01-07 12:00 AKST = 21:00 UTC. Next week = 2027-01-11.
  const thuNoon = new Date("2027-01-07T21:00:00Z");
  const thuMorning = new Date("2027-01-07T20:59:00Z");
  const satNoon = new Date("2027-01-09T21:00:00Z");

  it("does nothing before Thursday noon", async () => {
    await team(9);
    const { deps, sent } = fakeDeps(db, TZ);
    expect(await tick(thuMorning, deps)).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it("generates and previews once, even when run twice in the same minute", async () => {
    await team(9);
    const { deps, sent } = fakeDeps(db, TZ);
    const [a, b] = await Promise.all([tick(thuNoon, deps), tick(thuNoon, deps)]);
    expect([...a, ...b].sort()).toEqual(["generate", "preview"]);
    expect(await tick(thuNoon, deps)).toEqual([]);
    expect(sent.filter((m) => m.to === "admins")).toHaveLength(1);
    expect(stateOf(await weekShifts(db, WEEK, TZ))).toBe("draft");
  });

  it("reminds on Saturday only if still a draft, once", async () => {
    await team(9);
    const { deps, sent } = fakeDeps(db, TZ);
    await tick(thuNoon, deps);
    expect(await tick(satNoon, deps)).toEqual(["draft_reminder"]);
    expect(await tick(satNoon, deps)).toEqual([]);
    expect(sent.filter((m) => m.to === "admins")).toHaveLength(2);
  });

  it("skips the Saturday reminder once published", async () => {
    await team(9);
    const { deps } = fakeDeps(db, TZ);
    await tick(thuNoon, deps);
    await deps.weekly.publish(WEEK, ownerId);
    expect(await tick(satNoon, deps)).toEqual([]);
  });

  it("catches up after downtime (first tick on Friday still generates)", async () => {
    await team(9);
    const { deps } = fakeDeps(db, TZ);
    expect(await tick(new Date("2027-01-08T18:00:00Z"), deps)).toEqual(["generate", "preview"]);
  });
});

describe("publish", () => {
  it("DMs every connected driver their own week once, and the owner the grid", async () => {
    const crew = await team(3);
    const [nc] = await db.insert(drivers).values({ name: "NotConnected" }).returning();
    await giveRegular(db, nc!.id, [[3, "evening"]]);
    const { deps, sent } = fakeDeps(db, TZ);
    const weekly = deps.weekly;
    await generateWeek(db, WEEK, TZ);

    const res = await weekly.publish(WEEK, ownerId);
    expect(res).toEqual({ changed: 31, notified: 3 });
    const d1 = sent.find((m) => m.to === "D1")!.text;
    expect(d1).toContain("Wed, Jan 13 · Morning 6am–2pm · Car 2");
    expect(d1).toContain("Sat, Jan 16 · Morning 6am–2pm · Car 1");
    expect(sent.some((m) => m.to === "NotConnected")).toBe(false);
    expect(sent.filter((m) => m.to === "admins")).toHaveLength(1);

    // Publishing again (double tap, retry) sends nothing new.
    expect(await weekly.publish(WEEK, ownerId)).toEqual({ changed: 0, notified: 0 });
    expect(sent).toHaveLength(crew.length + 1);
  });
});
