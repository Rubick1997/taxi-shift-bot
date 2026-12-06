import type { ShiftType } from "../domain/time.js";

/**
 * Every callback-data string the bot builds, in one place. Telegram limits
 * callback data to 64 bytes. Prefix table (<d> driver, <s> shift, <o> offer,
 * <week>/<date> ISO dates, <m> day mask, <t> type code m|d|e, <o> origin p|o|n|l):
 *
 *   Drivers   da add · dv all drivers · dp:<d> driver page · dg:<d>/dgf:<d>:<s> give a shift
 *             rl:<d>/ry:<d> new link (ask/confirmed) · rd:<d>/rc:<d> remove (ask/confirmed) · x cancel
 *   Regular   rg0 overview (new message) · rg overview (same message) · rgd:<d>:<o> a driver
 *             rgt:<d>:<t>:<m>:<o> day toggler · rgl:<d>:<t>:<day> locked day
 *             rgs:<d>:<t>:<m>:<o> save · rgf:<d>:<t>:<m>:<o> save anyway
 *   Schedule  gr:<week> rebuild (ask) · p:<week> publish · ed:<week> edit draft
 *   Editor    cal:<week> calendar · sd:<date> day · ss:<s> shift card · sp:<s> driver picker
 *             sa:<s>:<d>/sf:<s>:<d> assign (anyway) · su:<s>/sux:<s> unassign · sv:<s>/svs:<s>:<v> car
 *             so:<s> offer · noop:hdr / noop:empty explain-only buttons
 *   Driver    c:<s> confirm · x:<s> can't make it (ask) · xy:<s> yes · xn:<s> keep it
 *             mx:<s> can't make it from My shifts · mxn back to My shifts · t:<o> take an offer
 *   Points    pq:<d>:<o> mark paid (ask) · ptl points list
 *
 * Anchored-regex collisions to respect when adding handlers: `x` vs `^x:\d+$`,
 * `p:` vs `pp:`/`pq:`/`pb:`, `rg` vs `rg0`.
 */

export type Origin = "p" | "o";

const TYPE_CODE: Record<ShiftType, string> = { morning: "m", midday: "d", evening: "e" };

export const cb = {
  driverPage: (d: number) => `dp:${d}`,
  allDrivers: "dv",
  newLink: (d: number) => `rl:${d}`,
  removeDriver: (d: number) => `rd:${d}`,
  /** origin n = from a notification, p = driver page, l = points list */
  markPaid: (d: number, o: "n" | "p" | "l") => `pq:${d}:${o}`,
  rebuild: (week: string) => `gr:${week}`,
  editWeek: (week: string) => `ed:${week}`,
  publish: (week: string) => `p:${week}`,
  cantMakeYes: (shiftId: number) => `xy:${shiftId}`,
  confirm: (shiftId: number) => `c:${shiftId}`,
  cantMake: (shiftId: number) => `x:${shiftId}`,
  take: (offerId: number) => `t:${offerId}`,
  regularOverview: "rg0",
} as const;

export const regularCallbacks = {
  driver: (d: number, o: Origin) => `rgd:${d}:${o}`,
  toggler: (d: number, t: ShiftType, mask: number, o: Origin) => `rgt:${d}:${TYPE_CODE[t]}:${mask}:${o}`,
  locked: (d: number, t: ShiftType, day: number) => `rgl:${d}:${TYPE_CODE[t]}:${day}`,
  save: (d: number, t: ShiftType, mask: number, o: Origin) => `rgs:${d}:${TYPE_CODE[t]}:${mask}:${o}`,
  force: (d: number, t: ShiftType, mask: number, o: Origin) => `rgf:${d}:${TYPE_CODE[t]}:${mask}:${o}`,
};
