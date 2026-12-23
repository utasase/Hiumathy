import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { runMigrations } from "../src/core/db.ts";
import { registryLinks } from "../src/core/schema.ts";

import { findLink, linkAccount } from "../src/registry/links.ts";
import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

const NOW = new Date("2026-10-19T14:00:00.000Z");
const MEMBER = "200000000000000001";
const OTHER_ACCOUNT = "200000000000000002";
const EMAIL_HASH = "fake-email-hash-1";

describe.skipIf(!hasTestDatabase)("registry links (real Postgres)", () => {
  let database: TestDatabase;

  beforeAll(async () => {
    database = await createTestDatabase();
    await runMigrations(database.db);
  });

  afterAll(async () => {
    await database?.drop();
  });

  beforeEach(async () => {
    await database.db.delete(registryLinks);
  });

  test("links a Discord account to an email hash", async () => {
    expect(await linkAccount(database.db, MEMBER, EMAIL_HASH, NOW)).toEqual({ status: "linked" });
    expect(await findLink(database.db, MEMBER)).toEqual({ emailHash: EMAIL_HASH, linkedAt: NOW });
    expect(await findLink(database.db, OTHER_ACCOUNT)).toBeUndefined();
  });

  test("linking an already linked account again replaces its old email", async () => {
    await linkAccount(database.db, MEMBER, "fake-old-email-hash", NOW);
    const later = new Date(NOW.getTime() + 60_000);

    expect(await linkAccount(database.db, MEMBER, EMAIL_HASH, later)).toEqual({ status: "linked" });
    expect(await findLink(database.db, MEMBER)).toEqual({ emailHash: EMAIL_HASH, linkedAt: later });
  });

  test("a second account for the same member is refused and names the first", async () => {
    await linkAccount(database.db, MEMBER, EMAIL_HASH, NOW);

    expect(await linkAccount(database.db, OTHER_ACCOUNT, EMAIL_HASH, NOW)).toEqual({
      status: "duplicate",
      linkedTo: MEMBER,
    });
    expect(await findLink(database.db, OTHER_ACCOUNT)).toBeUndefined();
  });

  test("two accounts verifying the same email at once link only one", async () => {
    const results = await Promise.all([
      linkAccount(database.db, MEMBER, EMAIL_HASH, NOW),
      linkAccount(database.db, OTHER_ACCOUNT, EMAIL_HASH, NOW),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual(["duplicate", "linked"]);
  });
});
