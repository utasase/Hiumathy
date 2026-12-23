import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { runMigrations } from "../src/core/db.ts";
import { codeEmailsToAddress, registrationDays, verificationCodes } from "../src/core/schema.ts";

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
const OTHER_EMAIL_HASH = "fake-email-hash-2";
const THIRD_MEMBER = "200000000000000003";
const FOURTH_MEMBER = "200000000000000004";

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
    await database.db.delete(registrationDays);
    await database.db.delete(codeEmailsToAddress);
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

  test("asking for a code over the daily limit deletes the expired one", async () => {
    for (let send = 0; send < 5; send++) {
      await issue(MEMBER, NOW);
    }
    const afterExpiry = new Date(NOW.getTime() + 10 * MINUTE);

    expect(
      await issueCode(
        database.db,
        key,
        { discordUserId: MEMBER, emailHash: EMAIL_HASH, eligible: true },
        afterExpiry,
      ),
    ).toEqual({ status: "limit", firstRefusal: "account" });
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

  test("at most 5 code emails a day per Discord account", async () => {
    const statuses: string[] = [];
    for (let send = 0; send < 6; send++) {
      const issued = await issueCode(
        database.db,
        key,
        { discordUserId: MEMBER, emailHash: EMAIL_HASH, eligible: true },
        new Date(NOW.getTime() + send * MINUTE),
      );
      statuses.push(issued.status);
    }

    expect(statuses).toEqual(["issued", "issued", "issued", "issued", "issued", "limit"]);
    // Another account has its own count.
    await issue(OTHER_MEMBER, NOW, true, OTHER_EMAIL_HASH);
  });

  test("only the first refusal of the day is marked as the first", async () => {
    for (let send = 0; send < 5; send++) {
      await issue();
    }
    const refusals = [];
    for (let send = 0; send < 2; send++) {
      refusals.push(
        await issueCode(
          database.db,
          key,
          { discordUserId: MEMBER, emailHash: EMAIL_HASH, eligible: true },
          NOW,
        ),
      );
    }

    expect(refusals).toEqual([
      { status: "limit", firstRefusal: "account" },
      { status: "limit", firstRefusal: null },
    ]);
  });

  test("at most 5 code emails a day to one address, across Discord accounts", async () => {
    await issue(MEMBER, NOW, true);
    // Paid or not, the address counts the same.
    await issue(OTHER_MEMBER, NOW, false);
    await issue(THIRD_MEMBER, NOW, true);
    await issue(MEMBER, NOW, false);
    await issue(OTHER_MEMBER, NOW, true);

    const refused = await issueCode(
      database.db,
      key,
      { discordUserId: FOURTH_MEMBER, emailHash: EMAIL_HASH, eligible: false },
      NOW,
    );
    expect(refused).toEqual({ status: "limit", firstRefusal: "address" });
    // The refusal still counts against the account: after it and four sends, the account is done.
    await issue(FOURTH_MEMBER, NOW, true, OTHER_EMAIL_HASH);
    await issue(FOURTH_MEMBER, NOW, true, "fake-email-hash-3");
    await issue(FOURTH_MEMBER, NOW, true, "fake-email-hash-4");
    await issue(FOURTH_MEMBER, NOW, true, "fake-email-hash-5");
    expect(
      await issueCode(
        database.db,
        key,
        { discordUserId: FOURTH_MEMBER, emailHash: "fake-email-hash-6", eligible: true },
        NOW,
      ),
    ).toEqual({ status: "limit", firstRefusal: "account" });
  });

  test("the daily email count starts over at midnight in Chicago", async () => {
    // 23:59 on October 19 in Chicago, already October 20 in UTC.
    const lateEvening = new Date("2026-10-20T04:59:00.000Z");
    for (let send = 0; send < 5; send++) {
      await issue(MEMBER, lateEvening);
    }
    const limited = await issueCode(
      database.db,
      key,
      { discordUserId: MEMBER, emailHash: EMAIL_HASH, eligible: true },
      lateEvening,
    );
    expect(limited).toEqual({ status: "limit", firstRefusal: "account" });

    // 00:00 on October 20 in Chicago.
    await issue(MEMBER, new Date("2026-10-20T05:00:00.000Z"));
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

    test("counts toward the daily limit", async () => {
      await issue(MEMBER, NOW, true);
      await issue(MEMBER, NOW, false);
      await issue(MEMBER, NOW, true);
      await issue(MEMBER, NOW, false);
      await issue(MEMBER, NOW, true);

      expect(
        await issueCode(
          database.db,
          key,
          { discordUserId: MEMBER, emailHash: EMAIL_HASH, eligible: false },
          NOW,
        ),
      ).toEqual({ status: "limit", firstRefusal: "account" });
    });
  });
});
