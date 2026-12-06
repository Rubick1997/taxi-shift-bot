import { describe, expect, it } from "vitest";
import { cb, regularCallbacks } from "../src/bot/callbacks.js";

const BIG = 2_147_483_647;
const WEEK = "2026-12-07";

// Expected strings are the literals the handlers used before the builders existed.
const cases: [string, string, string][] = [
  ["driverPage", cb.driverPage(7), "dp:7"],
  ["allDrivers", cb.allDrivers, "dv"],
  ["newLink", cb.newLink(7), "rl:7"],
  ["removeDriver", cb.removeDriver(7), "rd:7"],
  ["markPaid n", cb.markPaid(7, "n"), "pq:7:n"],
  ["markPaid p", cb.markPaid(7, "p"), "pq:7:p"],
  ["markPaid l", cb.markPaid(7, "l"), "pq:7:l"],
  ["rebuild", cb.rebuild(WEEK), "gr:2026-12-07"],
  ["editWeek", cb.editWeek(WEEK), "ed:2026-12-07"],
  ["publish", cb.publish(WEEK), "p:2026-12-07"],
  ["cantMakeYes", cb.cantMakeYes(12), "xy:12"],
  ["confirm", cb.confirm(12), "c:12"],
  ["cantMake", cb.cantMake(12), "x:12"],
  ["take", cb.take(12), "t:12"],
  ["regularOverview", cb.regularOverview, "rg0"],
  ["regular.driver", regularCallbacks.driver(7, "o"), "rgd:7:o"],
  ["regular.toggler", regularCallbacks.toggler(7, "midday", 127, "p"), "rgt:7:d:127:p"],
  ["regular.locked", regularCallbacks.locked(7, "evening", 3), "rgl:7:e:3"],
  ["regular.save", regularCallbacks.save(7, "morning", 5, "o"), "rgs:7:m:5:o"],
  ["regular.force", regularCallbacks.force(7, "morning", 5, "p"), "rgf:7:m:5:p"],
];

describe("callback builders", () => {
  it.each(cases)("%s returns the existing string", (_n, actual, expected) => {
    expect(actual).toBe(expected);
  });

  it("stays within 64 bytes with worst-case ids", () => {
    const worst = [
      cb.driverPage(BIG), cb.newLink(BIG), cb.removeDriver(BIG), cb.markPaid(BIG, "n"),
      cb.rebuild(WEEK), cb.editWeek(WEEK), cb.publish(WEEK), cb.cantMakeYes(BIG), cb.confirm(BIG),
      cb.cantMake(BIG), cb.take(BIG),
      regularCallbacks.driver(BIG, "o"), regularCallbacks.toggler(BIG, "midday", 127, "p"),
      regularCallbacks.locked(BIG, "evening", 7), regularCallbacks.save(BIG, "morning", 127, "o"),
      regularCallbacks.force(BIG, "morning", 127, "p"),
    ];
    for (const s of worst) expect(Buffer.byteLength(s)).toBeLessThanOrEqual(64);
  });
});
