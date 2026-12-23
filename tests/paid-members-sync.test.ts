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
import type { Client } from "discord.js";
import { eq, sql } from "drizzle-orm";

import { loadConfig } from "../src/core/config.ts";
import { runMigrations } from "../src/core/db.ts";
import { createLogger } from "../src/core/logger.ts";
import type { BotContext } from "../src/core/module.ts";
import { actionLog, paidMembers, scheduledJobs } from "../src/core/schema.ts";

import { importHashKey } from "../src/registry/keyed_hash.ts";
import {
  hashMemberId,
  isPaidEmailHash,
  PAID_MEMBERS_SYNC_JOB,
  paidMembersSetup,
} from "../src/registry/paid_members.ts";
import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

// Monday 2026-10-19, 9:00 in Chicago (CDT, UTC-5).
const NOW = new Date("2026-10-19T14:00:00.000Z");
const ACTION_LOG_CHANNEL_ID = "100000000000000003";
const BOT_ID = "200000000000000009";
const SHEET_ID = "fake-sheet-id";
const HASH_KEY = "test-hash-key-of-at-least-32-characters";
const SERVICE_ACCOUNT_EMAIL = "bot@example-project.iam.gserviceaccount.com";
const ACCESS_TOKEN = "fake-access-token";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

const HEADER = [
  "n",
  "DATE",
  "NAME",
  "PAYMENT",
  "MavID",
  "Email",
  "$15 SEM",
  "$20 YEAR",
  "$25",
  "$15 SHIRT",
  "15$ count ",
  "20$ count",
  "25$ count",
  "15$ shirt count",
  "",
  "FALL",
  "SPRING",
  "SHIRT",
  "SIZE",
];
// 2026-09-15 as a Google Sheets date serial number.
const SEPT_15_2026 = 46280;

interface Member {
  readonly name: string;
  readonly mavId: number;
  readonly email: string;
  readonly column: "semester" | "year" | "yearAndShirt" | "shirt";
}

const ALEX: Member = {
  name: "Alex Example",
  mavId: 1000000001,
  email: "alex.example@example.com",
  column: "year",
};
const BLAIR: Member = {
  name: "Blair Example",
  mavId: 1000000002,
  email: "blair.example@example.com",
  column: "semester",
};
const CASEY: Member = {
  name: "Casey Example",
  mavId: 1000000003,
  email: "casey.example@example.com",
  column: "yearAndShirt",
};
const DREW: Member = {
  name: "Drew Example",
  mavId: 1000000004,
  email: "drew.example@example.com",
  column: "shirt",
};

function sheetRow(member: Member, index: number): unknown[] {
  const paid = (column: Member["column"], amount: number) =>
    member.column === column ? amount : "";
  return [
    index + 1,
    SEPT_15_2026,
    member.name,
    "Zelle",
    member.mavId,
    member.email,
    paid("semester", 15),
    paid("year", 20),
    paid("yearAndShirt", 25),
    paid("shirt", 15),
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "L",
  ];
}

function sheet(...members: Member[]): unknown[][] {
  return [HEADER, ...members.map(sheetRow)];
}

// `count` year members with made-up MavIDs and emails.
function members(count: number): Member[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `Member ${i}`,
    mavId: 1000000100 + i,
    email: `member${i}@example.com`,
    column: "year" as const,
  }));
}

function pem(der: ArrayBuffer, label: string): string {
  const base64 = Buffer.from(der).toString("base64");
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

function base64UrlDecode(part: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(part, "base64url"));
}

describe.skipIf(!hasTestDatabase)("paid-member sync (real Postgres)", () => {
  let database: TestDatabase;
  let keys: CryptoKeyPair;
  let privateKeyPem: string;
  let posted: { content?: string; allowedMentions?: unknown }[];
  let failPosts: boolean;
  let logs: string[];
  // What the fake Sheets API returns as `values`.
  let sheetValues: unknown;
  let sheetStatus: number;
  let requests: { url: string; init?: RequestInit }[];
  let fetchSpy: Mock<typeof fetch>;

  function contextFor(paidMembersOn = true): BotContext {
    const config = loadConfig({
      HIUMATHY_TOKEN: "fake-token",
      DATABASE_URL: "postgres://postgres:postgres@localhost:5432/hiumathy",
      LLM_BASE_URL: "https://api.example.com/v1",
      LLM_MODEL: "test-model",
      OFFICERS_ROLE_ID: "100000000000000001",
      MEMBERS_ROLE_ID: "100000000000000002",
      ACTION_LOG_CHANNEL_ID,
      ANNOUNCEMENTS_CHANNEL_ID: "100000000000000004",
      ANNOUNCEMENT_SCREENING_CHANNEL_ID: "100000000000000005",
      HOUSE_ROLE_IDS: "pokemon:100000000000000010",
      SASE_BULLETIN_CHANNEL_ID: "100000000000000007",
      SASE_FORMS_CHANNEL_ID: "100000000000000008",
      ...(paidMembersOn
        ? {
            PAID_MEMBERS_SHEET_ID: SHEET_ID,
            PAID_MEMBERS_SCHOOL_YEAR: "2026-27",
            MEMBER_HASH_KEY: HASH_KEY,
            GOOGLE_SERVICE_ACCOUNT_EMAIL: SERVICE_ACCOUNT_EMAIL,
            GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: privateKeyPem,
          }
        : {}),
    });
    const channel = {
      id: ACTION_LOG_CHANNEL_ID,
      isSendable: () => true,
      send: async (payload: { content?: string; allowedMentions?: unknown }) => {
        if (failPosts) {
          throw new Error("Discord is down");
        }
        posted.push(payload);
        return {};
      },
    };
    const client = {
      user: { id: BOT_ID },
      channels: { fetch: async (id: string) => (id === ACTION_LOG_CHANNEL_ID ? channel : null) },
    } as unknown as Client;
    return {
      client,
      config,
      db: database.db,
      logger: createLogger("registry", (_level, line) => logs.push(line)),
    };
  }

  async function runSync(runAt: Date = NOW): Promise<void> {
    const setup = await paidMembersSetup(contextFor(), runAt);
    const handler = setup.jobs?.[PAID_MEMBERS_SYNC_JOB];
    if (!handler) {
      throw new Error("paid-member setup returned no handler");
    }
    await handler(
      { kind: PAID_MEMBERS_SYNC_JOB, runAt, details: {} },
      new AbortController().signal,
    );
  }

  async function paid(identifier: { email: string } | { mavId: string }, on: Date = NOW) {
    const hash = await hashMemberId(await importHashKey(HASH_KEY), identifier);
    if ("email" in identifier) {
      return isPaidEmailHash(database.db, hash, on);
    }
    // Nothing looks members up by MavID yet: check a row was saved with it.
    const rows = await database.db
      .select({ id: paidMembers.id })
      .from(paidMembers)
      .where(eq(paidMembers.mavIdHash, hash));
    return rows.length > 0;
  }

  async function actionRows() {
    return database.db
      .select({
        actorId: actionLog.actorId,
        action: actionLog.action,
        targetId: actionLog.targetId,
      })
      .from(actionLog)
      .orderBy(actionLog.id);
  }

  beforeAll(async () => {
    database = await createTestDatabase();
    await runMigrations(database.db);
    keys = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    privateKeyPem = pem(await crypto.subtle.exportKey("pkcs8", keys.privateKey), "PRIVATE KEY");
  });

  afterAll(async () => {
    await database?.drop();
  });

  beforeEach(async () => {
    posted = [];
    failPosts = false;
    logs = [];
    requests = [];
    sheetValues = sheet();
    sheetStatus = 200;
    await database.db.delete(paidMembers);
    await database.db.delete(actionLog);
    await database.db.delete(scheduledJobs);
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      requests.push({ url, init });
      if (url === TOKEN_URL) {
        return Response.json({ access_token: ACCESS_TOKEN, expires_in: 3600 });
      }
      if (url.startsWith("https://sheets.googleapis.com/")) {
        return sheetStatus === 200
          ? Response.json({ values: sheetValues })
          : new Response("{}", { status: sheetStatus });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  test("a sync saves the paid members and answers by email or MavID", async () => {
    sheetValues = sheet(ALEX, BLAIR, CASEY, DREW);

    await runSync();

    expect(await paid({ email: "  Alex.Example@EXAMPLE.com " })).toBe(true);
    expect(await paid({ mavId: " 1000000002 " })).toBe(true);
    expect(await paid({ email: CASEY.email })).toBe(true);
    // Drew bought only a shirt.
    expect(await paid({ email: DREW.email })).toBe(false);
    expect(await paid({ mavId: "1000000099" })).toBe(false);
    expect(posted).toEqual([
      {
        content: "Paid-member sync for 2026-27: 3 rows saved, 3 added and 0 removed.",
        allowedMentions: { parse: [] },
      },
    ]);
    expect(await actionRows()).toEqual([
      { actorId: BOT_ID, action: "paid_members.sync", targetId: "2026-27" },
    ]);
  });

  test("the summary counts undated semester rows and rows nobody could register with", async () => {
    const undated = sheetRow(BLAIR, 0).with(1, "");
    const noIds = sheetRow(CASEY, 1).with(4, "").with(5, "");
    sheetValues = [HEADER, undated, noIds];

    await runSync();

    expect(await paid({ email: BLAIR.email })).toBe(true);
    expect(posted[0]?.content).toBe(
      "Paid-member sync for 2026-27: 1 row saved, 1 added and 0 removed. " +
        "1 semester row had an unreadable date and was counted for the current semester. " +
        "1 row was skipped for having no MavID or email.",
    );
  });

  test("the summary warns when saved rows are dated outside the school year", async () => {
    // A sheet for 2027-28 read while PAID_MEMBERS_SCHOOL_YEAR still says 2026-27.
    sheetValues = [
      HEADER,
      sheetRow(ALEX, 0).with(1, "9/1/2027"),
      sheetRow(CASEY, 1).with(1, "9/2/2027"),
      sheetRow(BLAIR, 2),
    ];

    await runSync();

    expect(posted[0]?.content).toBe(
      "Paid-member sync for 2026-27: 3 rows saved, 3 added and 0 removed. " +
        "2 rows are dated outside 2026-27; check PAID_MEMBERS_SCHOOL_YEAR.",
    );
  });

  test("a failed post to the action log fails the job but keeps the new list", async () => {
    sheetValues = sheet(ALEX);
    failPosts = true;

    await expect(runSync()).rejects.toThrow("Discord is down");

    expect(await paid({ email: ALEX.email })).toBe(true);
    expect(await actionRows()).toEqual([
      { actorId: BOT_ID, action: "paid_members.sync", targetId: "2026-27" },
    ]);
  });

  test("a later sync adds new members and removes those taken off the sheet", async () => {
    sheetValues = sheet(ALEX, BLAIR);
    await runSync();

    sheetValues = sheet(BLAIR, CASEY);
    await runSync();

    expect(await paid({ email: ALEX.email })).toBe(false);
    expect(await paid({ email: BLAIR.email })).toBe(true);
    expect(await paid({ email: CASEY.email })).toBe(true);
    expect(posted[1]?.content).toStartWith(
      "Paid-member sync for 2026-27: 2 rows saved, 1 added and 1 removed.",
    );
    const rows = await database.db.select({ name: paidMembers.name }).from(paidMembers);
    expect(rows.map((row) => row.name).sort()).toEqual(["Blair Example", "Casey Example"]);
  });

  test("a semester member is paid only in the semester they paid in", async () => {
    sheetValues = sheet(ALEX, BLAIR);
    await runSync();

    const lateFall = new Date("2026-12-15T18:00:00.000Z");
    const spring = new Date("2027-02-10T18:00:00.000Z");
    const nextFall = new Date("2027-09-01T17:00:00.000Z");
    expect(await paid({ email: BLAIR.email }, lateFall)).toBe(true);
    expect(await paid({ email: BLAIR.email }, spring)).toBe(false);
    expect(await paid({ email: ALEX.email }, spring)).toBe(true);
    expect(await paid({ email: ALEX.email }, nextFall)).toBe(false);
  });

  test("a semester paid in July counts from then through the fall", async () => {
    sheetValues = [HEADER, sheetRow(BLAIR, 0).with(1, "7/15/2026")];
    await runSync();

    const noonOn = (day: string) => new Date(`${day}T17:00:00.000Z`);
    expect(await paid({ email: BLAIR.email }, noonOn("2026-07-20"))).toBe(true);
    expect(await paid({ email: BLAIR.email }, noonOn("2026-09-01"))).toBe(true);
    expect(await paid({ email: BLAIR.email }, noonOn("2026-12-31"))).toBe(true);
    expect(await paid({ email: BLAIR.email }, noonOn("2027-01-02"))).toBe(false);
  });

  test("the lookup goes by the date in Chicago", async () => {
    sheetValues = sheet(BLAIR);
    await runSync();

    // 21:00 on December 31 in Chicago, already January 1 in UTC.
    expect(await paid({ email: BLAIR.email }, new Date("2027-01-01T03:00:00.000Z"))).toBe(true);
    // 00:30 on January 1 in Chicago.
    expect(await paid({ email: BLAIR.email }, new Date("2027-01-01T06:30:00.000Z"))).toBe(false);
  });

  test("a failed read keeps yesterday's list and logs the error", async () => {
    sheetValues = sheet(ALEX);
    await runSync();
    sheetStatus = 403;

    await expect(runSync(new Date(NOW.getTime() + 86_400_000))).rejects.toThrow(
      "the Sheets API answered HTTP 403",
    );

    expect(await paid({ email: ALEX.email })).toBe(true);
    expect(await actionRows()).toEqual([
      { actorId: BOT_ID, action: "paid_members.sync", targetId: "2026-27" },
      { actorId: BOT_ID, action: "paid_members.sync_failed", targetId: "2026-27" },
    ]);
    expect(posted[1]).toEqual({
      content:
        "Paid-member sync for 2026-27 failed: the Sheets API answered HTTP 403. " +
        "Kept the previous list.",
      allowedMentions: { parse: [] },
    });
  });

  test("a sheet missing a column keeps yesterday's list and logs the error", async () => {
    sheetValues = sheet(ALEX);
    await runSync();
    sheetValues = [HEADER.filter((header) => header !== "MavID"), ["1", SEPT_15_2026]];

    await expect(runSync()).rejects.toThrow('the sheet has no "MavID" column');

    expect(await paid({ mavId: String(ALEX.mavId) })).toBe(true);
    expect(posted[1]?.content).toBe(
      'Paid-member sync for 2026-27 failed: the sheet has no "MavID" column. ' +
        "Kept the previous list.",
    );
  });

  test("refuses a sheet that would leave no members and keeps the list", async () => {
    sheetValues = sheet(...members(10));
    await runSync();
    sheetValues = sheet();

    await expect(runSync()).rejects.toThrow("the new sheet would drop most members");

    expect(await paid({ email: "member0@example.com" })).toBe(true);
    expect(await actionRows()).toEqual([
      { actorId: BOT_ID, action: "paid_members.sync", targetId: "2026-27" },
      { actorId: BOT_ID, action: "paid_members.sync_failed", targetId: "2026-27" },
    ]);
    expect(posted[1]?.content).toBe(
      "Paid-member sync for 2026-27 failed: the new sheet would drop most members " +
        "(10 rows now, 0 on the sheet). Kept the previous list.",
    );
  });

  test("refuses a drop to fewer than half the rows and keeps the list", async () => {
    sheetValues = sheet(...members(10));
    await runSync();
    sheetValues = sheet(...members(4));

    await expect(runSync()).rejects.toThrow("the new sheet would drop most members");

    expect(await paid({ email: "member9@example.com" })).toBe(true);
    expect(posted[1]?.content).toBe(
      "Paid-member sync for 2026-27 failed: the new sheet would drop most members " +
        "(10 rows now, 4 on the sheet). Kept the previous list.",
    );
  });

  test("allows a drop to exactly half the rows", async () => {
    sheetValues = sheet(...members(10));
    await runSync();
    sheetValues = sheet(...members(5));

    await runSync();

    expect(await paid({ email: "member9@example.com" })).toBe(false);
    expect(await paid({ email: "member4@example.com" })).toBe(true);
    expect(posted[1]?.content).toBe(
      "Paid-member sync for 2026-27: 5 rows saved, 0 added and 5 removed.",
    );
  });

  test("allows any size onto an empty list", async () => {
    sheetValues = sheet();
    await runSync();
    sheetValues = sheet(ALEX);
    await runSync();

    expect(await paid({ email: ALEX.email })).toBe(true);
    expect(posted.map((post) => post.content)).toEqual([
      "Paid-member sync for 2026-27: 0 rows saved, 0 added and 0 removed.",
      "Paid-member sync for 2026-27: 1 row saved, 1 added and 0 removed.",
    ]);
  });

  test("rows in an unexpected shape keep yesterday's list", async () => {
    sheetValues = sheet(ALEX);
    await runSync();
    sheetValues = ["not a row"];

    await expect(runSync()).rejects.toThrow("the Sheets API returned rows in an unexpected shape");

    expect(await paid({ email: ALEX.email })).toBe(true);
  });

  test("stores no raw email or MavID in the database, logs or action log", async () => {
    sheetValues = sheet(ALEX, BLAIR);
    await runSync();
    sheetStatus = 500;
    await expect(runSync()).rejects.toThrow();

    const stored: string[] = [];
    for (const table of ["paid_members", "action_log", "scheduled_jobs"]) {
      const rows = await database.db.execute<{ row: string }>(
        sql`SELECT row_to_json(t)::text AS row FROM ${sql.identifier(table)} t`,
      );
      stored.push(...rows.map((row) => row.row));
    }
    const everything = [...stored, ...logs, ...posted.map((post) => post.content ?? "")].join("\n");

    expect(stored.length).toBeGreaterThan(2);
    for (const member of [ALEX, BLAIR]) {
      expect(everything.toLowerCase()).not.toContain(member.email);
      expect(everything).not.toContain(String(member.mavId));
    }
  });

  test("signs in as the service account with a read-only scope and reads the sheet", async () => {
    sheetValues = sheet(ALEX);
    await runSync();

    const [tokenRequest, sheetRequest] = requests;
    expect(tokenRequest?.url).toBe(TOKEN_URL);
    const form = new URLSearchParams(String(tokenRequest?.init?.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [header, claims, signature] = (form.get("assertion") ?? "").split(".");
    const verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      keys.publicKey,
      base64UrlDecode(signature ?? ""),
      new TextEncoder().encode(`${header}.${claims}`),
    );
    expect(verified).toBe(true);
    expect(JSON.parse(Buffer.from(header ?? "", "base64url").toString())).toEqual({
      alg: "RS256",
      typ: "JWT",
    });
    const nowSeconds = Math.floor(Date.now() / 1000);
    const decoded = JSON.parse(Buffer.from(claims ?? "", "base64url").toString());
    expect(decoded).toMatchObject({
      iss: SERVICE_ACCOUNT_EMAIL,
      scope: "https://www.googleapis.com/auth/spreadsheets.readonly",
      aud: TOKEN_URL,
    });
    expect(Math.abs(decoded.iat - nowSeconds)).toBeLessThan(60);
    expect(decoded.exp - decoded.iat).toBe(3600);

    const sheetUrl = new URL(sheetRequest?.url ?? "");
    expect(sheetUrl.pathname).toStartWith(`/v4/spreadsheets/${SHEET_ID}/values/`);
    expect(sheetUrl.searchParams.get("valueRenderOption")).toBe("UNFORMATTED_VALUE");
    expect(sheetUrl.searchParams.get("dateTimeRenderOption")).toBe("SERIAL_NUMBER");
    expect(new Headers(sheetRequest?.init?.headers).get("authorization")).toBe(
      `Bearer ${ACCESS_TOKEN}`,
    );
  });

  test("queues one sync at startup and one daily at 5:00 in Chicago across restarts", async () => {
    await paidMembersSetup(contextFor(), NOW);
    // A restart later the same day queues neither again.
    await paidMembersSetup(contextFor(), new Date(NOW.getTime() + 60 * 60_000));

    const jobs = await database.db
      .select({
        kind: scheduledJobs.kind,
        key: scheduledJobs.key,
        runAt: scheduledJobs.runAt,
        repeat: scheduledJobs.repeat,
      })
      .from(scheduledJobs)
      .orderBy(scheduledJobs.runAt);
    expect(jobs).toEqual([
      {
        kind: "paid-members-sync",
        key: "paid-members-sync:startup:2026-10-19",
        runAt: NOW,
        repeat: null,
      },
      {
        kind: "paid-members-sync",
        key: "paid-members-sync:2026-10-20",
        runAt: new Date("2026-10-20T10:00:00.000Z"),
        repeat: "daily",
      },
    ]);
  });

  test("a startup on a new day queues a new startup sync", async () => {
    await paidMembersSetup(contextFor(), NOW);
    await paidMembersSetup(contextFor(), new Date(NOW.getTime() + 24 * 60 * 60_000));

    const keys = await database.db
      .select({ key: scheduledJobs.key })
      .from(scheduledJobs)
      .orderBy(scheduledJobs.key);
    expect(keys.map((job) => job.key)).toEqual([
      "paid-members-sync:2026-10-20",
      "paid-members-sync:2026-10-21",
      "paid-members-sync:startup:2026-10-19",
      "paid-members-sync:startup:2026-10-20",
    ]);
  });

  test("schedules nothing and says so when the sync is not configured", async () => {
    const setup = await paidMembersSetup(contextFor(false), NOW);

    expect(setup.jobs).toBeUndefined();
    expect(await database.db.select().from(scheduledJobs)).toEqual([]);
    expect(logs.join("\n")).toContain("Paid-member sync is off");
  });
});
