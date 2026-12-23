import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  type Mock,
  spyOn,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";

import { runMigrations } from "../src/core/db.ts";
import { createLogger } from "../src/core/logger.ts";
import {
  actionLog,
  codeEmailsToAddress,
  paidMembers,
  registrationDays,
  registryLinks,
  verificationCodes,
} from "../src/core/schema.ts";

import { importHashKey } from "../src/registry/keyed_hash.ts";
import { findLink } from "../src/registry/links.ts";
import { hashMemberId } from "../src/registry/paid_members.ts";
import {
  describeOutcome,
  finishRegistration,
  isEmailAddress,
  type RegisterSettings,
  requestHelp,
  startRegistration,
} from "../src/registry/register.ts";
import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

// Monday 2026-10-19, 9:00 in Chicago (CDT, UTC-5).
const NOW = new Date("2026-10-19T14:00:00.000Z");
const MINUTE = 60_000;
const HASH_KEY = "test-hash-key-that-is-at-least-32-characters";
const MEMBER = "200000000000000001";
const OTHER_ACCOUNT = "200000000000000002";
const PAID_EMAIL = "alex.example@mavs.uta.edu";
const PAID_GMAIL = "casey.example@gmail.com";
const UNPAID_EMAIL = "blair.example@mavs.uta.edu";
const SETTINGS: RegisterSettings = {
  hashKey: HASH_KEY,
  schoolYear: "2026-27",
  email: { apiKey: "fake-brevo-key", senderAddress: "bot@example.org" },
  contact: "Email: sase@example.org\nInstagram: @example_sase",
};

describe("isEmailAddress", () => {
  test.each([
    ["alex.example@mavs.uta.edu", true],
    ["  Alex.Example@GMAIL.com ", true],
    ["alex@uta.edu", true],
    ["alex", false],
    ["@mavs.uta.edu", false],
    ["alex@localhost", false],
    ["alex example@mavs.uta.edu", false],
  ])("%s is %p", (email, expected) => {
    expect(isEmailAddress(email)).toBe(expected);
  });
});

describe("describeOutcome", () => {
  test("a paid and an unpaid email get the same reply in Discord", () => {
    expect(describeOutcome({ kind: "not_on_paid_list" }, MEMBER).reply).toEqual(
      describeOutcome({ kind: "code_sent" }, MEMBER).reply,
    );
  });

  test("only limits and duplicates are posted to officers", () => {
    expect(describeOutcome({ kind: "code_limit", firstRefusal: "account" }, MEMBER).notice).toBe(
      `<@${MEMBER}> reached the daily limit of /register code emails.`,
    );
    expect(describeOutcome({ kind: "code_limit", firstRefusal: "address" }, MEMBER).notice).toBe(
      `<@${MEMBER}> hit the daily limit of code emails to one address.`,
    );
    expect(
      describeOutcome({ kind: "code_limit", firstRefusal: null }, MEMBER).notice,
    ).toBeUndefined();
    expect(describeOutcome({ kind: "too_many_wrong_codes" }, MEMBER).notice).toBe(
      `<@${MEMBER}> entered 5 wrong /register codes.`,
    );
    expect(describeOutcome({ kind: "duplicate", linkedTo: OTHER_ACCOUNT }, MEMBER).notice).toBe(
      `<@${MEMBER}> verified an email already registered to <@${OTHER_ACCOUNT}>.`,
    );
    expect(describeOutcome({ kind: "not_on_paid_list" }, MEMBER).notice).toBeUndefined();
    expect(describeOutcome({ kind: "wrong_code", triesLeft: 2 }, MEMBER).notice).toBeUndefined();
  });

  test("a wrong code says how many tries are left", () => {
    expect(describeOutcome({ kind: "wrong_code", triesLeft: 4 }, MEMBER).reply.content).toBe(
      "That code isn't right, 4 tries left.",
    );
    expect(describeOutcome({ kind: "wrong_code", triesLeft: 1 }, MEMBER).reply.content).toBe(
      "That code isn't right, 1 try left.",
    );
  });
});

describe.skipIf(!hasTestDatabase)("/register steps (real Postgres)", () => {
  let database: TestDatabase;
  let fetchSpy: Mock<typeof fetch>;
  let sent: { to: string; subject: string; text: string }[];
  let brevoStatus: number;
  let logs: string[];
  const logger = createLogger("register.test", (_level, line) => logs.push(line));

  async function addPaidMember(email: string, name: string, schoolYear = "2026-27") {
    const startYear = Number(schoolYear.slice(0, 4));
    await database.db.insert(paidMembers).values({
      schoolYear,
      emailHash: await hashMemberId(await importHashKey(HASH_KEY), { email }),
      mavIdHash: null,
      name,
      membership: "year",
      paidOn: null,
      coversFrom: `${startYear}-08-01`,
      coversUntil: `${startYear + 1}-07-31`,
    });
  }

  beforeAll(async () => {
    database = await createTestDatabase();
    await runMigrations(database.db);
  });

  afterAll(async () => {
    await database?.drop();
  });

  beforeEach(async () => {
    logs = [];
    for (const table of [
      verificationCodes,
      registrationDays,
      codeEmailsToAddress,
      registryLinks,
      actionLog,
      paidMembers,
    ]) {
      await database.db.delete(table);
    }
    // Last year's row has an older name, which must not be used.
    await addPaidMember(PAID_EMAIL, "Alexandra Example", "2025-26");
    await addPaidMember(PAID_EMAIL, "Alex Example");
    await addPaidMember(PAID_GMAIL, "Casey Example");
    sent = [];
    brevoStatus = 201;
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const body = JSON.parse(String(init?.body));
      sent.push({ to: body.to[0].email, subject: body.subject, text: body.textContent });
      return Response.json({}, { status: brevoStatus });
    }) as typeof fetch);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  function start(email: string, discordUserId = MEMBER, at = NOW) {
    return startRegistration(database.db, SETTINGS, discordUserId, email, at);
  }

  function finish(code: string, discordUserId = MEMBER, at = NOW) {
    return finishRegistration(database.db, SETTINGS, discordUserId, code, at);
  }

  // The code in the latest email.
  function sentCode(): string {
    const code = /\b(\d{6})\b/.exec(sent.at(-1)?.text ?? "")?.[1];
    if (!code) {
      throw new Error("no code in the latest email");
    }
    return code;
  }

  function wrongCode(code: string): string {
    return code === "000000" ? "111111" : "000000";
  }

  async function actions(): Promise<{ action: string; targetId: string }[]> {
    return database.db
      .select({ action: actionLog.action, targetId: actionLog.targetId })
      .from(actionLog);
  }

  async function lastOutcome(discordUserId = MEMBER): Promise<string | null | undefined> {
    const [row] = await database.db
      .select({ lastOutcome: registrationDays.lastOutcome })
      .from(registrationDays)
      .where(eq(registrationDays.discordUserId, discordUserId));
    return row?.lastOutcome;
  }

  test("a paid member gets a code by email, and the right code links them", async () => {
    expect(await start(` ${PAID_EMAIL.toUpperCase()} `)).toEqual({ kind: "code_sent" });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe(PAID_EMAIL);
    expect(sent[0]?.text).toContain("expires in 10 minutes");
    expect(await finish(` ${sentCode()} `)).toEqual({ kind: "linked", firstName: "Alex" });
    expect(await findLink(database.db, MEMBER)).toMatchObject({ linkedAt: NOW });
    expect(await lastOutcome()).toBe("linked");
  });

  test("a paid member listed with a non-UTA email can register with it", async () => {
    expect(await start(PAID_GMAIL)).toEqual({ kind: "code_sent" });
    expect(await finish(sentCode())).toEqual({ kind: "linked", firstName: "Casey" });
  });

  test("an email not on the paid list is told so by email, with how to reach SASE", async () => {
    expect(await start(UNPAID_EMAIL)).toEqual({ kind: "not_on_paid_list" });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe(UNPAID_EMAIL);
    expect(sent[0]?.text).toContain("isn't on this year's SASE paid-member list");
    expect(sent[0]?.text).toContain(SETTINGS.contact);
    expect(sent[0]?.text).toContain("Get help");
    expect(sent[0]?.text).not.toMatch(/\d{6}/);
  });

  test("any code entered after an unpaid email is answered as wrong and never links", async () => {
    await start(UNPAID_EMAIL);

    expect(await finish("123456")).toEqual({ kind: "wrong_code", triesLeft: 4 });
    expect(await findLink(database.db, MEMBER)).toBeUndefined();
  });

  test("something that isn't an email address is refused without sending anything", async () => {
    expect(await start("alex")).toEqual({ kind: "invalid_email" });
    expect(sent).toEqual([]);
  });

  test("a wrong code says how many tries are left", async () => {
    await start(PAID_EMAIL);

    expect(await finish(wrongCode(sentCode()))).toEqual({ kind: "wrong_code", triesLeft: 4 });
    expect(await finish(wrongCode(sentCode()))).toEqual({ kind: "wrong_code", triesLeft: 3 });
  });

  test("an expired code is refused", async () => {
    await start(PAID_EMAIL);

    expect(await finish(sentCode(), MEMBER, new Date(NOW.getTime() + 10 * MINUTE))).toEqual({
      kind: "code_expired",
    });
    expect(await findLink(database.db, MEMBER)).toBeUndefined();
  });

  test("entering a code with none sent says so", async () => {
    expect(await finish("123456")).toEqual({ kind: "no_code" });
  });

  test("the fifth wrong code stops the code and is logged", async () => {
    await start(PAID_EMAIL);
    const code = sentCode();
    for (let attempt = 0; attempt < 4; attempt++) {
      await finish(wrongCode(code));
    }

    expect(await finish(wrongCode(code))).toEqual({ kind: "too_many_wrong_codes" });
    expect(await finish(code)).toEqual({ kind: "no_code" });
    expect(await actions()).toEqual([{ action: "registry.too_many_codes", targetId: MEMBER }]);
  });

  test("a sixth code email in a day is refused and logged", async () => {
    for (let send = 0; send < 5; send++) {
      await start(send === 1 ? UNPAID_EMAIL : PAID_EMAIL);
    }

    expect(await start(PAID_EMAIL)).toEqual({ kind: "code_limit", firstRefusal: "account" });
    expect(sent).toHaveLength(5);
    expect(await actions()).toEqual([{ action: "registry.code_limit", targetId: MEMBER }]);
  });

  test("later refusals the same day are not logged again", async () => {
    for (let send = 0; send < 6; send++) {
      await start(PAID_EMAIL);
    }

    expect(await start(PAID_EMAIL)).toEqual({ kind: "code_limit", firstRefusal: null });
    expect(await actions()).toEqual([{ action: "registry.code_limit", targetId: MEMBER }]);
  });

  test("one address gets at most 5 emails a day across accounts, paid or not", async () => {
    for (const [email, accounts] of [
      [
        PAID_EMAIL,
        [
          "200000000000000011",
          "200000000000000012",
          "200000000000000013",
          "200000000000000014",
          "200000000000000015",
        ],
      ],
      [
        UNPAID_EMAIL,
        [
          "200000000000000016",
          "200000000000000017",
          "200000000000000018",
          "200000000000000019",
          "200000000000000020",
        ],
      ],
    ] as const) {
      for (const account of accounts) {
        await start(email, account);
      }
    }

    expect(await start(PAID_EMAIL, "200000000000000021")).toEqual({
      kind: "code_limit",
      firstRefusal: "address",
    });
    expect(await start(UNPAID_EMAIL, "200000000000000022")).toEqual({
      kind: "code_limit",
      firstRefusal: "address",
    });
    expect(sent).toHaveLength(10);
  });

  test("a member whose link lapsed can verify again, which replaces the old link", async () => {
    await database.db.insert(registryLinks).values({
      discordUserId: MEMBER,
      emailHash: "fake-lapsed-email-hash",
      linkedAt: new Date("2025-10-01T14:00:00.000Z"),
    });

    expect(await start(PAID_EMAIL)).toEqual({ kind: "code_sent" });
    expect(await finish(sentCode())).toEqual({ kind: "linked", firstName: "Alex" });
    expect(await findLink(database.db, MEMBER)).toEqual({
      emailHash: await hashMemberId(await importHashKey(HASH_KEY), { email: PAID_EMAIL }),
      linkedAt: NOW,
    });
  });

  test("a second Discord account for the same member is refused and flagged", async () => {
    await start(PAID_EMAIL, MEMBER);
    await finish(sentCode(), MEMBER);

    await start(PAID_EMAIL, OTHER_ACCOUNT);
    expect(await finish(sentCode(), OTHER_ACCOUNT)).toEqual({
      kind: "duplicate",
      linkedTo: MEMBER,
    });
    expect(await findLink(database.db, OTHER_ACCOUNT)).toBeUndefined();
    expect(await actions()).toEqual([{ action: "registry.duplicate", targetId: OTHER_ACCOUNT }]);
  });

  test("an account that is already registered is told so and sent nothing", async () => {
    await start(PAID_EMAIL);
    await finish(sentCode());
    sent = [];

    expect(await start(PAID_EMAIL)).toEqual({ kind: "already_linked" });
    expect(sent).toEqual([]);
  });

  test("a failed email send is reported without the address", async () => {
    brevoStatus = 500;

    expect(await start(PAID_EMAIL)).toEqual({ kind: "email_failed" });
  });

  test("no raw email or code is saved in the database", async () => {
    await start(UNPAID_EMAIL, OTHER_ACCOUNT);
    await start(PAID_EMAIL);
    const code = sentCode();
    await finish(wrongCode(code));
    await finish(code);

    const saved = JSON.stringify(
      await Promise.all(
        [verificationCodes, registrationDays, registryLinks, actionLog].map((table) =>
          database.db.select().from(table),
        ),
      ),
    );
    for (const secret of [PAID_EMAIL, UNPAID_EMAIL, "alex.example", "blair.example", code]) {
      expect(saved).not.toContain(secret);
    }
  });

  describe("asking officers for help", () => {
    test("posts the latest step, such as an email not on the paid list, and is logged", async () => {
      await start(UNPAID_EMAIL);
      const posts: string[] = [];

      expect(
        await requestHelp(database.db, logger, MEMBER, NOW, async (text) => void posts.push(text)),
      ).toBe("sent");
      expect(posts).toEqual([
        `<@${MEMBER}> needs help registering. Last step: not on this year's paid list.`,
      ]);
      expect(await actions()).toEqual([{ action: "registry.help", targetId: MEMBER }]);
    });

    test("a step the bot no longer knows is named as unknown", async () => {
      await database.db
        .insert(registrationDays)
        .values({ discordUserId: MEMBER, day: "2026-10-19", lastOutcome: "retired_kind" });
      const posts: string[] = [];

      expect(
        await requestHelp(database.db, logger, MEMBER, NOW, async (text) => void posts.push(text)),
      ).toBe("sent");
      expect(posts).toEqual([`<@${MEMBER}> needs help registering. Last step: unknown.`]);
    });

    test("once the post went out, a failed action-log write is only logged", async () => {
      const posts: string[] = [];
      await database.db.execute(sql`ALTER TABLE action_log RENAME TO action_log_away`);
      try {
        expect(
          await requestHelp(
            database.db,
            logger,
            MEMBER,
            NOW,
            async (text) => void posts.push(text),
          ),
        ).toBe("sent");
      } finally {
        await database.db.execute(sql`ALTER TABLE action_log_away RENAME TO action_log`);
      }
      expect(posts).toHaveLength(1);
      expect(logs.some((line) => line.includes("Couldn't log a /register help request"))).toBe(
        true,
      );
    });

    test("works with no step today", async () => {
      const posts: string[] = [];
      await requestHelp(database.db, logger, MEMBER, NOW, async (text) => void posts.push(text));
      expect(posts).toEqual([`<@${MEMBER}> needs help registering.`]);
    });

    test("is sent once a day per Discord account", async () => {
      const post = async () => {};
      await requestHelp(database.db, logger, MEMBER, NOW, post);

      expect(await requestHelp(database.db, logger, MEMBER, NOW, post)).toBe("already");
      expect(await requestHelp(database.db, logger, OTHER_ACCOUNT, NOW, post)).toBe("sent");
      const tomorrow = new Date(NOW.getTime() + 24 * 60 * MINUTE);
      expect(await requestHelp(database.db, logger, MEMBER, tomorrow, post)).toBe("sent");
    });

    test("a post that fails is not counted, so the member can try again", async () => {
      await expect(
        requestHelp(database.db, logger, MEMBER, NOW, async () => {
          throw new Error("Discord is down");
        }),
      ).rejects.toThrow("Discord is down");
      expect(await actions()).toEqual([]);

      expect(await requestHelp(database.db, logger, MEMBER, NOW, async () => {})).toBe("sent");
    });

    test("asking for help does not use up a code email", async () => {
      await requestHelp(database.db, logger, MEMBER, NOW, async () => {});
      for (let send = 0; send < 3; send++) {
        expect((await start(PAID_EMAIL)).kind).toBe("code_sent");
      }
    });
  });
});
