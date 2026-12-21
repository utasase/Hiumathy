import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { MIGRATIONS_FOLDER, runMigrations } from "../src/core/db.ts";

import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

const journal: { entries: unknown[] } = await Bun.file(
  `${MIGRATIONS_FOLDER}/meta/_journal.json`,
).json();
const migrationCount = String(journal.entries.length);

describe.skipIf(!hasTestDatabase)("database (real Postgres)", () => {
  let handle: TestDatabase;

  beforeAll(async () => {
    handle = await createTestDatabase();
  });

  afterAll(async () => {
    await handle?.drop();
  });

  test("applies every migration to an empty database", async () => {
    await runMigrations(handle.db);

    const rows = await handle.db.execute<{ count: string }>(
      sql`SELECT count(*)::text AS count FROM drizzle.__drizzle_migrations`,
    );
    expect(rows[0]?.count).toBe(migrationCount);
  });

  test("running migrations again changes nothing", async () => {
    await runMigrations(handle.db);

    const rows = await handle.db.execute<{ count: string }>(
      sql`SELECT count(*)::text AS count FROM drizzle.__drizzle_migrations`,
    );
    expect(rows[0]?.count).toBe(migrationCount);
  });

  test("queries through the shared connection", async () => {
    const rows = await handle.db.execute<{ answer: number }>(sql`SELECT 1 AS answer`);
    expect(rows[0]?.answer).toBe(1);
  });
});
