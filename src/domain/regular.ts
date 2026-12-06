import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import type { Db, DbOrTx } from "../db/client.js";
import { drivers, events, regularShifts } from "../db/schema.js";
import { WEEKLY_CAP } from "./eligibility.js";
import type { DayType, ShiftType } from "./time.js";

/**
 * "Regular shifts": each driver's repeating weekly pattern, a set of
 * (weekday, shift type). Every week's draft is built from these.
 * Weekdays are 1=Mon..7=Sun (ISO / Luxon numbering).
 */

export const SHIFT_TYPES: readonly ShiftType[] = ["morning", "midday", "evening"];
export const WEEKDAYS: readonly number[] = [1, 2, 3, 4, 5, 6, 7];

/** Slot codes per day type, in fill order, with their shift type. */
export const SLOTS_BY_DAY: Record<DayType, { code: string; shiftType: ShiftType }[]> = {
  weekday: [
    { code: "M1", shiftType: "morning" },
    { code: "M2", shiftType: "morning" },
    { code: "D", shiftType: "midday" },
    { code: "E1", shiftType: "evening" },
    { code: "E2", shiftType: "evening" },
  ],
  weekend: [
    { code: "M", shiftType: "morning" },
    { code: "D", shiftType: "midday" },
    { code: "E", shiftType: "evening" },
  ],
};

export const dayTypeOfWeekday = (weekday: number): DayType => (weekday >= 6 ? "weekend" : "weekday");

/** How many drivers a shift type needs on a weekday (weekdays 2/1/2, weekends 1/1/1). */
export function capacity(weekday: number, type: ShiftType): number {
  return SLOTS_BY_DAY[dayTypeOfWeekday(weekday)].filter((s) => s.shiftType === type).length;
}

export const DAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
export const DAY_ABBR = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"] as const;

// ---------------------------------------------------------------- day masks

/**
 * A set of weekdays as a 7-bit mask: bit 0 = Mon … bit 6 = Sun. Lets the
 * day toggler keep its whole state in the callback data (≤ 3 digits).
 */
export const MASK_ALL = 0b1111111;
export const MASK_MON_FRI = 0b0011111;
export const MASK_SAT_SUN = 0b1100000;

export const bitOf = (weekday: number) => 1 << (weekday - 1);

export function maskOf(weekdays: Iterable<number>): number {
  let m = 0;
  for (const d of weekdays) if (d >= 1 && d <= 7) m |= bitOf(d);
  return m;
}

export function daysOf(mask: number): number[] {
  return WEEKDAYS.filter((d) => (mask & bitOf(d)) !== 0);
}

/** Parse a mask from callback data; undefined if it isn't 0..127. */
export function parseMask(s: string): number | undefined {
  if (!/^\d{1,3}$/.test(s)) return undefined;
  const n = Number(s);
  return n <= MASK_ALL ? n : undefined;
}

/** "Mon–Fri", "Sat, Sun", "Mon, Wed–Fri", "every day", "none". */
export function describeDays(weekdays: readonly number[]): string {
  const days = [...new Set(weekdays)].sort((a, b) => a - b);
  if (!days.length) return "none";
  if (days.length === 7) return "every day";
  const parts: string[] = [];
  for (let i = 0; i < days.length; ) {
    let j = i;
    while (j + 1 < days.length && days[j + 1] === days[j]! + 1) j++;
    // Runs of 3+ read better as a range; pairs stay a list ("Sat, Sun").
    if (j - i >= 2) parts.push(`${DAY_SHORT[days[i]! - 1]}–${DAY_SHORT[days[j]! - 1]}`);
    else for (let k = i; k <= j; k++) parts.push(DAY_SHORT[days[k]! - 1]!);
    i = j + 1;
  }
  return parts.join(", ");
}

// ---------------------------------------------------------------- patterns

export type PatternEntry = { weekday: number; shiftType: ShiftType };

export type Problem =
  | { kind: "same_day"; weekday: number }
  | { kind: "no_rest"; weekday: number } // evening on `weekday`, morning the next day
  | { kind: "over_cap"; count: number };

/**
 * Rule problems in one driver's weekly pattern. The pattern repeats, so
 * Sunday evening → Monday morning counts too. The owner may override these.
 */
export function patternProblems(pattern: PatternEntry[]): Problem[] {
  const has = (d: number, t: ShiftType) => pattern.some((p) => p.weekday === d && p.shiftType === t);
  const out: Problem[] = [];
  for (const d of WEEKDAYS) {
    if (pattern.filter((p) => p.weekday === d).length > 1) out.push({ kind: "same_day", weekday: d });
  }
  for (const d of WEEKDAYS) {
    if (has(d, "evening") && has((d % 7) + 1, "morning")) out.push({ kind: "no_rest", weekday: d });
  }
  if (pattern.length > WEEKLY_CAP) out.push({ kind: "over_cap", count: pattern.length });
  return out;
}

export function problemText(p: Problem, name: string): string {
  switch (p.kind) {
    case "same_day":
      return `${name} would have more than one shift on ${DAY_SHORT[p.weekday - 1]}`;
    case "no_rest":
      return `Evening on ${DAY_SHORT[p.weekday - 1]}, then Morning on ${DAY_SHORT[p.weekday % 7]}: no rest in between`;
    case "over_cap":
      return `${p.count} shifts a week (the limit is ${WEEKLY_CAP})`;
  }
}

export type PlannedShift = { date: string; code: string; dayType: DayType; shiftType: ShiftType; driverId: number | null };

/**
 * Pure plan for one week. Every slot of every day appears once. For each
 * day and shift type, the drivers whose pattern includes it (lowest id
 * first) fill that type's slots in order (M1 then M2, E1 then E2); the rest
 * stay empty for the owner. The caller passes only drivers who may be
 * scheduled (active, connected, not admins). No rest/cap filtering here:
 * the owner approved the pattern when saving it.
 *
 * @param dates the 7 local dates, Mon..Sun
 */
export function planWeek(dates: string[], pattern: (PatternEntry & { driverId: number })[]): PlannedShift[] {
  const plan: PlannedShift[] = [];
  dates.forEach((date, i) => {
    const weekday = i + 1;
    const dayType = dayTypeOfWeekday(weekday);
    const queue = new Map<ShiftType, number[]>(
      SHIFT_TYPES.map((t) => [
        t,
        [...new Set(pattern.filter((p) => p.weekday === weekday && p.shiftType === t).map((p) => p.driverId))].sort((a, b) => a - b),
      ]),
    );
    for (const slot of SLOTS_BY_DAY[dayType]) {
      const driverId = queue.get(slot.shiftType)!.shift() ?? null;
      plan.push({ date, code: slot.code, dayType, shiftType: slot.shiftType, driverId });
    }
  });
  return plan;
}

// ---------------------------------------------------------------- database

export type RegularRow = PatternEntry & { driverId: number; driverName: string; linked: boolean };

/**
 * Regular shifts of every active non-admin driver, ordered by driver id
 * (the order the generator fills slots in).
 */
export async function allRegular(db: DbOrTx): Promise<RegularRow[]> {
  const rows = await db
    .select({
      driverId: regularShifts.driverId,
      weekday: regularShifts.weekday,
      shiftType: regularShifts.shiftType,
      driverName: drivers.name,
      tgUserId: drivers.tgUserId,
    })
    .from(regularShifts)
    .innerJoin(drivers, eq(drivers.id, regularShifts.driverId))
    .where(and(eq(drivers.active, true), eq(drivers.isAdmin, false)))
    .orderBy(asc(regularShifts.driverId), asc(regularShifts.weekday));
  return rows.map(({ tgUserId, ...r }) => ({ ...r, linked: tgUserId !== null }));
}

/** The pattern the generator uses: only drivers who can actually be scheduled. */
export async function schedulablePattern(db: DbOrTx) {
  return db
    .select({ driverId: regularShifts.driverId, weekday: regularShifts.weekday, shiftType: regularShifts.shiftType })
    .from(regularShifts)
    .innerJoin(drivers, eq(drivers.id, regularShifts.driverId))
    .where(and(eq(drivers.active, true), eq(drivers.isAdmin, false), isNotNull(drivers.tgUserId)))
    .orderBy(asc(regularShifts.driverId));
}

export async function regularFor(db: DbOrTx, driverId: number): Promise<PatternEntry[]> {
  return db
    .select({ weekday: regularShifts.weekday, shiftType: regularShifts.shiftType })
    .from(regularShifts)
    .where(eq(regularShifts.driverId, driverId))
    .orderBy(asc(regularShifts.weekday));
}

/** For a shift type: weekday → names of *other* drivers holding it, and whether it's full. */
export async function takenBy(db: DbOrTx, driverId: number, type: ShiftType) {
  const rows = (await allRegular(db)).filter((r) => r.driverId !== driverId && r.shiftType === type);
  return new Map(
    WEEKDAYS.map((d) => {
      const names = rows.filter((r) => r.weekday === d).map((r) => r.driverName);
      return [d, { names, full: names.length >= capacity(d, type) }] as const;
    }),
  );
}

export type SaveResult =
  | { kind: "saved"; changed: boolean; pattern: PatternEntry[] }
  | { kind: "full"; weekday: number; names: string[] } // someone else filled that day meanwhile
  | { kind: "problems"; problems: Problem[] }
  | { kind: "gone" };

/**
 * Set which days a driver works one shift type, every week. Capacity is
 * re-checked under a lock (two owners' phones, double taps). Rule problems
 * in the resulting pattern come back unless `force`.
 */
export async function saveRegular(
  db: Db,
  driverId: number,
  type: ShiftType,
  mask: number,
  actorId: number,
  force = false,
): Promise<SaveResult> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('regular-shifts'))`);
    const [me] = await tx.select().from(drivers).where(eq(drivers.id, driverId));
    if (!me || !me.active || me.isAdmin) return { kind: "gone" } as const;

    const current = await regularFor(tx, driverId);
    const had = new Set(current.filter((p) => p.shiftType === type).map((p) => p.weekday));
    const wanted = daysOf(mask);
    const taken = await takenBy(tx, driverId, type);
    // Only days being added can be refused; a day they already hold stays theirs.
    for (const d of wanted) {
      const t = taken.get(d)!;
      if (!had.has(d) && t.full) return { kind: "full", weekday: d, names: t.names } as const;
    }

    const pattern = [...current.filter((p) => p.shiftType !== type), ...wanted.map((weekday) => ({ weekday, shiftType: type }))];
    const problems = patternProblems(pattern);
    if (problems.length && !force) return { kind: "problems", problems } as const;

    const changed = wanted.length !== had.size || wanted.some((d) => !had.has(d));
    if (changed) {
      await tx.delete(regularShifts).where(and(eq(regularShifts.driverId, driverId), eq(regularShifts.shiftType, type)));
      if (wanted.length) {
        await tx.insert(regularShifts).values(wanted.map((weekday) => ({ driverId, weekday, shiftType: type })));
      }
      await tx.insert(events).values({
        actorDriverId: actorId,
        type: "regular_changed",
        payload: { driverId, shiftType: type, weekdays: wanted, overridden: problems.length > 0 },
      });
    }
    pattern.sort((a, b) => a.weekday - b.weekday);
    return { kind: "saved", changed, pattern } as const;
  });
}

/** Removing a driver frees their regular shifts for others. */
export async function clearRegular(db: DbOrTx, driverId: number) {
  await db.delete(regularShifts).where(eq(regularShifts.driverId, driverId));
}
