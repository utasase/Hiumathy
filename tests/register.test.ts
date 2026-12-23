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

import { runMigrations } from "../src/core/db.ts";
import {
  actionLog,
  codeEmailsToAddress,
  paidMembers,
  registrationDays,
  verificationCodes,
} from "../src/core/schema.ts";

import { importHashKey } from "../src/registry/keyed_hash.ts";
import { hashMemberId } from "../src/registry/paid_members.ts";
import {
  describeOutcome,
  type RegisterSettings,
  startRegistration,
} from "../src/registry/register.ts";
import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

// Monday 2026-10-19, 9:00 in Chicago (CDT, UTC-5).
const NOW = new Date("2026-10-19T14:00:00.000Z");
const HASH_KEY = "test-hash-key-that-is-at-least-32-characters";
const MEMBER = "200000000000000001";
const PAID_EMAIL = "alex.example@mavs.uta.edu";
const UNPAID_EMAIL = "blair.example@mavs.uta.edu";
const SETTINGS: RegisterSettings = {
  hashKey: HASH_KEY,
  email: { apiKey: "fake-brevo-key", senderAddress: "bot@example.org" },
  contact: "Email: sase@example.org\nInstagram: @example_sase",
};

describe("describeOutcome", () => {
  test("a paid and an unpaid email get the same reply in Discord", () => {
    expect(describeOutcome({ kind: "not_on_paid_list" }, MEMBER).reply).toEqual(
      describeOutcome({ kind: "code_sent" }, MEMBER).reply,
    );
  });

  test("only the first refusal of each daily limit is posted to officers", () => {
    expect(describeOutcome({ kind: "code_limit", firstRefusal: "account" }, MEMBER).notice).toBe(
      `<@${MEMBER}> reached the daily limit of /register code emails.`,
    );
    expect(describeOutcome({ kind: "code_limit", firstRefusal: "address" }, MEMBER).notice).toBe(
      `<@${MEMBER}> hit the daily limit of code emails to one address.`,
    );
    expect(
      describeOutcome({ kind: "code_limit", firstRefusal: null }, MEMBER).notice,
    ).toBeUndefined();
    expect(describeOutcome({ kind: "not_on_paid_list" }, MEMBER).notice).toBeUndefined();
  });
});

describe.skipIf(!hasTestDatabase)("/register steps (real Postgres)", () => {
  let database: TestDatabase;
  let fetchSpy: Mock<typeof fetch>;
  let sent: { to: string; subject: string; text: string }[];
  let brevoStatus: number;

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
    for (const table of [
      verificationCodes,
      registrationDays,
      codeEmailsToAddress,
      actionLog,
      paidMembers,
    ]) {
      await database.db.delete(table);
    }
    await addPaidMember(PAID_EMAIL, "Alex Example");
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

  async function actions(): Promise<{ action: string; targetId: string }[]> {
    return database.db
      .select({ action: actionLog.action, targetId: actionLog.targetId })
      .from(actionLog);
  }

  test("a paid member gets a code by email", async () => {
    expect(await start(` ${PAID_EMAIL.toUpperCase()} `)).toEqual({ kind: "code_sent" });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe(PAID_EMAIL);
    expect(sent[0]?.text).toMatch(/\b\d{6}\b/);
    expect(sent[0]?.text).toContain("expires in 10 minutes");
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

  test("something that isn't an email address is refused without sending anything", async () => {
    expect(await start("alex")).toEqual({ kind: "invalid_email" });
    expect(sent).toEqual([]);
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

  test("a failed email send is reported without the address", async () => {
    brevoStatus = 500;

    expect(await start(PAID_EMAIL)).toEqual({ kind: "email_failed" });
  });
});
