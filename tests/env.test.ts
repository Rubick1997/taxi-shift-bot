import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/env.js";

const base = {
  BOT_TOKEN: "123456789:AAH_fake-token-abcdefghijklmnopqrstuv",
  DATABASE_URL: "postgres://taxi:taxi@localhost:5434/taxi",
  OWNER_TELEGRAM_ID: "42",
};

describe("loadEnv", () => {
  it("parses a valid env and applies defaults", () => {
    const env = loadEnv(base);
    expect(env.OWNER_TELEGRAM_ID).toBe(42);
    expect(env.TIMEZONE).toBe("America/Anchorage");
  });

  it("rejects a bad timezone without leaking the token", () => {
    try {
      loadEnv({ ...base, TIMEZONE: "Mars/Olympus" });
      expect.unreachable();
    } catch (e) {
      expect(String(e)).toMatch(/TIMEZONE/);
      expect(String(e)).not.toContain(base.BOT_TOKEN);
    }
  });

  it("requires the owner id", () => {
    expect(() => loadEnv({ ...base, OWNER_TELEGRAM_ID: "" })).toThrow(/OWNER_TELEGRAM_ID/);
  });
});
