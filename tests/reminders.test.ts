import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { drivers, events, settings, shifts } from "../src/db/schema.js";
import { bootstrapOwner } from "../src/domain/owner.js";
import { generateWeek, publishWeek } from "../src/domain/schedule.js";
import { cantMakeIt, confirmShift } from "../src/domain/confirm.js";
import { tick } from "../src/jobs/tick.js";
import { createReminders } from "../src/services/reminders.js";
import type { Notifier } from "../src/bot/notify.js";
import { setupTestDb } from "./helpers/db.js";
import { fakeDeps, silentLog } from "./helpers/fakes.js";

const TZ = "America/Anchorage";
const WEEK = "2027-01-11"; // week index 1 from the anchor: position 0 works L2

// Peter's first shift in WEEK: Wed Jan 13, Morning (M2, Car 2), 06:00 AKST = 15:00Z.
const DAY_BEFORE_1759 = new Date("2027-01-13T02:59:00Z"); // Tue 17:59 local
const DAY_BEFORE_1800 = new Date("2027-01-13T03:00:00Z"); // Tue 18:00
const DAY_BEFORE_2100 = new Date("2027-01-13T06:00:00Z"); // Tue 21:00
const SHIFT_DAY_0400 = new Date("2027-01-13T13:00:00Z"); // Wed 04:00 (2h before)
const SHIFT_START = new Date("2027-01-13T15:00:00Z");

let db: Db;
let pool: pg.Pool;
let reset: () => Promise<void>;
let peterId: number;
let shiftId: number;

beforeAll(async () => {
  ({ db, pool, reset } = await setupTestDb());
});
afterAll(async () => pool?.end());
beforeEach(async () => {
  await reset();
  await db.update(settings).set({ value: "2027-01-04" }).where(eq(settings.key, "rotation_anchor_week"));
  await bootstrapOwner(db, 42);
  const [peter] = await db.insert(drivers).values({ name: "Peter", tgUserId: 1001, rotationPosition: 0 }).returning();
  peterId = peter!.id;
  await generateWeek(db, WEEK, TZ);
  await publishWeek(db, WEEK, TZ, null);
  const [s] = await db
    .select()
    .from(shifts)
    .where(and(eq(shifts.date, "2027-01-13"), eq(shifts.driverId, peterId)));
  shiftId = s!.id;
});

describe("reminders via tick()", () => {
  it("sends the day-before reminder at 18:00 local, with Confirm / Can't make it", async () => {
    const { deps, sent } = fakeDeps(db, TZ);
    expect(await tick(DAY_BEFORE_1759, deps)).toEqual([]);
    expect(await tick(DAY_BEFORE_1800, deps)).toEqual(["reminder"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("Peter");
    expect(sent[0]!.text).toContain("Tomorrow: Morning 6am–2pm, Car 2");
    expect(sent[0]!.buttons).toEqual([`c:${shiftId}`, `x:${shiftId}`]);
  });

  it("is idempotent: two ticks in the same minute send one reminder", async () => {
    const { deps, sent } = fakeDeps(db, TZ);
    await Promise.all([tick(DAY_BEFORE_1800, deps), tick(DAY_BEFORE_1800, deps)]);
    await tick(DAY_BEFORE_1800, deps);
    expect(sent.filter((m) => m.to === "Peter")).toHaveLength(1);
  });

  it("re-pings once at 21:00, then alerts the owner 2h before start", async () => {
    const { deps, sent } = fakeDeps(db, TZ);
    await tick(DAY_BEFORE_1800, deps);
    expect(await tick(DAY_BEFORE_2100, deps)).toEqual(["reping"]);
    expect(await tick(DAY_BEFORE_2100, deps)).toEqual([]);
    expect(await tick(SHIFT_DAY_0400, deps)).toEqual(["owner_unconfirmed"]);
    expect(await tick(SHIFT_DAY_0400, deps)).toEqual([]);
    expect(sent.map((m) => m.to)).toEqual(["Peter", "Peter", "admins"]);
    expect(sent[2]!.text).toBe("⚠️ Peter hasn't confirmed Wed, Jan 13 Morning (Car 2).");
    // Nothing after the shift started.
    expect(await tick(SHIFT_START, deps)).toEqual([]);
  });

  it("stops once the driver confirms", async () => {
    const { deps, sent } = fakeDeps(db, TZ);
    await tick(DAY_BEFORE_1800, deps);
    expect((await confirmShift(db, shiftId, peterId, DAY_BEFORE_1800)).kind).toBe("confirmed");
    expect(await tick(DAY_BEFORE_2100, deps)).toEqual([]);
    expect(await tick(SHIFT_DAY_0400, deps)).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it("after downtime, sends the reminder first and the re-ping 30+ minutes later", async () => {
    const { deps } = fakeDeps(db, TZ);
    const late = new Date("2027-01-13T07:00:00Z"); // Tue 22:00, bot was down at 18:00 and 21:00
    expect(await tick(late, deps)).toEqual(["reminder"]);
    expect(await tick(new Date(late.getTime() + 10 * 60_000), deps)).toEqual([]);
    expect(await tick(new Date(late.getTime() + 31 * 60_000), deps)).toEqual(["reping"]);
  });

  it("retries on the next tick when Telegram fails", async () => {
    let fail = true;
    const sent: string[] = [];
    const flaky: Notifier = {
      dm: async (_d, text) => {
        if (fail) throw new Error("network down");
        sent.push(text);
        return undefined;
      },
      dmUser: async () => undefined,
      toAdmins: async () => {},
      edit: async () => {},
      filesToAdmins: async () => {},
    };
    const reminders = createReminders({ db, notify: flaky, zone: TZ, log: silentLog });
    expect(await reminders.run(DAY_BEFORE_1800)).toEqual([]);
    fail = false;
    expect(await reminders.run(new Date(DAY_BEFORE_1800.getTime() + 60_000))).toEqual(["reminder"]);
    expect(sent).toHaveLength(1);
  });
});

describe("confirm and can't make it", () => {
  it("confirm is idempotent and only for the assigned driver", async () => {
    const [ali] = await db.insert(drivers).values({ name: "Ali", tgUserId: 2002 }).returning();
    expect((await confirmShift(db, shiftId, ali!.id)).kind).toBe("not_yours");
    expect((await confirmShift(db, shiftId, peterId, DAY_BEFORE_1800)).kind).toBe("confirmed");
    expect((await confirmShift(db, shiftId, peterId, DAY_BEFORE_1800)).kind).toBe("already");
    expect(await db.select().from(events).where(eq(events.type, "confirmed"))).toHaveLength(1);
  });

  it("can't make it opens the shift, logs it, and ends reminders", async () => {
    const { deps } = fakeDeps(db, TZ);
    await tick(DAY_BEFORE_1800, deps);
    const res = await cantMakeIt(db, shiftId, peterId, DAY_BEFORE_1800);
    expect(res.kind).toBe("opened");
    const [row] = await db.select().from(shifts).where(eq(shifts.id, shiftId));
    expect(row).toMatchObject({ status: "open", driverId: null, confirmedAt: null });
    expect(await db.select().from(events).where(eq(events.type, "cant_make_it"))).toHaveLength(1);
    // Old buttons now do nothing harmful.
    expect((await confirmShift(db, shiftId, peterId, DAY_BEFORE_1800)).kind).toBe("not_yours");
    expect((await cantMakeIt(db, shiftId, peterId, DAY_BEFORE_1800)).kind).toBe("not_yours");
    // No re-ping or "unconfirmed" alert for an open shift; the owner gets
    // the "still no driver" alert instead (milestone 5).
    expect(await tick(DAY_BEFORE_2100, deps)).toEqual([]);
    expect(await tick(SHIFT_DAY_0400, deps)).toEqual(["owner_unfilled"]);
  });

  it("can't drop a shift that already started", async () => {
    expect((await cantMakeIt(db, shiftId, peterId, SHIFT_START)).kind).toBe("started");
  });
});
