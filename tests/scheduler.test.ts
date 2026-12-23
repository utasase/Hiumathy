import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Client } from "discord.js";
import { sql } from "drizzle-orm";

import { type DatabaseHandle, openDatabase, runMigrations } from "../src/core/db.ts";
import { createLogger } from "../src/core/logger.ts";
import {
  failInterruptedJobs,
  findJobs,
  formatChicago,
  isTooLate,
  type Job,
  type JobHandler,
  nextChicagoTime,
  parseChicagoDateTime,
  runDueJobs,
  schedule,
  startScheduler,
  unschedule,
} from "../src/core/scheduler.ts";
import { actionLog as actionLogTable, scheduledJobs } from "../src/core/schema.ts";

import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

// Monday 2026-10-19, 9:00 in Chicago (CDT, UTC-5).
const MONDAY_9AM = new Date("2026-10-19T14:00:00.000Z");
const MINUTE = 60_000;
const BOT_ID = "200000000000000009";
const ACTION_LOG_CHANNEL_ID = "100000000000000003";

function minutesAfter(instant: Date, minutes: number): Date {
  return new Date(instant.getTime() + minutes * MINUTE);
}

describe.skipIf(!hasTestDatabase)("scheduler (real Postgres)", () => {
  let database: TestDatabase;
  let secondConnection: DatabaseHandle;
  let logs: string[];
  const logger = createLogger("scheduler", (_level, line) => logs.push(line));
  let posted: unknown[];
  let failPosts: boolean;

  // A ready Discord client whose only channel is the action log, recording what is posted there.
  function actionLogClient(user: { id: string } | null = { id: BOT_ID }): Client {
    const channel = {
      id: ACTION_LOG_CHANNEL_ID,
      isSendable: () => true,
      send: async (payload: unknown) => {
        if (failPosts) {
          throw new Error("Discord is down");
        }
        posted.push(payload);
        return {};
      },
    };
    return {
      user,
      channels: { fetch: async (id: string) => (id === ACTION_LOG_CHANNEL_ID ? channel : null) },
    } as unknown as Client;
  }
  const actionLog = { client: actionLogClient(), channelId: ACTION_LOG_CHANNEL_ID };

  async function actionLogRows() {
    return database.db
      .select({
        actorId: actionLogTable.actorId,
        action: actionLogTable.action,
        targetId: actionLogTable.targetId,
      })
      .from(actionLogTable)
      .orderBy(actionLogTable.id);
  }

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
        series: scheduledJobs.series,
        runAt: scheduledJobs.runAt,
        repeat: scheduledJobs.repeat,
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
    posted = [];
    failPosts = false;
    await database.db.delete(scheduledJobs);
    await database.db.delete(actionLogTable);
  });

  test("a due job runs once", async () => {
    const received: Job[] = [];
    const handlers = new Map([["standings", recordingHandler(received)]]);
    await schedule(database.db, {
      kind: "standings",
      runAt: MONDAY_9AM,
      key: "standings:2026-10-19",
    });

    await runDueJobs(database.db, handlers, minutesAfter(MONDAY_9AM, 1), logger, actionLog);
    await runDueJobs(database.db, handlers, minutesAfter(MONDAY_9AM, 2), logger, actionLog);

    expect(received.length).toBe(1);
    expect(await storedJobs()).toEqual([
      {
        kind: "standings",
        key: "standings:2026-10-19",
        series: null,
        runAt: MONDAY_9AM,
        repeat: null,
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
      actionLog,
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
      runDueJobs(database.db, handlers, now, logger, actionLog),
      runDueJobs(secondConnection.db, handlers, now, logger, actionLog),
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
      actionLog,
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

    await runDueJobs(database.db, handlers, minutesAfter(MONDAY_9AM, 1), logger, actionLog);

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
      actionLog,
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
      actionLog,
    );

    expect(received.length).toBe(0);
    expect((await storedJobs()).map((job) => job.status)).toEqual(["missed"]);
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain("[WARN] [scheduler] Missed scheduled job");
    expect(logs[0]).toContain('"kind":"reminder"');
    expect(logs[0]).not.toContain("private-detail");
    expect(await actionLogRows()).toEqual([
      { actorId: BOT_ID, action: "scheduler.missed", targetId: "reminder:7" },
    ]);
    expect(posted).toEqual([
      {
        content: "Missed scheduled job `reminder` (reminder:7), due <t:1792418400:f>.",
        allowedMentions: { parse: [] },
      },
    ]);
  });

  test("a missed job is still recorded when posting to the action-log channel fails", async () => {
    failPosts = true;
    await schedule(database.db, { kind: "reminder", runAt: MONDAY_9AM, key: "reminder:7" });

    await runDueJobs(database.db, new Map(), minutesAfter(MONDAY_9AM, 60), logger, actionLog);

    expect((await storedJobs()).map((job) => job.status)).toEqual(["missed"]);
    expect(await actionLogRows()).toEqual([
      { actorId: BOT_ID, action: "scheduler.missed", targetId: "reminder:7" },
    ]);
    expect(logs.some((line) => line.includes("Could not post a missed job"))).toBe(true);
  });

  test("before the client is ready, a missed job is left pending and nothing is recorded", async () => {
    await schedule(database.db, { kind: "reminder", runAt: MONDAY_9AM, key: "reminder:7" });

    await expect(
      runDueJobs(database.db, new Map(), minutesAfter(MONDAY_9AM, 60), logger, {
        client: actionLogClient(null),
        channelId: ACTION_LOG_CHANNEL_ID,
      }),
    ).rejects.toThrow("Discord client is not ready");

    expect((await storedJobs()).map((job) => job.status)).toEqual(["pending"]);
    expect(await actionLogRows()).toEqual([]);
    expect(posted).toEqual([]);
  });

  test("a repeating job schedules its next run when it finishes", async () => {
    const handlers = new Map([["standings", recordingHandler([])]]);
    await schedule(database.db, { kind: "standings", runAt: MONDAY_9AM, repeat: "weekly" });

    await runDueJobs(database.db, handlers, minutesAfter(MONDAY_9AM, 1), logger, actionLog);

    expect(await storedJobs()).toEqual([
      {
        kind: "standings",
        key: "standings:2026-10-19",
        series: "standings",
        runAt: MONDAY_9AM,
        repeat: "weekly",
        status: "done",
      },
      {
        kind: "standings",
        key: "standings:2026-10-26",
        series: "standings",
        runAt: new Date("2026-10-26T14:00:00.000Z"),
        repeat: "weekly",
        status: "pending",
      },
    ]);
  });

  test("repeating jobs of one kind in different series are kept apart, and each repeats", async () => {
    const received: Job[] = [];
    const reminder = (series: string) =>
      schedule(database.db, {
        kind: "meeting-reminder",
        series,
        runAt: MONDAY_9AM,
        repeat: "weekly",
      });

    expect(await reminder("meeting-reminder:group-7")).toBe(true);
    expect(await reminder("meeting-reminder:group-9")).toBe(true);
    await runDueJobs(
      database.db,
      new Map([["meeting-reminder", recordingHandler(received)]]),
      minutesAfter(MONDAY_9AM, 1),
      logger,
      actionLog,
    );

    expect(received.length).toBe(2);
    const rows = (await storedJobs()).map(({ key, series, status }) => ({ key, series, status }));
    expect(rows).toEqual([
      {
        key: "meeting-reminder:group-7:2026-10-19",
        series: "meeting-reminder:group-7",
        status: "done",
      },
      {
        key: "meeting-reminder:group-9:2026-10-19",
        series: "meeting-reminder:group-9",
        status: "done",
      },
      {
        key: "meeting-reminder:group-7:2026-10-26",
        series: "meeting-reminder:group-7",
        status: "pending",
      },
      {
        key: "meeting-reminder:group-9:2026-10-26",
        series: "meeting-reminder:group-9",
        status: "pending",
      },
    ]);
  });

  test("a daylight-saving change does not shift a 9:00 job", async () => {
    // Saturday 2026-10-31 9:00 CDT; clocks fall back on Sunday 2026-11-01.
    const saturday9am = new Date("2026-10-31T14:00:00.000Z");
    await schedule(database.db, { kind: "bulletin", runAt: saturday9am, repeat: "daily" });

    await runDueJobs(
      database.db,
      new Map([["bulletin", recordingHandler([])]]),
      minutesAfter(saturday9am, 1),
      logger,
      actionLog,
    );

    const next = (await storedJobs())[1];
    expect(next?.key).toBe("bulletin:2026-11-01");
    // 9:00 CST is 15:00 UTC.
    expect(next?.runAt).toEqual(new Date("2026-11-01T15:00:00.000Z"));
  });

  test("a repeating job missed for days resumes at its next future time", async () => {
    const received: Job[] = [];
    await schedule(database.db, { kind: "bulletin", runAt: MONDAY_9AM, repeat: "daily" });

    // Thursday 10:00, three days and an hour after the first run was due.
    await runDueJobs(
      database.db,
      new Map([["bulletin", recordingHandler(received)]]),
      minutesAfter(MONDAY_9AM, 3 * 24 * 60 + 60),
      logger,
      actionLog,
    );

    expect(received.length).toBe(0);
    expect((await storedJobs()).map(({ key, status }) => ({ key, status }))).toEqual([
      { key: "bulletin:2026-10-19", status: "missed" },
      { key: "bulletin:2026-10-23", status: "pending" },
    ]);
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

    await runDueJobs(database.db, handlers, minutesAfter(MONDAY_9AM, 1), logger, actionLog);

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

  test("a job that runs past its time limit is failed and stopped, and later jobs still run", async () => {
    let stuckSignal: AbortSignal | undefined;
    const received: Job[] = [];
    const handlers = new Map<string, JobHandler>([
      [
        "standings",
        (_job, signal) => {
          stuckSignal = signal;
          return new Promise<void>(() => {});
        },
      ],
      ["bulletin", recordingHandler(received)],
    ]);
    await schedule(database.db, { kind: "standings", runAt: MONDAY_9AM, key: "standings:1" });
    await schedule(database.db, {
      kind: "bulletin",
      runAt: minutesAfter(MONDAY_9AM, 1),
      key: "bulletin:1",
    });

    await runDueJobs(database.db, handlers, minutesAfter(MONDAY_9AM, 2), logger, actionLog, {
      timeLimitMs: 50,
    });

    expect(stuckSignal?.aborted).toBe(true);
    expect(received.map((job) => job.kind)).toEqual(["bulletin"]);
    expect((await storedJobs()).map((job) => [job.kind, job.status])).toEqual([
      ["standings", "failed"],
      ["bulletin", "done"],
    ]);
    const timedOut = logs.find((line) => line.includes("Scheduled job timed out"));
    expect(timedOut).toContain('"kind":"standings"');
    expect(timedOut).toContain('"timeLimitMs":50');
  });

  test("a job that stops as soon as it is out of time is still marked failed", async () => {
    const handlers = new Map<string, JobHandler>([
      [
        "standings",
        (_job, signal) =>
          new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve())),
      ],
    ]);
    await schedule(database.db, { kind: "standings", runAt: MONDAY_9AM, key: "standings:1" });

    await runDueJobs(database.db, handlers, minutesAfter(MONDAY_9AM, 1), logger, actionLog, {
      timeLimitMs: 50,
    });

    expect((await storedJobs()).map((job) => job.status)).toEqual(["failed"]);
    expect(logs.some((line) => line.includes("Scheduled job timed out"))).toBe(true);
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

    await runDueJobs(database.db, handlers, minutesAfter(MONDAY_9AM, 1), logger, actionLog);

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
        actionLog,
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

  test("ending a repeating job and queuing its next run happen together or not at all", async () => {
    await schedule(database.db, { kind: "standings", runAt: MONDAY_9AM, repeat: "weekly" });
    // Makes queuing next week's run fail after the status change, as a crash in between would.
    await database.db.execute(
      sql`ALTER TABLE scheduled_jobs ADD CONSTRAINT test_refuse_next_run CHECK (run_at < '2026-10-20')`,
    );

    try {
      const run = runDueJobs(
        database.db,
        new Map([["standings", recordingHandler([])]]),
        minutesAfter(MONDAY_9AM, 1),
        logger,
        actionLog,
      );
      await expect(run).rejects.toThrow();
    } finally {
      await database.db.execute(
        sql`ALTER TABLE scheduled_jobs DROP CONSTRAINT IF EXISTS test_refuse_next_run`,
      );
    }

    // Not "done" with no next run, which would end the weekly job for good.
    expect((await storedJobs()).map(({ key, status }) => ({ key, status }))).toEqual([
      { key: "standings:2026-10-19", status: "running" },
    ]);
  });

  test("a repeating job between 2:00 and 3:00 in Chicago is refused", async () => {
    // 2:30 CDT; on spring-forward day 2:00-2:59 does not exist, so later runs would drift.
    const monday230am = new Date("2026-10-19T07:30:00.000Z");

    await expect(
      schedule(database.db, { kind: "sync", runAt: monday230am, repeat: "daily" }),
    ).rejects.toThrow("2:00");
    expect(await schedule(database.db, { kind: "sync", runAt: monday230am, key: "sync:1" })).toBe(
      true,
    );
    expect((await storedJobs()).map(({ repeat }) => repeat)).toEqual([null]);
  });

  test("a job left running by a crash is marked failed, never rerun", async () => {
    const received: Job[] = [];
    await database.db.insert(scheduledJobs).values({
      kind: "standings",
      key: "standings:2026-10-19",
      runAt: MONDAY_9AM,
      status: "running",
    });

    await failInterruptedJobs(database.db, minutesAfter(MONDAY_9AM, 1), logger);
    await runDueJobs(
      database.db,
      new Map([["standings", recordingHandler(received)]]),
      minutesAfter(MONDAY_9AM, 2),
      logger,
      actionLog,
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
      actionLog,
    );
    await started;
    await scheduler.stop();

    expect(received.map((job) => job.kind)).toEqual(["standings"]);
    expect((await storedJobs()).map(({ key, status }) => ({ key, status }))).toEqual([
      { key: "standings:interrupted", status: "failed" },
      { key: "standings:due", status: "done" },
    ]);
  });

  test("stop tells the running job to stop and starts no more jobs", async () => {
    const received: Job[] = [];
    let jobStarted = () => {};
    const started = new Promise<void>((resolve) => {
      jobStarted = resolve;
    });
    const handlers = new Map<string, JobHandler>([
      [
        "sync",
        (_job, signal) => {
          jobStarted();
          return new Promise<void>((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason)),
          );
        },
      ],
      ["bulletin", recordingHandler(received)],
    ]);
    const now = new Date();
    await schedule(database.db, { kind: "sync", runAt: minutesAfter(now, -2), key: "sync:1" });
    await schedule(database.db, {
      kind: "bulletin",
      runAt: minutesAfter(now, -1),
      key: "bulletin:1",
    });

    const scheduler = await startScheduler(database.db, handlers, logger, actionLog);
    await started;
    const outcome = await Promise.race([
      scheduler.stop().then(() => "stopped"),
      Bun.sleep(1000).then(() => "still waiting"),
    ]);

    expect(outcome).toBe("stopped");
    expect(received).toEqual([]);
    expect((await storedJobs()).map((job) => [job.kind, job.status])).toEqual([
      ["sync", "failed"],
      ["bulletin", "pending"],
    ]);
  });

  test("a job scheduled in a transaction that rolls back is not added", async () => {
    let added: boolean | undefined;
    await database.db
      .transaction(async (tx) => {
        added = await schedule(tx, {
          kind: "announcement",
          runAt: MONDAY_9AM,
          key: "announcement:7",
        });
        tx.rollback();
      })
      .catch(() => {});

    expect(added).toBe(true);
    expect(await storedJobs()).toEqual([]);
  });

  test("unschedule removes a job that has not run, so its key can be used again", async () => {
    await schedule(database.db, { kind: "announcement", runAt: MONDAY_9AM, key: "announcement:9" });

    expect(await unschedule(database.db, "announcement:9")).toBe(true);
    const again = await schedule(database.db, {
      kind: "announcement",
      runAt: minutesAfter(MONDAY_9AM, 30),
      key: "announcement:9",
    });

    expect(again).toBe(true);
    expect((await storedJobs()).map(({ runAt, status }) => ({ runAt, status }))).toEqual([
      { runAt: minutesAfter(MONDAY_9AM, 30), status: "pending" },
    ]);
  });

  test("unschedule leaves a running job alone", async () => {
    await schedule(database.db, { kind: "announcement", runAt: MONDAY_9AM, key: "announcement:8" });
    await database.db.update(scheduledJobs).set({ status: "running" });

    expect(await unschedule(database.db, "announcement:8")).toBe(false);

    expect((await storedJobs()).map((job) => job.status)).toEqual(["running"]);
  });

  test("findJobs gives the status and time of each job with one of the keys", async () => {
    await schedule(database.db, { kind: "announcement", runAt: MONDAY_9AM, key: "announcement:1" });
    await schedule(database.db, { kind: "announcement", runAt: MONDAY_9AM, key: "announcement:2" });
    await database.db
      .update(scheduledJobs)
      .set({ status: "missed" })
      .where(sql`${scheduledJobs.key} = 'announcement:2'`);

    const found = await findJobs(database.db, ["announcement:2", "announcement:1", "nope"]);

    expect(found.sort((a, b) => a.key.localeCompare(b.key))).toEqual([
      { key: "announcement:1", status: "pending", runAt: MONDAY_9AM },
      { key: "announcement:2", status: "missed", runAt: MONDAY_9AM },
    ]);
    expect(await findJobs(database.db, [])).toEqual([]);
  });
});

describe("isTooLate", () => {
  test("a job 15 minutes late is too late to run, and one a millisecond less is not", () => {
    expect(isTooLate(MONDAY_9AM, minutesAfter(MONDAY_9AM, 15))).toBe(true);
    expect(isTooLate(new Date(MONDAY_9AM.getTime() + 1), minutesAfter(MONDAY_9AM, 15))).toBe(false);
  });
});

describe("nextChicagoTime", () => {
  test("gives today's time when it is still ahead", () => {
    // 3:30 in Chicago.
    expect(nextChicagoTime(new Date("2026-10-19T08:30:00.000Z"), 4)).toEqual(
      new Date("2026-10-19T09:00:00.000Z"),
    );
  });

  test("gives tomorrow's time when called exactly at it", () => {
    expect(nextChicagoTime(new Date("2026-10-19T09:00:00.000Z"), 4)).toEqual(
      new Date("2026-10-20T09:00:00.000Z"),
    );
  });

  test("gives 4:00 in Chicago on the day clocks spring forward", () => {
    // Midnight CST on 2027-03-14; 4:00 that day is CDT.
    expect(nextChicagoTime(new Date("2027-03-14T06:00:00.000Z"), 4)).toEqual(
      new Date("2027-03-14T09:00:00.000Z"),
    );
  });

  test("gives 4:00 in Chicago on the day clocks fall back", () => {
    // Midnight CDT on 2026-11-01; 4:00 that day is CST.
    expect(nextChicagoTime(new Date("2026-11-01T05:00:00.000Z"), 4)).toEqual(
      new Date("2026-11-01T10:00:00.000Z"),
    );
  });
});

describe("parseChicagoDateTime", () => {
  test("reads a winter time as Central Standard Time", () => {
    expect(parseChicagoDateTime("2027-01-15 18:00")).toEqual({
      instant: new Date("2027-01-16T00:00:00.000Z"),
    });
  });

  test("reads a summer time as Central Daylight Time", () => {
    expect(parseChicagoDateTime("2027-07-04 09:30")).toEqual({
      instant: new Date("2027-07-04T14:30:00.000Z"),
    });
  });

  test("allows spaces around the text", () => {
    expect(parseChicagoDateTime(" 2027-01-15 18:00 ")).toEqual({
      instant: new Date("2027-01-16T00:00:00.000Z"),
    });
  });

  test.each([
    "2027-01-15 6pm",
    "01/15/2027 18:00",
    "2027-02-30 10:00",
    "2027-01-15 24:00",
    "2027-01-15 18:60",
    "",
  ])("refuses %p", (text) => {
    expect(parseChicagoDateTime(text)).toEqual({ error: "invalid" });
  });

  test("says when a time is skipped by the spring-forward change", () => {
    // Clocks spring forward from 2:00 to 3:00 that night, so 2:30 never happens.
    expect(parseChicagoDateTime("2027-03-14 02:30")).toEqual({ error: "skipped" });
  });
});

describe("formatChicago", () => {
  test("shows an instant as the date and time in Chicago", () => {
    expect(formatChicago(new Date("2027-01-16T00:00:00.000Z"))).toBe("2027-01-15 18:00");
    expect(formatChicago(new Date("2027-07-04T14:30:59.000Z"))).toBe("2027-07-04 09:30");
  });
});
