import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { runMigrations } from "../src/core/db.ts";
import { verificationCodes } from "../src/core/schema.ts";

import { importHashKey } from "../src/registry/keyed_hash.ts";
import { checkCode, issueCode } from "../src/registry/verification.ts";
import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

// Monday 2026-10-19, 9:00 in Chicago (CDT, UTC-5).
const NOW = new Date("2026-10-19T14:00:00.000Z");
const MINUTE = 60_000;
const HASH_KEY = "test-hash-key-that-is-at-least-32-characters";
const MEMBER = "200000000000000001";
const OTHER_MEMBER = "200000000000000002";
const EMAIL_HASH = "fake-email-hash-1";

describe.skipIf(!hasTestDatabase)("one-time codes (real Postgres)", () => {
  let database: TestDatabase;
  let key: CryptoKey;

  async function issue(
    discordUserId: string = MEMBER,
    at: Date = NOW,
    eligible = true,
    emailHash = EMAIL_HASH,
  ): Promise<string> {
    const issued = await issueCode(database.db, key, { discordUserId, emailHash, eligible }, at);
    if (issued.status !== "issued") {
      throw new Error(`expected a code, got ${issued.status}`);
    }
    return issued.code;
  }

  // A different 6-digit code than `code`.
  function wrongCode(code: string): string {
    return code === "000000" ? "111111" : "000000";
  }

  beforeAll(async () => {
    database = await createTestDatabase();
    await runMigrations(database.db);
    key = await importHashKey(HASH_KEY);
  });

  afterAll(async () => {
    await database?.drop();
  });

  beforeEach(async () => {
    await database.db.delete(verificationCodes);
  });

  test("a code is 6 digits and is stored only as a hash", async () => {
    const code = await issue();

    expect(code).toMatch(/^\d{6}$/);
    const rows = await database.db.select().from(verificationCodes);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(code);
  });

  test("the correct code gives back the email hash and is then deleted", async () => {
    const code = await issue();

    expect(await checkCode(database.db, key, MEMBER, code, NOW)).toEqual({
      result: "correct",
      emailHash: EMAIL_HASH,
    });
    expect(await database.db.select().from(verificationCodes)).toEqual([]);
    expect(await checkCode(database.db, key, MEMBER, code, NOW)).toEqual({ result: "none" });
  });

  test("a wrong code is refused and the right one still works", async () => {
    const code = await issue();

    expect(await checkCode(database.db, key, MEMBER, wrongCode(code), NOW)).toEqual({
      result: "wrong",
      triesLeft: 4,
    });
    expect(await checkCode(database.db, key, MEMBER, code, NOW)).toEqual({
      result: "correct",
      emailHash: EMAIL_HASH,
    });
  });

  test("the fifth wrong code deletes the code, so the right one no longer works", async () => {
    const code = await issue();
    const results: string[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      results.push((await checkCode(database.db, key, MEMBER, wrongCode(code), NOW)).result);
    }

    expect(results).toEqual(["wrong", "wrong", "wrong", "wrong", "too_many"]);
    expect(await database.db.select().from(verificationCodes)).toEqual([]);
    expect(await checkCode(database.db, key, MEMBER, code, NOW)).toEqual({ result: "none" });
  });

  test("a code expires 10 minutes after it was sent", async () => {
    const code = await issue();
    const justBefore = new Date(NOW.getTime() + 10 * MINUTE - 1);
    const atExpiry = new Date(NOW.getTime() + 10 * MINUTE);

    expect(await checkCode(database.db, key, MEMBER, wrongCode(code), justBefore)).toEqual({
      result: "wrong",
      triesLeft: 4,
    });
    expect(await checkCode(database.db, key, MEMBER, code, atExpiry)).toEqual({
      result: "expired",
    });
    expect(await database.db.select().from(verificationCodes)).toEqual([]);
  });

  test("a code works only for the Discord account it was sent for", async () => {
    const code = await issue();

    expect(await checkCode(database.db, key, OTHER_MEMBER, code, NOW)).toEqual({
      result: "none",
    });
  });

  test("a new code replaces the old one and resets its wrong-code count", async () => {
    const first = await issue();
    for (let attempt = 0; attempt < 5; attempt++) {
      await checkCode(database.db, key, MEMBER, wrongCode(first), NOW);
    }
    const second = await issue(MEMBER, new Date(NOW.getTime() + MINUTE));
    const later = new Date(NOW.getTime() + 2 * MINUTE);

    expect(await database.db.select().from(verificationCodes)).toHaveLength(1);
    if (first !== second) {
      expect(await checkCode(database.db, key, MEMBER, first, later)).toEqual({
        result: "wrong",
        triesLeft: 4,
      });
    }
    expect(await checkCode(database.db, key, MEMBER, second, later)).toEqual({
      result: "correct",
      emailHash: EMAIL_HASH,
    });
  });

  test("the same code entered twice at once is accepted only once", async () => {
    const code = await issue();

    const results = await Promise.all([
      checkCode(database.db, key, MEMBER, code, NOW),
      checkCode(database.db, key, MEMBER, code, NOW),
    ]);

    expect(results.map((check) => check.result).sort()).toEqual(["correct", "none"]);
  });

  describe("a code sent to an email that is not on the paid list", () => {
    test("the right code is answered like a wrong one, and never links", async () => {
      const code = await issue(MEMBER, NOW, false);

      expect(await checkCode(database.db, key, MEMBER, code, NOW)).toEqual({
        result: "wrong",
        triesLeft: 4,
      });
      expect(await checkCode(database.db, key, MEMBER, wrongCode(code), NOW)).toEqual({
        result: "wrong",
        triesLeft: 3,
      });
    });

    test("locks after 5 tries and expires like any other code", async () => {
      const code = await issue(MEMBER, NOW, false);
      const results: string[] = [];
      for (let attempt = 0; attempt < 5; attempt++) {
        results.push((await checkCode(database.db, key, MEMBER, code, NOW)).result);
      }
      expect(results).toEqual(["wrong", "wrong", "wrong", "wrong", "too_many"]);

      await issue(MEMBER, NOW, false);
      const atExpiry = new Date(NOW.getTime() + 10 * MINUTE);
      expect(await checkCode(database.db, key, MEMBER, code, atExpiry)).toEqual({
        result: "expired",
      });
    });
  });
});
