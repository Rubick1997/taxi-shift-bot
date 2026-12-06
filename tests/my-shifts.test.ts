import { describe, expect, it } from "vitest";
import { cantMakeKeyboard } from "../src/bot/ui/keyboards.js";
import type { ShiftRow } from "../src/domain/schedule.js";

const row = (id: number, date: string, startsAt: string): ShiftRow => ({
  id,
  date,
  code: "M1",
  shiftType: "morning",
  status: "published",
  startsAt: new Date(startsAt),
  endsAt: new Date(new Date(startsAt).getTime() + 8 * 3600_000),
  driverId: 3,
  driverName: "Peter",
  vehicleLabel: "Car 1",
  confirmedAt: null,
});

describe("My shifts: can't-make-it buttons", () => {
  const now = new Date("2027-01-12T20:00:00Z");

  it("offers one button per shift that hasn't started, asking first (mx:)", () => {
    const kb = cantMakeKeyboard(
      [row(10, "2027-01-11", "2027-01-11T15:00:00Z"), row(11, "2027-01-13", "2027-01-13T15:00:00Z"), row(12, "2027-01-14", "2027-01-14T15:00:00Z")],
      now,
    )!;
    const buttons = kb.inline_keyboard.flat();
    expect(buttons.map((b) => ("callback_data" in b ? b.callback_data : ""))).toEqual(["mx:11", "mx:12"]);
    expect(buttons[0]!.text).toContain("Morning");
    for (const b of buttons) expect(("callback_data" in b ? b.callback_data : "").length).toBeLessThanOrEqual(64);
  });

  it("has no keyboard when every shift has started or there are none", () => {
    expect(cantMakeKeyboard([row(10, "2027-01-11", "2027-01-11T15:00:00Z")], now)).toBeUndefined();
    expect(cantMakeKeyboard([], now)).toBeUndefined();
  });
});
