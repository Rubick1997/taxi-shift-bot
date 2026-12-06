import type { Db } from "../../src/db/client.js";
import { drivers, regularShifts } from "../../src/db/schema.js";
import type { ShiftType } from "../../src/domain/time.js";

type Entry = [weekday: number, type: ShiftType];

/**
 * Nine weekly patterns that together fill all 31 slots exactly (the old
 * rotation's lines, now fixed). Given to drivers in this order (lower id
 * first), each lands on the same slot codes the old template used.
 */
export const PATTERNS: Entry[][] = [
  [[1, "morning"], [2, "morning"], [3, "morning"], [4, "morning"]], // 0: Mon–Thu M1
  [[3, "morning"], [4, "morning"], [5, "morning"], [6, "morning"]], // 1: Wed–Thu M2, Fri M1, Sat M
  [[1, "morning"], [2, "morning"], [7, "midday"]], // 2: Mon–Tue M2, Sun D
  [[1, "evening"], [2, "evening"], [3, "evening"], [4, "evening"]], // 3: Mon–Thu E1
  [[1, "evening"], [2, "evening"], [5, "evening"], [6, "evening"]], // 4: Mon–Tue E2, Fri E1, Sat E
  [[3, "evening"], [4, "evening"], [5, "evening"]], // 5: Wed–Fri E2
  [[3, "midday"], [5, "morning"], [7, "morning"]], // 6: Wed D, Fri M2, Sun M
  [[1, "midday"], [5, "midday"], [7, "evening"]], // 7: Mon D, Fri D, Sun E
  [[2, "midday"], [4, "midday"], [6, "midday"]], // 8: Tue, Thu, Sat D
];

/** Insert regular shifts directly (no capacity or rule checks). */
export async function giveRegular(db: Db, driverId: number, entries: Entry[]) {
  if (!entries.length) return;
  await db.insert(regularShifts).values(entries.map(([weekday, shiftType]) => ({ driverId, weekday, shiftType })));
}

/**
 * Connected drivers D0, D1, … (tgUserId 1000+i). Driver i gets PATTERNS[patterns[i]]
 * (default: pattern i); null means no regular shifts.
 */
export async function team(db: Db, n: number, patterns: (number | null)[] = Array.from({ length: n }, (_, i) => i)) {
  const rows = await db
    .insert(drivers)
    .values(Array.from({ length: n }, (_, i) => ({ name: `D${i}`, tgUserId: 1000 + i })))
    .returning();
  rows.sort((a, b) => a.id - b.id);
  for (const [i, d] of rows.entries()) {
    const p = patterns[i];
    if (p !== null && p !== undefined) await giveRegular(db, d.id, PATTERNS[p]!);
  }
  return rows;
}
