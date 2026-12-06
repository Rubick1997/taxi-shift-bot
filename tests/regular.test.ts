import { describe, expect, it } from "vitest";
import {
  MASK_ALL,
  MASK_MON_FRI,
  MASK_SAT_SUN,
  SLOTS_BY_DAY,
  WEEKDAYS,
  capacity,
  daysOf,
  describeDays,
  maskOf,
  parseMask,
  patternProblems,
  planWeek,
  problemText,
  type PatternEntry,
} from "../src/domain/regular.js";
import { regularCallbacks } from "../src/bot/callbacks.js";
import { regularLine } from "../src/bot/format/driver.js";
import { markPaidKeyboard } from "../src/bot/ui/keyboards.js";
import { eventSentence } from "../src/bot/format/history.js";
import type { EventRow } from "../src/domain/history.js";
import type { ShiftType } from "../src/domain/time.js";
import { weekDates } from "../src/domain/time.js";
import { PATTERNS } from "./helpers/regular.js";

const TZ = "America/Anchorage";
const p = (weekday: number, shiftType: ShiftType): PatternEntry => ({ weekday, shiftType });

describe("day masks", () => {
  it("encodes Mon as bit 0 … Sun as bit 6 and round-trips", () => {
    expect(maskOf([1])).toBe(1);
    expect(maskOf([7])).toBe(64);
    expect(maskOf([1, 2, 3, 4, 5])).toBe(MASK_MON_FRI);
    expect(maskOf([6, 7])).toBe(MASK_SAT_SUN);
    expect(maskOf(WEEKDAYS)).toBe(MASK_ALL);
    for (let m = 0; m <= MASK_ALL; m++) expect(maskOf(daysOf(m))).toBe(m);
    expect(daysOf(0b1000101)).toEqual([1, 3, 7]);
  });

  it("parses only 0..127 from callback data", () => {
    expect(parseMask("0")).toBe(0);
    expect(parseMask("127")).toBe(127);
    expect(parseMask("128")).toBeUndefined();
    expect(parseMask("-1")).toBeUndefined();
    expect(parseMask("1a")).toBeUndefined();
    expect(parseMask("0127")).toBeUndefined();
  });

  it("describes days plainly", () => {
    expect(describeDays([1, 2, 3, 4, 5])).toBe("Mon–Fri");
    expect(describeDays([6, 7])).toBe("Sat, Sun");
    expect(describeDays([1, 3, 4, 5])).toBe("Mon, Wed–Fri");
    expect(describeDays([7, 1])).toBe("Mon, Sun");
    expect(describeDays(WEEKDAYS)).toBe("every day");
    expect(describeDays([])).toBe("none");
    expect(regularLine([p(1, "morning"), p(2, "morning"), p(3, "morning"), p(6, "evening"), p(7, "evening")])).toBe(
      "📌 Regular: 🌅 Mon–Wed · 🌙 Sat, Sun",
    );
    expect(regularLine([])).toBe("📌 No regular shifts");
  });
});

describe("capacity", () => {
  it("is 2/1/2 on weekdays and 1/1/1 on weekends", () => {
    for (const d of [1, 2, 3, 4, 5]) expect([capacity(d, "morning"), capacity(d, "midday"), capacity(d, "evening")]).toEqual([2, 1, 2]);
    for (const d of [6, 7]) expect([capacity(d, "morning"), capacity(d, "midday"), capacity(d, "evening")]).toEqual([1, 1, 1]);
  });
});

describe("pattern problems", () => {
  it("finds none in a normal pattern", () => {
    expect(patternProblems([p(1, "morning"), p(2, "morning"), p(3, "evening"), p(5, "morning")])).toEqual([]);
  });

  it("flags two shifts on the same weekday", () => {
    expect(patternProblems([p(2, "morning"), p(2, "evening")])).toEqual([{ kind: "same_day", weekday: 2 }]);
  });

  it("flags an evening followed by the next morning, including Sun → Mon (the week repeats)", () => {
    expect(patternProblems([p(3, "evening"), p(4, "morning")])).toEqual([{ kind: "no_rest", weekday: 3 }]);
    expect(patternProblems([p(7, "evening"), p(1, "morning")])).toEqual([{ kind: "no_rest", weekday: 7 }]);
    // Morning before an evening is fine; so is mid-day after an evening.
    expect(patternProblems([p(3, "morning"), p(4, "evening"), p(5, "midday")])).toEqual([]);
  });

  it("flags more than 5 shifts a week, but not exactly 5", () => {
    expect(patternProblems([1, 2, 3, 4, 5].map((d) => p(d, "midday")))).toEqual([]);
    expect(patternProblems([1, 2, 3, 4, 5, 6].map((d) => p(d, "midday")))).toEqual([{ kind: "over_cap", count: 6 }]);
  });

  it("explains problems in plain words", () => {
    expect(problemText({ kind: "no_rest", weekday: 7 }, "Sam")).toBe("Evening on Sun, then Morning on Mon: no rest in between");
    expect(problemText({ kind: "same_day", weekday: 2 }, "Sam")).toBe("Sam would have more than one shift on Tue");
    expect(problemText({ kind: "over_cap", count: 6 }, "Sam")).toBe("6 shifts a week (the limit is 5)");
  });
});

describe("planWeek", () => {
  const dates = weekDates("2027-01-11", TZ);
  const all = PATTERNS.flatMap((entries, i) => entries.map(([weekday, shiftType]) => ({ driverId: i + 1, weekday, shiftType })));

  it("with the nine test patterns fills all 31 slots, each driver 3–4 shifts", () => {
    const plan = planWeek(dates, all);
    expect(plan).toHaveLength(31);
    expect(plan.every((s) => s.driverId !== null)).toBe(true);
    for (let id = 1; id <= 9; id++) {
      const n = plan.filter((s) => s.driverId === id).length;
      expect(n >= 3 && n <= 4).toBe(true);
    }
    // Slot codes per day follow SLOTS_BY_DAY.
    for (const [i, date] of dates.entries()) {
      expect(plan.filter((s) => s.date === date).map((s) => s.code)).toEqual(SLOTS_BY_DAY[i >= 5 ? "weekend" : "weekday"].map((s) => s.code));
    }
  });

  it("fills M1 before M2 by driver id and ignores drivers beyond capacity", () => {
    const plan = planWeek(dates, [
      { driverId: 9, weekday: 1, shiftType: "morning" },
      { driverId: 4, weekday: 1, shiftType: "morning" },
      { driverId: 7, weekday: 1, shiftType: "morning" },
      { driverId: 5, weekday: 6, shiftType: "evening" },
      { driverId: 2, weekday: 6, shiftType: "evening" },
    ]);
    const at = (date: string, code: string) => plan.find((s) => s.date === date && s.code === code)!.driverId;
    expect(at("2027-01-11", "M1")).toBe(4);
    expect(at("2027-01-11", "M2")).toBe(7);
    expect(at("2027-01-16", "E")).toBe(2);
    expect(plan.filter((s) => s.driverId !== null)).toHaveLength(3);
  });

  it("leaves everything empty with no patterns", () => {
    const plan = planWeek(dates, []);
    expect(plan).toHaveLength(31);
    expect(plan.every((s) => s.driverId === null)).toBe(true);
  });
});

describe("callback data", () => {
  it("new regular-shift and points buttons stay ≤ 64 bytes even with huge ids", () => {
    const big = 2_147_483_647;
    const all = [
      regularCallbacks.driver(big, "o"),
      regularCallbacks.toggler(big, "midday", MASK_ALL, "p"),
      regularCallbacks.locked(big, "evening", 7),
      regularCallbacks.save(big, "morning", MASK_ALL, "o"),
      regularCallbacks.force(big, "morning", MASK_ALL, "p"),
      `pq:${big}:l`,
      `py:${big}:n`,
      ...markPaidKeyboard(big, "n").inline_keyboard.flat().map((b) => ("callback_data" in b ? b.callback_data : "")),
    ];
    expect(all[1]).toBe(`rgt:${big}:d:127:p`);
    for (const data of all) expect(Buffer.byteLength(data, "utf8")).toBeLessThanOrEqual(64);
  });
});

describe("history sentences", () => {
  const ev = (type: string, payload: Record<string, unknown>, shift = true): EventRow => ({
    id: 1,
    at: new Date(),
    type,
    actorName: "Rustam",
    shiftId: shift ? 5 : null,
    shiftDate: shift ? "2027-01-11" : null,
    shiftType: shift ? "morning" : null,
    vehicleLabel: shift ? "Car 1" : null,
    payload,
  });
  const names = new Map([[3, "Sam"]]);

  it("reads regular-shift changes and points as sentences", () => {
    expect(eventSentence(ev("regular_changed", { driverId: 3, shiftType: "evening", weekdays: [6, 7] }, false), names)).toBe(
      "Rustam set Sam's regular Evening days: Sat, Sun",
    );
    expect(eventSentence(ev("points_awarded", { driverId: 3 }), names)).toBe("Sam got 1 point for covering Mon, Jan 11 Morning");
    expect(eventSentence(ev("points_removed", { driverId: 3 }), names)).toBe("Sam lost the point for covering Mon, Jan 11 Morning");
    expect(eventSentence(ev("points_paid", { driverId: 3, points: 10, dollars: 50 }, false), names)).toBe("Rustam marked $50 paid to Sam (10 points)");
    expect(eventSentence(ev("week_generated", { weekStart: "2027-01-11" }, false), names)).toBe(
      "The week of Mon, Jan 11 was built from regular shifts",
    );
    // Old rows from the rotation days still read fine.
    expect(eventSentence(ev("rotation_changed", { driverId: 3 }, false), names)).toBe("Rustam changed Sam's rotation line");
  });
});
