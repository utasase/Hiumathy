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
    expect(await findLink(database.db, MEMBER)).toEqual({ linkedAt: NOW });
    expect(await findLink(database.db, OTHER_ACCOUNT)).toBeUndefined();
  });

  test("an account that is already linked stays as it is", async () => {
    await linkAccount(database.db, MEMBER, EMAIL_HASH, NOW);

    expect(await linkAccount(database.db, MEMBER, "fake-email-hash-2", NOW)).toEqual({
      status: "already_linked",
    });
    const rows = await database.db
      .select({ emailHash: registryLinks.emailHash })
      .from(registryLinks);
    expect(rows).toEqual([{ emailHash: EMAIL_HASH }]);
  });

  test("a second account for the same member is refused and names the first", async () => {
    await linkAccount(database.db, MEMBER, EMAIL_HASH, NOW);

    expect(await linkAccount(database.db, OTHER_ACCOUNT, EMAIL_HASH, NOW)).toEqual({
      status: "duplicate",
      linkedTo: MEMBER,
    });
    expect(await findLink(database.db, OTHER_ACCOUNT)).toBeUndefined();
  });
});
