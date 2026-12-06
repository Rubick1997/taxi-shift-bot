import pg from "pg";
import { createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { seed } from "../../src/db/seed.js";

/**
 * Integration tests use their own database (never the dev one) and need the
 * docker Postgres from `npm run db:up`. The database is created on first use.
 */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://taxi:taxi@localhost:5434/taxi_test";

async function ensureDatabase(url: string) {
  const u = new URL(url);
  const name = u.pathname.slice(1);
  u.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: u.toString() });
  await admin.connect();
  try {
    const { rowCount } = await admin.query("select 1 from pg_database where datname = $1", [name]);
    if (!rowCount) await admin.query(`create database "${name.replace(/"/g, "")}"`);
  } finally {
    await admin.end();
  }
}

export async function setupTestDb(): Promise<{ db: Db; pool: pg.Pool; reset: () => Promise<void> }> {
  await ensureDatabase(TEST_DATABASE_URL);
  const { db, pool } = createDb(TEST_DATABASE_URL);
  await runMigrations(db);
  const reset = async () => {
    await pool.query(
      "truncate points, regular_shifts, events, offer_messages, offers, notifications, shifts, drivers, settings, job_runs restart identity cascade",
    );
    await seed(db, "America/Anchorage");
  };
  await reset();
  return { db, pool, reset };
}
