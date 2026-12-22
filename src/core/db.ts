import { SQL } from "bun";
import { join } from "node:path";
import { type BunSQLDatabase, drizzle } from "drizzle-orm/bun-sql";
import { migrate } from "drizzle-orm/bun-sql/migrator";

import * as schema from "./schema.ts";

export type Database = BunSQLDatabase<typeof schema>;

// The `tx` passed to the callback of `db.transaction`.
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export interface DatabaseHandle {
  readonly db: Database;
  close(): Promise<void>;
}

export const MIGRATIONS_FOLDER: string = join(import.meta.dir, "..", "..", "migrations");

// The only place the bot opens database connections. Features use `db` from their BotContext.
export function openDatabase(databaseUrl: string): DatabaseHandle {
  const client = new SQL(databaseUrl);
  const db = drizzle({ client, schema });
  return {
    db,
    close: () => client.close(),
  };
}

export async function runMigrations(db: Database): Promise<void> {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}
