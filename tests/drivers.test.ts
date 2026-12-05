import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type pg from "pg";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client.js";
import { events } from "../src/db/schema.js";
import { bootstrapOwner } from "../src/domain/owner.js";
import {
  INVITE_TTL_MS,
  addDriver,
  cleanName,
  getDriver,
  inviteLink,
  listDrivers,
  newInviteCode,
  redeemInvite,
  reissueInvite,
  removeDriver,
} from "../src/domain/drivers.js";
import { setupTestDb } from "./helpers/db.js";

let db: Db;
let pool: pg.Pool;
let reset: () => Promise<void>;
let ownerId: number;
const OWNER_TG = 42;
const MARIA_TG = 1001;
const MARIA_NEW_PHONE = 2002;
const STRANGER_TG = 6666;

beforeAll(async () => {
  ({ db, pool, reset } = await setupTestDb());
});
afterAll(async () => pool?.end());
beforeEach(async () => {
  await reset();
  ownerId = (await bootstrapOwner(db, OWNER_TG)).driver.id;
});

async function add(name: string) {
  const res = await addDriver(db, name, ownerId);
  if (!res.ok) throw new Error(res.reason);
  return res;
}

describe("names and codes", () => {
  it("cleanName trims and rejects junk", () => {
    expect(cleanName("  Maria   Kim ")).toBe("Maria Kim");
    expect(cleanName("Алия")).toBe("Алия");
    for (const bad of ["", "M", "/start", "12345", "x".repeat(41)]) expect(cleanName(bad)).toBeNull();
  });

  it("codes are unique and valid Telegram start payloads", () => {
    const codes = new Set(Array.from({ length: 1000 }, newInviteCode));
    expect(codes.size).toBe(1000);
    for (const c of codes) expect(c).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(inviteLink("my_bot", "abc")).toBe("https://t.me/my_bot?start=abc");
  });
});

describe("addDriver + redeemInvite", () => {
  it("creates an unconnected driver; the link connects them exactly once", async () => {
    const { driver, code } = await add("Maria Kim");
    expect(driver).toMatchObject({ name: "Maria Kim", tgUserId: null, active: true, isAdmin: false });

    const res = await redeemInvite(db, code, MARIA_TG);
    expect(res.kind).toBe("linked");
    const row = await getDriver(db, driver.id);
    expect(row).toMatchObject({ tgUserId: MARIA_TG, inviteCode: null });

    // A forwarded/leaked link is useless afterwards.
    expect((await redeemInvite(db, code, STRANGER_TG)).kind).toBe("invalid");
    expect(await db.select().from(events).where(eq(events.type, "driver_linked"))).toHaveLength(1);
  });

  it("rejects duplicate and invalid names", async () => {
    await add("Maria Kim");
    expect(await addDriver(db, "maria  kim", ownerId)).toMatchObject({ ok: false, reason: "duplicate_name" });
    expect(await addDriver(db, "/x", ownerId)).toMatchObject({ ok: false, reason: "invalid_name" });
  });

  it("random or malformed codes do nothing", async () => {
    await add("Maria Kim");
    for (const code of [newInviteCode(), "short", "bad code with spaces!!!!!!", "' or 1=1 --aaaaaaaaaaaa"]) {
      expect((await redeemInvite(db, code, STRANGER_TG)).kind).toBe("invalid");
    }
    expect((await listDrivers(db)).every((d) => d.tgUserId === null)).toBe(true);
  });

  it("expired links don't work", async () => {
    const { code } = await add("Maria Kim");
    const later = new Date(Date.now() + INVITE_TTL_MS + 1000);
    expect((await redeemInvite(db, code, MARIA_TG, later)).kind).toBe("expired");
  });

  it("someone already connected can't take another driver's link", async () => {
    const maria = await add("Maria Kim");
    const ali = await add("Ali");
    await redeemInvite(db, maria.code, MARIA_TG);
    expect((await redeemInvite(db, ali.code, MARIA_TG)).kind).toBe("other_account");
    // The owner's account can't become a driver either.
    expect((await redeemInvite(db, ali.code, OWNER_TG)).kind).toBe("other_account");
    expect((await getDriver(db, ali.driver.id))!.inviteCode).toBe(ali.code); // still usable by Ali
  });

  it("two people tapping the same link at once: exactly one gets it", async () => {
    const { code } = await add("Maria Kim");
    const results = await Promise.all([redeemInvite(db, code, MARIA_TG), redeemInvite(db, code, STRANGER_TG)]);
    expect(results.filter((r) => r.kind === "linked")).toHaveLength(1);
  });
});

describe("reissueInvite (/relink)", () => {
  it("disconnects the old phone immediately and the new link moves them", async () => {
    const { driver, code } = await add("Maria Kim");
    await redeemInvite(db, code, MARIA_TG);

    const re = await reissueInvite(db, driver.id, ownerId);
    expect(re!.driver.tgUserId).toBeNull();
    expect(re!.code).not.toBe(code);

    expect((await redeemInvite(db, re!.code, MARIA_NEW_PHONE)).kind).toBe("linked");
    expect((await getDriver(db, driver.id))!.tgUserId).toBe(MARIA_NEW_PHONE);
    expect(await listDrivers(db)).toHaveLength(1);
  });

  it("brings back a removed driver", async () => {
    const { driver } = await add("Maria Kim");
    await removeDriver(db, driver.id, ownerId);
    const re = await reissueInvite(db, driver.id, ownerId);
    expect(re!.driver.active).toBe(true);
    expect((await redeemInvite(db, re!.code, MARIA_TG)).kind).toBe("linked");
  });

  it("never touches the owner", async () => {
    expect(await reissueInvite(db, ownerId, ownerId)).toBeUndefined();
  });
});

describe("removeDriver", () => {
  it("deactivates, disconnects, and kills an unused link", async () => {
    const { driver, code } = await add("Maria Kim");
    const res = await removeDriver(db, driver.id, ownerId);
    expect(res!.driver).toMatchObject({ active: false, tgUserId: null, inviteCode: null });
    expect(await listDrivers(db)).toHaveLength(0);
    expect((await redeemInvite(db, code, MARIA_TG)).kind).toBe("invalid");
    expect(await removeDriver(db, driver.id, ownerId)).toBeUndefined();
  });

  it("never removes the owner", async () => {
    expect(await removeDriver(db, ownerId, ownerId)).toBeUndefined();
  });
});
