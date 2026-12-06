import { randomBytes } from "node:crypto";
import { and, asc, eq, gt, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { drivers, events, shifts, type Driver } from "../db/schema.js";
import { undoCover } from "./points.js";
import { clearRegular } from "./regular.js";
import { DAY_MS } from "../util.js";

/** Invite links stop working after this long; the owner can issue a new one. */
export const INVITE_TTL_MS = 7 * DAY_MS;
export const NAME_MAX = 40;

/** 128 random bits, base64url: valid as a Telegram start payload (≤ 64 chars, [A-Za-z0-9_-]). */
export function newInviteCode(): string {
  return randomBytes(16).toString("base64url");
}

export function inviteLink(botUsername: string, code: string): string {
  return `https://t.me/${botUsername}?start=${code}`;
}

/** Trim, collapse spaces, and reject things that aren't a plausible name. */
export function cleanName(raw: string): string | null {
  const name = raw.replace(/\s+/g, " ").trim();
  if (name.length < 2 || name.length > NAME_MAX) return null;
  if (name.startsWith("/")) return null;
  if (!/\p{L}/u.test(name)) return null; // needs at least one letter
  return name;
}

const sameName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" }) === 0;

// ---------------------------------------------------------------- owner side

export type AddResult =
  | { ok: true; driver: Driver; code: string }
  | { ok: false; reason: "invalid_name" | "duplicate_name"; existing?: Driver };

/** Create a driver (not yet connected) with a fresh invite code. */
export async function addDriver(db: Db, rawName: string, actorId: number, now = new Date()): Promise<AddResult> {
  const name = cleanName(rawName);
  if (!name) return { ok: false, reason: "invalid_name" };
  const existing = (await listDrivers(db, { includeInactive: true })).find((d) => sameName(d.name, name));
  if (existing) return { ok: false, reason: "duplicate_name", existing };

  const code = newInviteCode();
  return db.transaction(async (tx) => {
    const [driver] = await tx
      .insert(drivers)
      .values({ name, inviteCode: code, inviteExpiresAt: new Date(now.getTime() + INVITE_TTL_MS) })
      .returning();
    await tx.insert(events).values({ actorDriverId: actorId, type: "driver_added", payload: { driverId: driver!.id, name } });
    return { ok: true, driver: driver!, code } as const;
  });
}

/**
 * New personal link for a driver (new phone, lost link, expired link, or a
 * removed driver coming back). Disconnects their current Telegram account
 * right away, so a lost or stolen phone stops getting messages.
 */
export async function reissueInvite(db: Db, driverId: number, actorId: number, now = new Date()) {
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(drivers).where(eq(drivers.id, driverId));
    if (!before || before.isAdmin) return undefined;
    const code = newInviteCode();
    const [driver] = await tx
      .update(drivers)
      .set({
        inviteCode: code,
        inviteExpiresAt: new Date(now.getTime() + INVITE_TTL_MS),
        tgUserId: null,
        blockedAt: null,
        active: true,
      })
      .where(eq(drivers.id, driverId))
      .returning();
    await tx.insert(events).values({
      actorDriverId: actorId,
      type: "invite_reissued",
      payload: { driverId, previousTgUserId: before.tgUserId, wasActive: before.active },
    });
    return { before, driver: driver!, code };
  });
}

/** Deactivate a driver, disconnect Telegram, kill any unused link. History stays. */
export async function removeDriver(db: Db, driverId: number, actorId: number, now = new Date()) {
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(drivers).where(eq(drivers.id, driverId));
    if (!before || before.isAdmin || !before.active) return undefined;
    const [driver] = await tx
      .update(drivers)
      .set({ active: false, tgUserId: null, inviteCode: null, inviteExpiresAt: null })
      .where(eq(drivers.id, driverId))
      .returning();
    await tx.insert(events).values({
      actorDriverId: actorId,
      type: "driver_removed",
      payload: { driverId, name: before.name, tgUserId: before.tgUserId },
    });
    // Their weekly pattern goes, so those days are free for other drivers.
    await clearRegular(tx, driverId);
    // Free their shifts that haven't started: drafts stay drafts, live ones become open.
    const freed = await tx
      .update(shifts)
      .set({
        driverId: null,
        confirmedAt: null,
        status: sql`case when ${shifts.status} = 'draft' then 'draft'::shift_status else 'open'::shift_status end`,
      })
      .where(and(eq(shifts.driverId, driverId), gt(shifts.startsAt, now), ne(shifts.status, "cancelled")))
      .returning({ id: shifts.id });
    // They no longer cover those shifts, so any cover points for them go back.
    for (const s of freed) await undoCover(tx, s.id, driverId, actorId);
    return { before, driver: driver!, freed: freed.length };
  });
}

// ---------------------------------------------------------------- driver side

export type RedeemResult =
  | { kind: "linked"; driver: Driver }
  | { kind: "invalid" } // unknown, used, or for a removed driver
  | { kind: "expired"; driver: Driver }
  | { kind: "other_account"; driver: Driver }; // this Telegram account is already a different driver

/** Driver tapped their personal link: t.me/<bot>?start=<code>. */
export async function redeemInvite(db: Db, code: string, tgUserId: number, now = new Date()): Promise<RedeemResult> {
  if (!/^[\w-]{16,64}$/.test(code)) return { kind: "invalid" };

  const [target] = await db.select().from(drivers).where(eq(drivers.inviteCode, code));
  if (!target || !target.active) return { kind: "invalid" };
  const [current] = await db.select().from(drivers).where(eq(drivers.tgUserId, tgUserId));
  if (current && current.id !== target.id) return { kind: "other_account", driver: current };
  if (!target.inviteExpiresAt || target.inviteExpiresAt <= now) return { kind: "expired", driver: target };

  // Single use and race-safe: only the first tap that still sees this code wins.
  let driver: Driver | undefined;
  try {
    [driver] = await db
      .update(drivers)
      .set({ tgUserId, inviteCode: null, inviteExpiresAt: null, blockedAt: null })
      .where(and(eq(drivers.id, target.id), eq(drivers.inviteCode, code)))
      .returning();
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    return { kind: "invalid" }; // a parallel tap linked this account elsewhere
  }
  if (!driver) return { kind: "invalid" };
  await db.insert(events).values({ actorDriverId: driver.id, type: "driver_linked", payload: { driverId: driver.id } });
  return { kind: "linked", driver };
}

function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err; e && typeof e === "object"; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === "23505") return true;
  }
  return false;
}

// ---------------------------------------------------------------- queries

export async function listDrivers(db: Db, opts: { includeInactive?: boolean } = {}) {
  const notAdmin = eq(drivers.isAdmin, false);
  return db
    .select()
    .from(drivers)
    .where(opts.includeInactive ? notAdmin : and(notAdmin, eq(drivers.active, true)))
    .orderBy(asc(drivers.name));
}

export async function getDriver(db: Db, id: number) {
  const [row] = await db.select().from(drivers).where(eq(drivers.id, id));
  return row;
}

/** Admins who can receive DMs. */
export async function reachableAdmins(db: Db) {
  return db
    .select()
    .from(drivers)
    .where(and(eq(drivers.isAdmin, true), eq(drivers.active, true), isNull(drivers.blockedAt), isNotNull(drivers.tgUserId)));
}
