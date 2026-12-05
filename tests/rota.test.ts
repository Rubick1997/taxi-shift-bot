import { describe, expect, it } from "vitest";
import { LINES, SLOTS_BY_DAY, TEMPLATE, describeLine, lineFor, planWeek, positionFor, shiftTypeOf, weekIndex, type RotaDriver } from "../src/domain/rota.js";
import { weekDates } from "../src/domain/time.js";

const TZ = "America/Anchorage";
const dayType = (day: number): "weekday" | "weekend" => (day >= 5 ? "weekend" : "weekday");

/** All 9 drivers, positions 0..8, connected. */
const nine: RotaDriver[] = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, active: true, tgUserId: 1000 + i, rotationPosition: i }));

describe("template", () => {
  it("has 9 lines of 7 days, 31 shifts, 3–4 per line", () => {
    expect(TEMPLATE).toHaveLength(LINES);
    const counts = TEMPLATE.map((row) => row.filter(Boolean).length);
    expect(counts.every((c) => c >= 3 && c <= 4)).toBe(true);
    expect(counts.reduce((a, b) => a + b)).toBe(31);
  });

  it("covers every slot exactly once each day (2/1/2 weekdays, 1/1/1 weekends)", () => {
    for (let day = 0; day < 7; day++) {
      const codes = TEMPLATE.map((row) => row[day]).filter(Boolean).sort();
      expect(codes).toEqual(SLOTS_BY_DAY[dayType(day)].map((s) => s.code).sort());
      const types = codes.map((c) => shiftTypeOf(c!, dayType(day)));
      const n = (t: string) => types.filter((x) => x === t).length;
      expect([n("morning"), n("midday"), n("evening")]).toEqual(day < 5 ? [2, 1, 2] : [1, 1, 1]);
    }
  });

  it("never puts an evening before a morning: within a line or Sunday→Monday into the next line", () => {
    const type = (line: number, day: number) => {
      const code = TEMPLATE[line]![day];
      return code ? shiftTypeOf(code, dayType(day)) : null;
    };
    for (let line = 0; line < LINES; line++) {
      for (let day = 0; day < 6; day++) {
        expect(type(line, day) === "evening" && type(line, day + 1) === "morning", `L${line + 1} day ${day}`).toBe(false);
      }
      // Next week the same driver works the next line (position + 1).
      const next = (line + 1) % LINES;
      expect(type(line, 6) === "evening" && type(next, 0) === "morning", `L${line + 1}→L${next + 1}`).toBe(false);
    }
  });

  it("describes lines for the owner", () => {
    expect(describeLine(0)).toBe("Mo🌅 Tu🌅 We🌅 Th🌅");
    expect(describeLine(7)).toBe("Mo☀️ Fr☀️ Su🌙");
  });
});

describe("rotation math", () => {
  it("advances one line per week and wraps after 9", () => {
    expect(lineFor(0, 0)).toBe(0);
    expect(lineFor(0, 1)).toBe(1);
    expect(lineFor(8, 1)).toBe(0);
    expect(lineFor(3, 9)).toBe(3);
    expect(lineFor(0, -1)).toBe(8);
    for (let w = -10; w < 20; w++) for (let l = 0; l < 9; l++) expect(lineFor(positionFor(l, w), w)).toBe(l);
  });

  it("counts weeks from the anchor, across DST", () => {
    expect(weekIndex("2027-01-11", "2027-01-11")).toBe(0);
    expect(weekIndex("2027-03-15", "2027-03-08")).toBe(1); // spans the March change
    expect(weekIndex("2027-01-04", "2027-01-11")).toBe(-1);
  });
});

describe("planWeek", () => {
  const dates = weekDates("2027-01-11", TZ);

  it("with 9 drivers, fills all 31 slots in every week of the cycle", () => {
    for (let w = 0; w < 9; w++) {
      const plan = planWeek(dates, w, nine);
      expect(plan).toHaveLength(31);
      expect(plan.every((s) => s.driverId !== null)).toBe(true);
      const perDriver = nine.map((d) => plan.filter((s) => s.driverId === d.id).length);
      expect(perDriver.every((c) => c >= 3 && c <= 4)).toBe(true);
    }
  });

  it("holds the rest rule across 9 consecutive weeks (incl. every Sunday→Monday)", () => {
    let prev: { date: string; shiftType: "morning" | "midday" | "evening"; driverId: number }[] = [];
    let monday = "2027-01-11";
    for (let w = 0; w < 10; w++) {
      const days = weekDates(monday, TZ);
      const plan = planWeek(days, w, nine, prev);
      expect(plan.every((s) => s.driverId !== null), `week ${w}`).toBe(true);
      prev = plan.filter((s) => s.date === days[6]).map((s) => ({ date: s.date, shiftType: s.shiftType, driverId: s.driverId! }));
      monday = new Date(Date.parse(days[0]!) + 7 * 864e5).toISOString().slice(0, 10);
    }
  });

  it("leaves slots empty when drivers are missing or not connected", () => {
    const some: RotaDriver[] = [
      { id: 1, active: true, tgUserId: 1, rotationPosition: 0 }, // L1 in week 0
      { id: 2, active: true, tgUserId: null, rotationPosition: 3 }, // not connected
      { id: 3, active: true, tgUserId: 3, rotationPosition: null }, // no line
    ];
    const plan = planWeek(dates, 0, some);
    expect(plan).toHaveLength(31);
    expect(plan.filter((s) => s.driverId === 1).map((s) => `${s.date}:${s.code}`)).toEqual([
      "2027-01-11:M1", "2027-01-12:M1", "2027-01-13:M1", "2027-01-14:M1",
    ]);
    expect(plan.filter((s) => s.driverId !== null)).toHaveLength(4);
  });

  it("skips a template shift that would break the rest rule with last week", () => {
    // L1 driver (position 0) starts Monday morning; give them last Sunday evening.
    const plan = planWeek(dates, 0, nine, [{ date: "2027-01-10", shiftType: "evening", driverId: 1 }]);
    expect(plan.find((s) => s.date === "2027-01-11" && s.code === "M1")!.driverId).toBeNull();
    expect(plan.find((s) => s.date === "2027-01-12" && s.code === "M1")!.driverId).toBe(1);
  });
});
