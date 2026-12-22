import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { type DatabaseHandle, openDatabase, runMigrations } from "../src/core/db.ts";
import { createLogger } from "../src/core/logger.ts";
import {
  failInterruptedJobs,
  type Job,
  type JobHandler,
  runDueJobs,
  schedule,
  startScheduler,
} from "../src/core/scheduler.ts";
import { scheduledJobs } from "../src/core/schema.ts";

import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

// Monday 2026-10-19, 9:00 in Chicago (CDT, UTC-5).
const MONDAY_9AM = new Date("2026-10-19T14:00:00.000Z");
const MINUTE = 60_000;

function minutesAfter(instant: Date, minutes: number): Date {
  return new Date(instant.getTime() + minutes * MINUTE);
}

describe.skipIf(!hasTestDatabase)("scheduler (real Postgres)", () => {
  let database: TestDatabase;
  let secondConnection: DatabaseHandle;
  let logs: string[];
  const logger = createLogger("scheduler", (_level, line) => logs.push(line));

  function recordingHandler(received: Job[], delayMs = 0): JobHandler {
    return async (job) => {
      received.push(job);
      await Bun.sleep(delayMs);
    };
  }

  async function storedJobs() {
    return database.db
      .select({
        kind: scheduledJobs.kind,
        key: scheduledJobs.key,
        runAt: scheduledJobs.runAt,
        status: scheduledJobs.status,
      })
      .from(scheduledJobs)
      .orderBy(scheduledJobs.id);
  }

  beforeAll(async () => {
    database = await createTestDatabase();
    await runMigrations(database.db);
    secondConnection = openDatabase(database.url);
  });

  afterAll(async () => {
    await secondConnection?.close();
    await database?.drop();
  });

  beforeEach(async () => {
    logs = [];
    await database.db.delete(scheduledJobs);
  });

  test("a due job runs once", async () => {
    const received: Job[] = [];
    const handlers = new Map([["standings", recordingHandler(received)]]);
    await schedule(database.db, {
      kind: "standings",
      runAt: MONDAY_9AM,
      key: "standings:2026-10-19",
    });

    await runDueJobs(database.db, handlers, minutesAfter(MONDAY_9AM, 1), logger);
    await runDueJobs(database.db, handlers, minutesAfter(MONDAY_9AM, 2), logger);

    expect(received.length).toBe(1);
    expect(await storedJobs()).toEqual([
      {
        kind: "standings",
        key: "standings:2026-10-19",
        runAt: MONDAY_9AM,
        status: "done",
      },
    ]);
  });

  test("a job that is not due yet does not run", async () => {
    const received: Job[] = [];
    await schedule(database.db, { kind: "standings", runAt: MONDAY_9AM, key: "standings:1" });

    await runDueJobs(
      database.db,
      new Map([["standings", recordingHandler(received)]]),
      minutesAfter(MONDAY_9AM, -1),
      logger,
    );

    expect(received.length).toBe(0);
    expect((await storedJobs()).map((job) => job.status)).toEqual(["pending"]);
  });

  test("adding the same job twice keeps one", async () => {
    const first = await schedule(database.db, {
      kind: "announcement",
      runAt: MONDAY_9AM,
      key: "announcement:42",
    });
    const second = await schedule(database.db, {
      kind: "announcement",
      runAt: minutesAfter(MONDAY_9AM, 30),
      key: "announcement:42",
    });

    expect([first, second]).toEqual([true, false]);
    expect((await storedJobs()).map((job) => job.runAt)).toEqual([MONDAY_9AM]);
  });

  test("two runners at the same time run a due job once", async () => {
    const received: Job[] = [];
    const handlers = new Map([["standings", recordingHandler(received, 50)]]);
    await schedule(database.db, { kind: "standings", runAt: MONDAY_9AM, key: "standings:1" });

    const now = minutesAfter(MONDAY_9AM, 1);
    await Promise.all([
      runDueJobs(database.db, handlers, now, logger),
      runDueJobs(secondConnection.db, handlers, now, logger),
    ]);

    expect(received.length).toBe(1);
    expect((await storedJobs()).map((job) => job.status)).toEqual(["done"]);
  });

  test("a job missed by 5 minutes still runs, with its details", async () => {
    const received: Job[] = [];
    await schedule(database.db, {
      kind: "reminder",
      runAt: MONDAY_9AM,
      key: "reminder:7",
      details: { groupId: 7 },
    });

    await runDueJobs(
      database.db,
      new Map([["reminder", recordingHandler(received)]]),
      minutesAfter(MONDAY_9AM, 5),
      logger,
    );

    expect(received.map(({ kind, runAt, details }) => ({ kind, runAt, details }))).toEqual([
      { kind: "reminder", runAt: MONDAY_9AM, details: { groupId: 7 } },
    ]);
    expect((await storedJobs()).map((job) => job.status)).toEqual(["done"]);
  });

  test("a handler always gets details, even for a job added without any", async () => {
    const seen: unknown[] = [];
    const handlers = new Map<string, JobHandler>([
      [
        "reminder",
        async (job) => {
          seen.push(job.details.groupId, Object.keys(job.details).length);
        },
      ],
    ]);
    await schedule(database.db, { kind: "reminder", runAt: MONDAY_9AM, key: "reminder:none" });

    await runDueJobs(database.db, handlers, minutesAfter(MONDAY_9AM, 1), logger);

    expect(seen).toEqual([undefined, 0]);
  });

  test("a job exactly 15 minutes late is missed, and one a millisecond less late still runs", async () => {
    const received: Job[] = [];
    await schedule(database.db, {
      kind: "reminder",
      runAt: MONDAY_9AM,
      key: "reminder:15-minutes",
    });
    await schedule(database.db, {
      kind: "reminder",
      runAt: new Date(MONDAY_9AM.getTime() + 1),
      key: "reminder:just-under",
    });

    await runDueJobs(
      database.db,
      new Map([["reminder", recordingHandler(received)]]),
      minutesAfter(MONDAY_9AM, 15),
      logger,
    );

    expect(received.length).toBe(1);
    expect((await storedJobs()).map(({ key, status }) => ({ key, status }))).toEqual([
      { key: "reminder:15-minutes", status: "missed" },
      { key: "reminder:just-under", status: "done" },
    ]);
  });

  test("a job missed by an hour is marked missed and logged without its details", async () => {
    const received: Job[] = [];
    await schedule(database.db, {
      kind: "reminder",
      runAt: MONDAY_9AM,
      key: "reminder:7",
      details: { note: "private-detail" },
    });

    await runDueJobs(
      database.db,
      new Map([["reminder", recordingHandler(received)]]),
      minutesAfter(MONDAY_9AM, 60),
      logger,
    );

    expect(received.length).toBe(0);
    expect((await storedJobs()).map((job) => job.status)).toEqual(["missed"]);
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain("[WARN] [scheduler] Missed scheduled job");
    expect(logs[0]).toContain('"kind":"reminder"');
    expect(logs[0]).not.toContain("private-detail");
  });

  test("a job whose handler throws, or has no handler, is marked failed and logged", async () => {
    const handlers = new Map<string, JobHandler>([
      [
        "standings",
        async () => {
          throw new Error("Discord is down");
        },
      ],
    ]);
    await schedule(database.db, { kind: "standings", runAt: MONDAY_9AM, key: "standings:1" });
    await schedule(database.db, { kind: "unknown", runAt: MONDAY_9AM, key: "unknown:1" });

    await runDueJobs(database.db, handlers, minutesAfter(MONDAY_9AM, 1), logger);

    expect((await storedJobs()).map(({ kind, status }) => ({ kind, status }))).toEqual([
      { kind: "standings", status: "failed" },
      { kind: "unknown", status: "failed" },
    ]);
    expect(logs.length).toBe(2);
    expect(logs[0]).toContain("[ERROR] [scheduler] Scheduled job failed");
    expect(logs[0]).toContain('"error":"Error"');
    expect(logs[0]).not.toContain("Discord is down");
    expect(logs[1]).toContain("[ERROR] [scheduler] No handler for scheduled job");
  });

  test("a failed query in a handler does not put its values in the log", async () => {
    const handlers = new Map<string, JobHandler>([
      [
        "registry",
        async () => {
          await database.db.execute(sql`SELECT ${"student@mavs.uta.edu"}::int`);
        },
      ],
    ]);
    await schedule(database.db, { kind: "registry", runAt: MONDAY_9AM, key: "registry:1" });

    await runDueJobs(database.db, handlers, minutesAfter(MONDAY_9AM, 1), logger);

    expect((await storedJobs()).map((job) => job.status)).toEqual(["failed"]);
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain('"error":"DrizzleQueryError"');
    expect(logs[0]).not.toContain("student@mavs.uta.edu");
  });

  test("a job whose handler succeeded is not blamed when recording it fails", async () => {
    const received: Job[] = [];
    await schedule(database.db, { kind: "standings", runAt: MONDAY_9AM, key: "standings:1" });
    // Makes saving the "done" status fail, as a database outage after the handler would.
    await database.db.execute(
      sql`ALTER TABLE scheduled_jobs ADD CONSTRAINT test_refuse_done CHECK (status <> 'done')`,
    );

    try {
      const run = runDueJobs(
        database.db,
        new Map([["standings", recordingHandler(received)]]),
        minutesAfter(MONDAY_9AM, 1),
        logger,
      );
      await expect(run).rejects.toThrow();
    } finally {
      await database.db.execute(
        sql`ALTER TABLE scheduled_jobs DROP CONSTRAINT IF EXISTS test_refuse_done`,
      );
    }

    expect(received.length).toBe(1);
    expect(logs.some((line) => line.includes("Scheduled job failed"))).toBe(false);
    // Left running, so the next startup fails it instead of running it again.
    expect((await storedJobs()).map((job) => job.status)).toEqual(["running"]);
  });

  test("a job left running by a crash is marked failed, never rerun", async () => {
    const received: Job[] = [];
    await database.db.insert(scheduledJobs).values({
      kind: "standings",
      key: "standings:2026-10-19",
      runAt: MONDAY_9AM,
      status: "running",
    });

    await failInterruptedJobs(database.db, logger);
    await runDueJobs(
      database.db,
      new Map([["standings", recordingHandler(received)]]),
      minutesAfter(MONDAY_9AM, 2),
      logger,
    );

    expect(received.length).toBe(0);
    expect((await storedJobs()).map((job) => job.status)).toEqual(["failed"]);
    expect(logs[0]).toContain("[WARN] [scheduler] Scheduled job was interrupted by a restart");
  });

  test("startScheduler fails interrupted jobs, runs due jobs at once, and stop waits for them", async () => {
    const received: Job[] = [];
    const now = new Date();
    await database.db.insert(scheduledJobs).values({
      kind: "standings",
      key: "standings:interrupted",
      runAt: minutesAfter(now, -2),
      status: "running",
    });
    await schedule(database.db, {
      kind: "standings",
      runAt: minutesAfter(now, -1),
      key: "standings:due",
    });

    let jobStarted = () => {};
    const started = new Promise<void>((resolve) => {
      jobStarted = resolve;
    });
    const scheduler = await startScheduler(
      database.db,
      new Map<string, JobHandler>([
        [
          "standings",
          async (job) => {
            received.push(job);
            jobStarted();
            await Bun.sleep(20);
          },
        ],
      ]),
      logger,
    );
    await started;
    await scheduler.stop();

    expect(received.map((job) => job.kind)).toEqual(["standings"]);
    expect((await storedJobs()).map(({ key, status }) => ({ key, status }))).toEqual([
      { key: "standings:interrupted", status: "failed" },
      { key: "standings:due", status: "done" },
    ]);
  });
});
