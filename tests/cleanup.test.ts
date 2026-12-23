import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Client } from "discord.js";
import { ne } from "drizzle-orm";

import { DATA_CLEANUP_JOB, dataCleanupSetup, deleteExpiredData } from "../src/core/cleanup.ts";
import { loadConfig } from "../src/core/config.ts";
import { runMigrations } from "../src/core/db.ts";
import { createLogger } from "../src/core/logger.ts";
import type { BotContext } from "../src/core/module.ts";
import {
  actionLog,
  codeEmailsToAddress,
  draftedAnnouncements,
  paidMembers,
  registrationDays,
  registryLinks,
  scheduledJobs,
  verificationCodes,
} from "../src/core/schema.ts";

import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

// Monday 2026-10-19, 9:00 in Chicago (CDT, UTC-5).
const NOW = new Date("2026-10-19T14:00:00.000Z");
const ONE_YEAR_AGO = new Date("2025-10-19T14:00:00.000Z");
const DAY = 24 * 60 * 60_000;
const DAYS_364_AGO = new Date(NOW.getTime() - 364 * DAY);
const ONE_MONTH_AGO = new Date("2026-09-19T14:00:00.000Z");
const TWO_MONTHS_AGO = new Date("2026-08-19T14:00:00.000Z");
const ACTION_LOG_CHANNEL_ID = "100000000000000003";
const OFFICER_ID = "200000000000000003";
const BOT_ID = "200000000000000009";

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
  SASE_BULLETIN_CHANNEL_ID: "100000000000000007",
  SASE_FORMS_CHANNEL_ID: "100000000000000008",
  HOUSE_ROLE_IDS: "pokemon:100000000000000010",
  ENABLED_MODULES: "points",
});

describe.skipIf(!hasTestDatabase)("data cleanup (real Postgres)", () => {
  let database: TestDatabase;
  let posted: unknown[];

  // A Discord client whose only channel is the action log, recording what is posted there.
  function contextAt(): BotContext {
    const actionLogChannel = {
      id: ACTION_LOG_CHANNEL_ID,
      isSendable: () => true,
      send: async (payload: unknown) => {
        posted.push(payload);
        return {};
      },
    };
    const client = {
      user: { id: BOT_ID },
      channels: {
        fetch: async (id: string) => (id === ACTION_LOG_CHANNEL_ID ? actionLogChannel : null),
      },
    } as unknown as Client;
    return { client, config, db: database.db, logger: createLogger("core", () => {}) };
  }

  async function runCleanup(runAt: Date): Promise<void> {
    const setup = await dataCleanupSetup(contextAt(), NOW);
    const handler = setup.jobs?.[DATA_CLEANUP_JOB];
    if (!handler) {
      throw new Error("data cleanup setup returned no handler");
    }
    await handler({ kind: DATA_CLEANUP_JOB, runAt, details: {} }, new AbortController().signal);
  }

  async function addDraft(
    name: string,
    status: "pending" | "published",
    createdAt: Date = new Date(ONE_YEAR_AGO.getTime() - 30 * DAY),
  ): Promise<number> {
    const [draft] = await database.db
      .insert(draftedAnnouncements)
      .values({
        draftMessageId: `draft-${name}`,
        authorId: "200000000000000001",
        sourceChannelId: "200000000000000002",
        status,
        createdAt,
      })
      .returning({ id: draftedAnnouncements.id });
    if (!draft) {
      throw new Error("draft insert returned no row");
    }
    return draft.id;
  }

  async function addAction(action: string, targetId: string, createdAt: Date): Promise<void> {
    await database.db
      .insert(actionLog)
      .values({ actorId: OFFICER_ID, action, targetId, createdAt });
  }

  async function approve(draftId: number, approvedAt: Date): Promise<void> {
    await addAction("announcement.approve", String(draftId), approvedAt);
  }

  async function remainingDrafts(): Promise<string[]> {
    const rows = await database.db
      .select({ draftMessageId: draftedAnnouncements.draftMessageId })
      .from(draftedAnnouncements)
      .orderBy(draftedAnnouncements.draftMessageId);
    return rows.map((row) => row.draftMessageId);
  }

  // Leaves out the entry each cleanup run writes about itself.
  async function remainingActionTargets(): Promise<string[]> {
    const rows = await database.db
      .select({ targetId: actionLog.targetId })
      .from(actionLog)
      .where(ne(actionLog.action, "cleanup.run"))
      .orderBy(actionLog.targetId);
    return rows.map((row) => row.targetId);
  }

  beforeAll(async () => {
    database = await createTestDatabase();
    await runMigrations(database.db);
  });

  afterAll(async () => {
    await database?.drop();
  });

  beforeEach(async () => {
    posted = [];
    await database.db.delete(actionLog);
    await database.db.delete(draftedAnnouncements);
    await database.db.delete(scheduledJobs);
    await database.db.delete(paidMembers);
    await database.db.delete(verificationCodes);
    await database.db.delete(registrationDays);
    await database.db.delete(registryLinks);
    await database.db.delete(codeEmailsToAddress);
  });

  test("deletes drafts published a year ago or more and keeps the rest", async () => {
    await approve(await addDraft("published-a-year-ago", "published"), ONE_YEAR_AGO);
    await approve(await addDraft("published-364-days-ago", "published"), DAYS_364_AGO);
    const reapproved = await addDraft("re-approved-recently", "published");
    await approve(reapproved, new Date(ONE_YEAR_AGO.getTime() - DAY));
    await approve(reapproved, new Date(NOW.getTime() - DAY));
    await addDraft("never-published", "pending", new Date(NOW.getTime() - DAY));

    const deleted = await deleteExpiredData(database.db, NOW, BOT_ID);

    expect(deleted.publishedDrafts).toBe(1);
    expect(await remainingDrafts()).toEqual([
      "draft-never-published",
      "draft-published-364-days-ago",
      "draft-re-approved-recently",
    ]);
  });

  test("deletes action log entries a year old or older and keeps newer ones", async () => {
    await addAction("points.award", "1-year-and-a-day", new Date(ONE_YEAR_AGO.getTime() - DAY));
    await addAction("points.award", "exactly-a-year", ONE_YEAR_AGO);
    await addAction("points.award", "364-days", DAYS_364_AGO);
    await addAction("points.award", "yesterday", new Date(NOW.getTime() - DAY));

    const deleted = await deleteExpiredData(database.db, NOW, BOT_ID);

    expect(deleted).toEqual({
      publishedDrafts: 0,
      actionLogEntries: 2,
      unpublishedDrafts: 0,
      paidMemberRows: 0,
      expiredCodes: 0,
      registrationDays: 0,
      addressDays: 0,
      registryLinks: 0,
    });
    expect(await remainingActionTargets()).toEqual(["364-days", "yesterday"]);
  });

  test("one year before February 29 is February 28", async () => {
    await addAction("points.award", "feb-28-at-cutoff", new Date("2027-02-28T10:00:00.000Z"));
    await addAction("points.award", "feb-28-after-cutoff", new Date("2027-02-28T10:00:00.001Z"));

    const deleted = await deleteExpiredData(
      database.db,
      new Date("2028-02-29T10:00:00.000Z"),
      BOT_ID,
    );

    expect(deleted).toEqual({
      publishedDrafts: 0,
      actionLogEntries: 1,
      unpublishedDrafts: 0,
      paidMemberRows: 0,
      expiredCodes: 0,
      registrationDays: 0,
      addressDays: 0,
      registryLinks: 0,
    });
    expect(await remainingActionTargets()).toEqual(["feb-28-after-cutoff"]);
  });

  test("deletes unpublished drafts with no activity for a month and keeps the rest", async () => {
    await addDraft("never-published-a-month-ago", "pending", ONE_MONTH_AGO);
    const aDayShort = new Date(ONE_MONTH_AGO.getTime() + DAY);
    await addDraft("never-published-a-day-short", "pending", aDayShort);
    const editedLongAgo = await addDraft("edited-old-approval", "pending", TWO_MONTHS_AGO);
    await approve(editedLongAgo, TWO_MONTHS_AGO);
    const editedRecently = await addDraft("edited-recent-approval", "pending", TWO_MONTHS_AGO);
    await approve(editedRecently, new Date(NOW.getTime() - 14 * DAY));
    const published = await addDraft("published-2-months-ago", "published", TWO_MONTHS_AGO);
    await approve(published, TWO_MONTHS_AGO);

    const deleted = await deleteExpiredData(database.db, NOW, BOT_ID);

    expect(deleted).toEqual({
      publishedDrafts: 0,
      actionLogEntries: 0,
      unpublishedDrafts: 2,
      paidMemberRows: 0,
      expiredCodes: 0,
      registrationDays: 0,
      addressDays: 0,
      registryLinks: 0,
    });
    expect(await remainingDrafts()).toEqual([
      "draft-edited-recent-approval",
      "draft-never-published-a-day-short",
      "draft-published-2-months-ago",
    ]);
  });

  test("one month before March 31 is the end of February", async () => {
    await addDraft("feb-28-at-cutoff", "pending", new Date("2027-02-28T10:00:00.000Z"));
    await addDraft("feb-28-after-cutoff", "pending", new Date("2027-02-28T10:00:00.001Z"));

    const deleted = await deleteExpiredData(
      database.db,
      new Date("2027-03-31T10:00:00.000Z"),
      BOT_ID,
    );

    expect(deleted.unpublishedDrafts).toBe(1);
    expect(await remainingDrafts()).toEqual(["draft-feb-28-after-cutoff"]);
  });

  async function addPaidMember(schoolYear: string): Promise<void> {
    await database.db.insert(paidMembers).values({
      schoolYear,
      emailHash: `fake-email-hash-${schoolYear}`,
      mavIdHash: null,
      name: `Member ${schoolYear}`,
      membership: "year",
      paidOn: null,
      coversFrom: `${schoolYear.slice(0, 4)}-08-01`,
      coversUntil: `${Number(schoolYear.slice(0, 4)) + 1}-07-31`,
    });
  }

  async function remainingPaidMemberYears(): Promise<string[]> {
    const rows = await database.db
      .select({ schoolYear: paidMembers.schoolYear })
      .from(paidMembers)
      .orderBy(paidMembers.schoolYear);
    return rows.map((row) => row.schoolYear);
  }

  test("deletes paid-member lists from before last school year and keeps the rest", async () => {
    for (const year of ["2024-25", "2025-26", "2026-27"]) {
      await addPaidMember(year);
    }

    const deleted = await deleteExpiredData(database.db, NOW, BOT_ID);

    expect(deleted.paidMemberRows).toBe(1);
    expect(await remainingPaidMemberYears()).toEqual(["2025-26", "2026-27"]);
  });

  test("a new school year starts on August 1 in Chicago", async () => {
    await addPaidMember("2025-26");

    // 23:00 on July 31 in Chicago, already August 1 in UTC.
    await deleteExpiredData(database.db, new Date("2027-08-01T04:00:00.000Z"), BOT_ID);
    expect(await remainingPaidMemberYears()).toEqual(["2025-26"]);

    // 4:00 on August 1 in Chicago.
    await deleteExpiredData(database.db, new Date("2027-08-01T09:00:00.000Z"), BOT_ID);
    expect(await remainingPaidMemberYears()).toEqual([]);
  });

  test("deletes one-time codes once expired and keeps the rest", async () => {
    for (const [discordUserId, expiresAt] of [
      ["200000000000000011", new Date(NOW.getTime() - 1)],
      ["200000000000000012", NOW],
      ["200000000000000013", new Date(NOW.getTime() + 1)],
    ] as const) {
      await database.db.insert(verificationCodes).values({
        discordUserId,
        emailHash: "fake-email-hash",
        codeHash: "fake-code-hash",
        eligible: true,
        expiresAt,
      });
    }

    const deleted = await deleteExpiredData(database.db, NOW, BOT_ID);

    expect(deleted.expiredCodes).toBe(2);
    const rows = await database.db
      .select({ discordUserId: verificationCodes.discordUserId })
      .from(verificationCodes);
    expect(rows).toEqual([{ discordUserId: "200000000000000013" }]);
  });

  test("deletes registration days from before today in Chicago", async () => {
    for (const day of ["2026-10-17", "2026-10-18", "2026-10-19"]) {
      await database.db
        .insert(registrationDays)
        .values({ discordUserId: "200000000000000011", day, codesSent: 1 });
    }

    // 0:30 on October 19 in Chicago, 5:30 in UTC.
    const deleted = await deleteExpiredData(
      database.db,
      new Date("2026-10-19T05:30:00.000Z"),
      BOT_ID,
    );

    expect(deleted.registrationDays).toBe(2);
    const rows = await database.db.select({ day: registrationDays.day }).from(registrationDays);
    expect(rows).toEqual([{ day: "2026-10-19" }]);
  });

  test("deletes per-address code email counts from before today in Chicago", async () => {
    for (const day of ["2026-10-18", "2026-10-19"]) {
      await database.db
        .insert(codeEmailsToAddress)
        .values({ emailHash: "fake-email-hash", day, sent: 1 });
    }

    const deleted = await deleteExpiredData(
      database.db,
      new Date("2026-10-19T05:30:00.000Z"),
      BOT_ID,
    );

    expect(deleted.addressDays).toBe(1);
    const rows = await database.db
      .select({ day: codeEmailsToAddress.day })
      .from(codeEmailsToAddress);
    expect(rows).toEqual([{ day: "2026-10-19" }]);
  });

  test("deletes registry links once no paid-member row has their email", async () => {
    await addPaidMember("2025-26");
    await database.db.insert(registryLinks).values([
      { discordUserId: "200000000000000011", emailHash: "fake-email-hash-2025-26", linkedAt: NOW },
      { discordUserId: "200000000000000012", emailHash: "fake-email-hash-lapsed", linkedAt: NOW },
    ]);

    const deleted = await deleteExpiredData(database.db, NOW, BOT_ID);
    expect(deleted.registryLinks).toBe(1);
    const rows = await database.db
      .select({ discordUserId: registryLinks.discordUserId })
      .from(registryLinks);
    expect(rows).toEqual([{ discordUserId: "200000000000000011" }]);

    // On August 1, 2027 the 2025-26 list is deleted, a year after it ended, and so is its link.
    await deleteExpiredData(database.db, new Date("2027-08-01T09:00:00.000Z"), BOT_ID);
    expect(await database.db.select().from(registryLinks)).toEqual([]);
  });

  test("a cleanup run posts only the counts to the action log", async () => {
    await approve(await addDraft("published-a-year-ago", "published"), ONE_YEAR_AGO);

    await runCleanup(NOW);

    expect(await remainingDrafts()).toEqual([]);
    expect(await remainingActionTargets()).toEqual([]);
    expect(posted).toEqual([
      {
        content:
          "Data cleanup: deleted 1 published announcement draft older than 1 year, " +
          "1 action log entry older than 1 year, " +
          "0 unpublished announcement drafts older than 1 month, " +
          "0 paid-member rows from before last school year, 0 expired one-time codes, " +
          "0 registration days from before today, " +
          "0 code email counts per address from before today, " +
          "and 0 registry links with no paid-member row left.",
        allowedMentions: { parse: [] },
      },
    ]);
  });

  test("a cleanup run is saved in the action log as done by the bot", async () => {
    await runCleanup(NOW);

    const rows = await database.db
      .select({
        actorId: actionLog.actorId,
        action: actionLog.action,
        targetId: actionLog.targetId,
      })
      .from(actionLog);
    expect(rows).toEqual([
      { actorId: BOT_ID, action: "cleanup.run", targetId: "2026-10-19T14:00:00.000Z" },
    ]);
  });

  test("a run before the client is ready deletes nothing and fails", async () => {
    await approve(await addDraft("published-a-year-ago", "published"), ONE_YEAR_AGO);
    const context = contextAt();
    const notReady = { ...context, client: { channels: context.client.channels } as Client };
    const setup = await dataCleanupSetup(notReady, NOW);

    await expect(
      setup.jobs?.[DATA_CLEANUP_JOB]?.(
        { kind: DATA_CLEANUP_JOB, runAt: NOW, details: {} },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Discord client is not ready");
    expect(await remainingDrafts()).toEqual(["draft-published-a-year-ago"]);
    expect(posted).toEqual([]);
  });

  test("a run with nothing to delete still posts a summary", async () => {
    await runCleanup(NOW);

    expect(posted).toEqual([
      {
        content:
          "Data cleanup: deleted 0 published announcement drafts older than 1 year, " +
          "0 action log entries older than 1 year, " +
          "0 unpublished announcement drafts older than 1 month, " +
          "0 paid-member rows from before last school year, 0 expired one-time codes, " +
          "0 registration days from before today, " +
          "0 code email counts per address from before today, " +
          "and 0 registry links with no paid-member row left.",
        allowedMentions: { parse: [] },
      },
    ]);
  });

  test("schedules one daily cleanup at the next 4:00 in Chicago across restarts", async () => {
    await dataCleanupSetup(contextAt(), NOW);
    // A restart later the same day finds the run already queued.
    await dataCleanupSetup(contextAt(), new Date(NOW.getTime() + 60 * 60_000));

    const jobs = await database.db
      .select({
        kind: scheduledJobs.kind,
        key: scheduledJobs.key,
        runAt: scheduledJobs.runAt,
        repeat: scheduledJobs.repeat,
        status: scheduledJobs.status,
      })
      .from(scheduledJobs);

    expect(jobs).toEqual([
      {
        kind: "data-cleanup",
        key: "data-cleanup:2026-10-20",
        runAt: new Date("2026-10-20T09:00:00.000Z"),
        repeat: "daily",
        status: "pending",
      },
    ]);
  });
});
