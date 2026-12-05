import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    env: { TZ: "UTC" },
    // DB-backed test files share one test database and truncate it.
    fileParallelism: false,
  },
});
