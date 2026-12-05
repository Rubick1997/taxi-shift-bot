import { describe, expect, it } from "vitest";
import { dayTypeOf, shiftInstants, weekDates, weekStartOf } from "../src/domain/time.js";

const TZ = "America/Anchorage";

describe("shiftInstants in America/Anchorage", () => {
  it("uses AKST (UTC-9) in winter", () => {
    const { startsAt, endsAt } = shiftInstants("2027-01-12", "morning", TZ);
    expect(startsAt.toISOString()).toBe("2027-01-12T15:00:00.000Z");
    expect(endsAt.toISOString()).toBe("2027-01-12T23:00:00.000Z");
  });

  it("uses AKDT (UTC-8) in summer", () => {
    const { startsAt } = shiftInstants("2027-07-12", "morning", TZ);
    expect(startsAt.toISOString()).toBe("2027-07-12T14:00:00.000Z");
  });

  // 2027-03-14: clocks jump 02:00 -> 03:00 local.
  it("handles the March DST change", () => {
    expect(shiftInstants("2027-03-13", "morning", TZ).startsAt.toISOString()).toBe("2027-03-13T15:00:00.000Z");
    expect(shiftInstants("2027-03-14", "morning", TZ).startsAt.toISOString()).toBe("2027-03-14T14:00:00.000Z");
    expect(shiftInstants("2027-03-14", "evening", TZ).endsAt.toISOString()).toBe("2027-03-15T06:00:00.000Z");
  });

  // 2027-11-07: clocks fall back 02:00 -> 01:00 local.
  it("handles the November DST change", () => {
    expect(shiftInstants("2027-11-06", "midday", TZ).startsAt.toISOString()).toBe("2027-11-06T18:00:00.000Z");
    expect(shiftInstants("2027-11-07", "midday", TZ).startsAt.toISOString()).toBe("2027-11-07T19:00:00.000Z");
  });

  it("keeps every shift 8 hours long across DST", () => {
    for (const d of ["2027-03-14", "2027-11-07"]) {
      for (const t of ["morning", "midday", "evening"] as const) {
        const { startsAt, endsAt } = shiftInstants(d, t, TZ);
        expect(endsAt.getTime() - startsAt.getTime()).toBe(8 * 3600_000);
      }
    }
  });
});

describe("week math", () => {
  it("finds the local Monday, even when UTC is already on the next day", () => {
    // Sunday 2027-01-17 20:00 AKST = Monday 05:00 UTC
    expect(weekStartOf(new Date("2027-01-18T05:00:00Z"), TZ)).toBe("2027-01-11");
  });

  it("lists Monday..Sunday and classifies day types", () => {
    const days = weekDates("2027-01-11", TZ);
    expect(days).toEqual([
      "2027-01-11", "2027-01-12", "2027-01-13", "2027-01-14", "2027-01-15", "2027-01-16", "2027-01-17",
    ]);
    expect(days.map((d) => dayTypeOf(d, TZ))).toEqual([
      "weekday", "weekday", "weekday", "weekday", "weekday", "weekend", "weekend",
    ]);
  });

  it("rejects a non-Monday week start", () => {
    expect(() => weekDates("2027-01-12", TZ)).toThrow();
  });
});
