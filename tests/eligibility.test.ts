import { describe, expect, it } from "vitest";
import { WEEKLY_CAP, canWork } from "../src/domain/eligibility.js";

const ok = { active: true, tgUserId: 1 };

describe("canWork", () => {
  it("allows a free, connected driver", () => {
    expect(canWork(ok, { date: "2027-01-12", shiftType: "morning" }, [])).toEqual({ ok: true });
  });

  it("rejects inactive and unconnected drivers", () => {
    expect(canWork({ active: false, tgUserId: 1 }, { date: "2027-01-12", shiftType: "morning" }, [])).toEqual({ ok: false, reasons: ["inactive"] });
    expect(canWork({ active: true, tgUserId: null }, { date: "2027-01-12", shiftType: "morning" }, [])).toEqual({ ok: false, reasons: ["unlinked"] });
  });

  it("rejects a second shift the same day", () => {
    const r = canWork(ok, { date: "2027-01-12", shiftType: "evening" }, [{ date: "2027-01-12", shiftType: "morning" }]);
    expect(r).toEqual({ ok: false, reasons: ["same_day"] });
  });

  it("rejects morning after an evening, and evening before a morning", () => {
    expect(canWork(ok, { date: "2027-01-12", shiftType: "morning" }, [{ date: "2027-01-11", shiftType: "evening" }])).toEqual({ ok: false, reasons: ["evening_before"] });
    expect(canWork(ok, { date: "2027-01-11", shiftType: "evening" }, [{ date: "2027-01-12", shiftType: "morning" }])).toEqual({ ok: false, reasons: ["morning_after"] });
  });

  it("checks rest across Sunday→Monday (week boundary)", () => {
    expect(canWork(ok, { date: "2027-01-18", shiftType: "morning" }, [{ date: "2027-01-17", shiftType: "evening" }]).ok).toBe(false);
  });

  it("allows mid-day before a morning and evening after a morning", () => {
    expect(canWork(ok, { date: "2027-01-12", shiftType: "morning" }, [{ date: "2027-01-11", shiftType: "midday" }]).ok).toBe(true);
    expect(canWork(ok, { date: "2027-01-12", shiftType: "evening" }, [{ date: "2027-01-11", shiftType: "morning" }]).ok).toBe(true);
  });

  it(`caps at ${WEEKLY_CAP} shifts per Mon–Sun week`, () => {
    const five = ["2027-01-11", "2027-01-12", "2027-01-13", "2027-01-14", "2027-01-15"].map((date) => ({ date, shiftType: "midday" as const }));
    expect(canWork(ok, { date: "2027-01-17", shiftType: "midday" }, five)).toEqual({ ok: false, reasons: ["weekly_cap"] });
    // Shifts from the previous week don't count.
    expect(canWork(ok, { date: "2027-01-18", shiftType: "midday" }, five).ok).toBe(true);
  });
});
