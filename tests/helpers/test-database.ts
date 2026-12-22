import { SQL } from "bun";

import { type Database, openDatabase } from "../../src/core/db.ts";

// Points at a Postgres server we may create and drop databases on:
// `docker compose up -d` locally, the service container in CI.
const adminUrl = process.env.TEST_DATABASE_URL?.trim();

if (!adminUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL must be set in CI so database tests run");
}

export const hasTestDatabase: boolean = Boolean(adminUrl);

export interface TestDatabase {
  readonly db: Database;
  readonly url: string;
  drop(): Promise<void>;
}

export async function createTestDatabase(): Promise<TestDatabase> {
  if (!adminUrl) {
    throw new Error("TEST_DATABASE_URL is not set");
  }
  const dbName = `hiumathy_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const admin = new SQL(adminUrl);
  await admin.unsafe(`CREATE DATABASE ${dbName}`);

  const url = new URL(adminUrl);
  url.pathname = `/${dbName}`;
  const handle = openDatabase(url.toString());

  return {
    db: handle.db,
    url: url.toString(),
    async drop() {
      await handle.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin.close();
    },
  };
}
