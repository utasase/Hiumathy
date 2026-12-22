import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Client } from "discord.js";

import { DATA_CLEANUP_JOB, dataCleanupSetup, deleteExpiredData } from "../src/core/cleanup.ts";
import { loadConfig } from "../src/core/config.ts";
import { runMigrations } from "../src/core/db.ts";
import { createLogger } from "../src/core/logger.ts";
import type { BotContext } from "../src/core/module.ts";
import { draftedAnnouncements, loggedAnnouncements, scheduledJobs } from "../src/core/schema.ts";

import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

// Monday 2026-10-19, 9:00 in Chicago (CDT, UTC-5).
const NOW = new Date("2026-10-19T14:00:00.000Z");
const ONE_YEAR_AGO = new Date("2025-10-19T14:00:00.000Z");
const DAY = 24 * 60 * 60_000;
const ACTION_LOG_CHANNEL_ID = "100000000000000003";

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
  ENABLED_MODULES: "points",
});

describe.skipIf(!hasTestDatabase)("data cleanup (real Postgres)", () => {
  let database: TestDatabase;
  let posted: unknown[];

  // A Discord client whose only channel is the action log, recording what is posted there.
  function contextAt(): BotContext {
    const actionLog = {
      id: ACTION_LOG_CHANNEL_ID,
      isSendable: () => true,
      send: async (payload: unknown) => {
        posted.push(payload);
        return {};
      },
    };
    const client = {
      channels: {
        fetch: async (id: string) => (id === ACTION_LOG_CHANNEL_ID ? actionLog : null),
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

  async function addApproval(approverId: string, createdAt: Date): Promise<void> {
    const [draft] = await database.db
      .insert(draftedAnnouncements)
      .values({
        draftMessageId: `draft-${approverId}`,
        authorId: "200000000000000001",
        sourceChannelId: "200000000000000002",
        status: "published",
        createdAt,
      })
      .returning({ id: draftedAnnouncements.id });
    if (!draft) {
      throw new Error("draft insert returned no row");
    }
    await database.db
      .insert(loggedAnnouncements)
      .values({ draftId: draft.id, approverId, createdAt });
  }

  async function remainingApprovers(): Promise<string[]> {
    const rows = await database.db
      .select({ approverId: loggedAnnouncements.approverId })
      .from(loggedAnnouncements)
      .orderBy(loggedAnnouncements.approverId);
    return rows.map((row) => row.approverId);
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
    await database.db.delete(loggedAnnouncements);
    await database.db.delete(draftedAnnouncements);
    await database.db.delete(scheduledJobs);
  });

  test("deletes announcement approvals a year old or older and keeps newer ones", async () => {
    await addApproval("older-than-a-year", new Date(ONE_YEAR_AGO.getTime() - DAY));
    await addApproval("exactly-a-year", ONE_YEAR_AGO);
    await addApproval("just-under-a-year", new Date(ONE_YEAR_AGO.getTime() + 1));
    await addApproval("yesterday", new Date(NOW.getTime() - DAY));

    const deleted = await deleteExpiredData(database.db, NOW);

    expect(deleted).toEqual({ announcementApprovals: 2 });
    expect(await remainingApprovers()).toEqual(["just-under-a-year", "yesterday"]);
  });

  test("one year before February 29 is February 28", async () => {
    await addApproval("feb-28-at-cutoff", new Date("2027-02-28T10:00:00.000Z"));
    await addApproval("feb-28-after-cutoff", new Date("2027-02-28T10:00:00.001Z"));

    const deleted = await deleteExpiredData(database.db, new Date("2028-02-29T10:00:00.000Z"));

    expect(deleted).toEqual({ announcementApprovals: 1 });
    expect(await remainingApprovers()).toEqual(["feb-28-after-cutoff"]);
  });

  test("a cleanup run posts only the counts to the action log", async () => {
    await addApproval("older-than-a-year", new Date(ONE_YEAR_AGO.getTime() - DAY));

    await runCleanup(NOW);

    expect(await remainingApprovers()).toEqual([]);
    expect(posted).toEqual([
      "Data cleanup: deleted 1 announcement approval record older than 1 year.",
    ]);
  });

  test("a run with nothing to delete still posts a summary", async () => {
    await runCleanup(NOW);

    expect(posted).toEqual([
      "Data cleanup: deleted 0 announcement approval records older than 1 year.",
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
