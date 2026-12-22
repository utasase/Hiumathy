import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import {
  createDataCleanupHandler,
  DATA_CLEANUP_JOB,
  deleteExpiredData,
  scheduleDataCleanup,
} from "../src/core/cleanup.ts";
import { runMigrations } from "../src/core/db.ts";
import { draftedAnnouncements, loggedAnnouncements, scheduledJobs } from "../src/core/schema.ts";

import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

// Monday 2026-10-19, 9:00 in Chicago (CDT, UTC-5).
const NOW = new Date("2026-10-19T14:00:00.000Z");
const ONE_YEAR_AGO = new Date("2025-10-19T14:00:00.000Z");
const DAY = 24 * 60 * 60_000;

describe.skipIf(!hasTestDatabase)("data cleanup (real Postgres)", () => {
  let database: TestDatabase;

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
    await database.db
      .insert(loggedAnnouncements)
      .values({ draftId: draft?.id ?? 0, approverId, createdAt });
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

  test("a cleanup run posts only the counts to the action log", async () => {
    await addApproval("older-than-a-year", new Date(ONE_YEAR_AGO.getTime() - DAY));
    const posted: string[] = [];
    const handler = createDataCleanupHandler(database.db, async (message) => {
      posted.push(message);
    });

    await handler(
      { kind: DATA_CLEANUP_JOB, runAt: NOW, details: {} },
      new AbortController().signal,
    );

    expect(await remainingApprovers()).toEqual([]);
    expect(posted).toEqual([
      "Data cleanup: deleted 1 announcement approval record older than 1 year.",
    ]);
  });

  test("a run with nothing to delete still posts a summary", async () => {
    const posted: string[] = [];
    const handler = createDataCleanupHandler(database.db, async (message) => {
      posted.push(message);
    });

    await handler(
      { kind: DATA_CLEANUP_JOB, runAt: NOW, details: {} },
      new AbortController().signal,
    );

    expect(posted).toEqual([
      "Data cleanup: deleted 0 announcement approval records older than 1 year.",
    ]);
  });

  test("schedules one daily cleanup at the next 4:00 in Chicago across restarts", async () => {
    await scheduleDataCleanup(database.db, NOW);
    // A restart later the same day finds the run already queued.
    await scheduleDataCleanup(database.db, new Date(NOW.getTime() + 60 * 60_000));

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

  test("schedules today's cleanup when started before 4:00 in Chicago", async () => {
    // 2026-10-19, 3:30 in Chicago.
    await scheduleDataCleanup(database.db, new Date("2026-10-19T08:30:00.000Z"));

    const jobs = await database.db
      .select({ key: scheduledJobs.key, runAt: scheduledJobs.runAt })
      .from(scheduledJobs);

    expect(jobs).toEqual([
      { key: "data-cleanup:2026-10-19", runAt: new Date("2026-10-19T09:00:00.000Z") },
    ]);
  });
});
