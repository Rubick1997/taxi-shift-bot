import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { drivers, events, settings, shifts } from "../src/db/schema.js";
import { bootstrapOwner } from "../src/domain/owner.js";
import { generateWeek, publishWeek } from "../src/domain/schedule.js";
import { cantMakeIt, confirmShift } from "../src/domain/confirm.js";
import { assignDriver } from "../src/domain/assign.js";
import { driverHistory, driverNames } from "../src/domain/history.js";
import { buildExport, toCsv } from "../src/services/export.js";
import { historyText } from "../src/bot/history-format.js";
import { tick } from "../src/jobs/tick.js";
import { ask, clearPending, waitingFor } from "../src/bot/prompts.js";
import type { BotContext } from "../src/bot/context.js";
import { setupTestDb } from "./helpers/db.js";
import { fakeDeps } from "./helpers/fakes.js";

const TZ = "America/Anchorage";
const WEEK = "2027-01-11";

describe("toCsv", () => {
  it("quotes, escapes, adds a BOM and neutralises formulas", () => {
    const csv = toCsv(["A", "B"], [["x,y", 'say "hi"'], ["=1+1", null], ["Алия", 3]]);
    expect(csv.startsWith("﻿")).toBe(true);
    expect(csv).toBe('﻿A,B\r\n"x,y","say ""hi"""\r\n\'=1+1,\r\nАлия,3\r\n');
  });
});

describe("prompts", () => {
  it("remembers one question per user and forgets it after 10 minutes or on clear", async () => {
    vi.useFakeTimers();
    const ctx = { from: { id: 7 }, reply: async () => ({}) } as unknown as BotContext;
    await ask(ctx, { kind: "add_driver_name" }, "Name?");
    expect(waitingFor(7)).toEqual(expect.objectContaining({ kind: "add_driver_name" }));
    vi.advanceTimersByTime(10 * 60_000 + 1);
    expect(waitingFor(7)).toBeUndefined();
    await ask(ctx, { kind: "add_driver_name" }, "Name?");
    clearPending(7);
    expect(waitingFor(7)).toBeUndefined();
    vi.useRealTimers();
  });
});

describe("history and export (db)", () => {
  let db: Db;
  let pool: pg.Pool;
  let reset: () => Promise<void>;
  let ownerId: number;
  let peterId: number;
  let aliId: number;

  beforeAll(async () => {
    ({ db, pool, reset } = await setupTestDb());
  });
  afterAll(async () => pool?.end());
  beforeEach(async () => {
    await reset();
    await db.update(settings).set({ value: "2027-01-04" }).where(eq(settings.key, "rotation_anchor_week"));
    ownerId = (await bootstrapOwner(db, 42)).driver.id;
    await db.update(drivers).set({ name: "Rustam" }).where(eq(drivers.id, ownerId));
    const [p, a] = await db
      .insert(drivers)
      .values([
        { name: "Peter", tgUserId: 1001, rotationPosition: 0 },
        { name: "Ali", tgUserId: 1002 },
      ])
      .returning();
    peterId = p!.id;
    aliId = a!.id;
    await generateWeek(db, WEEK, TZ);
    await publishWeek(db, WEEK, TZ, ownerId);
  });

  it("tells a driver's story in plain sentences", async () => {
    const mine = await db.select().from(shifts).where(eq(shifts.driverId, peterId));
    const [first, second] = mine.sort((a, b) => a.date.localeCompare(b.date));
    const before = new Date("2027-01-10T12:00:00Z");
    await confirmShift(db, first!.id, peterId, before);
    await cantMakeIt(db, second!.id, peterId, before);
    await assignDriver(db, second!.id, aliId, ownerId);

    // Events are stamped with the real clock; move them into the test's window.
    await db.update(events).set({ at: new Date("2027-01-10T20:00:00Z") });
    const now = new Date("2027-01-20T12:00:00Z");
    const h = await driverHistory(db, peterId, TZ, now);
    expect(h.shifts.map((s) => s.date)).toEqual(["2027-01-13", "2027-01-15", "2027-01-16"]);
    const text = historyText("Peter", h.shifts, h.events, await driverNames(db), TZ);
    expect(text).toContain("📜 Peter: the last 30 days");
    expect(text).toContain("Wed, Jan 13 · Morning 6am–2pm · Car 2 ✅");
    expect(text).toContain("Peter confirmed Wed, Jan 13 Morning");
    expect(text).toContain("Peter couldn't make Thu, Jan 14 Morning");

    const ali = await driverHistory(db, aliId, TZ, now);
    const aliText = historyText("Ali", ali.shifts, ali.events, await driverNames(db), TZ);
    expect(aliText).toContain("Rustam put Ali on Thu, Jan 14 Morning");
  });

  it("exports shifts and history as spreadsheet files", async () => {
    const [shiftsFile, historyFile] = await buildExport(db, TZ);
    expect(shiftsFile!.name).toMatch(/^shifts-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(shiftsFile!.rows).toBe(31);
    const lines = shiftsFile!.data.replace("﻿", "").trim().split("\r\n");
    expect(lines[0]).toBe("Date,Day,Shift,Starts,Ends,Car,Driver,Status,Confirmed at,Slot");
    expect(lines).toContain("2027-01-13,Wed,Morning,2027-01-13 06:00,2027-01-13 14:00,Car 2,Peter,published,,M2");
    expect(historyFile!.data).toContain("Rustam published the week of Mon, Jan 11");
  });

  it("sends the weekly backup on Monday morning, once", async () => {
    const { deps, files } = fakeDeps(db, TZ);
    const monday0759 = new Date("2027-01-18T16:59:00Z"); // 07:59 AKST
    const monday0800 = new Date("2027-01-18T17:00:00Z");
    const tuesday = new Date("2027-01-19T17:00:00Z");
    expect(await tick(monday0759, deps)).not.toContain("weekly_csv");
    expect(await tick(monday0800, deps)).toContain("weekly_csv");
    expect(await tick(monday0800, deps)).not.toContain("weekly_csv");
    expect(files.map((f) => f.name.split("-")[0])).toEqual(["shifts", "history"]);
    // A bot started on Tuesday doesn't send a surprise backup.
    const fresh = fakeDeps(db, TZ);
    await db.execute("delete from job_runs where key like 'weekly_csv:%'" as never);
    expect(await tick(tuesday, fresh.deps)).not.toContain("weekly_csv");
  });
});
