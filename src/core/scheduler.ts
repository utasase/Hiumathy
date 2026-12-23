import type { Client } from "discord.js";
import { and, asc, eq, gt, inArray, lte, ne, type SQL, sql } from "drizzle-orm";

import { postAction, recordAction } from "./action_logger.ts";
import type { Database, Transaction } from "./db.ts";
import { errorType, type Logger } from "./logger.ts";
import { type JobDetails, type JobRepeat, type JobStatus, scheduledJobs } from "./schema.ts";

const MINUTE_MS = 60_000;
const MAX_LATENESS_MS = 15 * MINUTE_MS;
const POLL_INTERVAL_MS = MINUTE_MS / 2;
// Jobs run one at a time, so a handler that never finishes would hold up every later job.
const JOB_TIME_LIMIT_MS = 2 * MINUTE_MS;

const TIME_ZONE = "America/Chicago";
const REPEAT_DAYS: Readonly<Record<JobRepeat, number>> = { daily: 1, weekly: 7 };

const MISSED_ACTION = "scheduler.missed";

// Discord shows `<t:seconds:f>` as a date and time in each reader's own time zone.
function discordTimestamp(instant: Date): string {
  return `<t:${Math.floor(instant.getTime() / 1000)}:f>`;
}

// Where missed jobs are reported: the action log table, then the officers' channel.
export interface ActionLogDestination {
  readonly client: Client;
  readonly channelId: string;
}

export interface Job {
  readonly kind: string;
  readonly runAt: Date;
  readonly details?: JobDetails;
}

// `key` names what makes the job unique, e.g. `announcement:42`, so adding it twice keeps one.
export interface OneOffJob extends Job {
  readonly key: string;
  readonly repeat?: never;
  readonly series?: never;
}

// Each run is keyed `<series>:<Chicago date>`. `series` defaults to the kind, so name it when one
// kind has several series, e.g. `meeting-reminder:group-7`.
export interface RepeatingJob extends Job {
  readonly repeat: JobRepeat;
  readonly series?: string;
  readonly key?: never;
}

export type NewJob = OneOffJob | RepeatingJob;

// `signal` aborts when the job runs out of time or the bot is shutting down: pass it to fetch and
// Discord calls so they stop.
// Every stored job has details, `{}` if none were given.
export type JobHandler = (job: Required<Job>, signal: AbortSignal) => Promise<void>;

export type HandlersByKind = ReadonlyMap<string, JobHandler>;

export interface SchedulerHandle {
  stop(): Promise<void>;
}

type StoredJob = typeof scheduledJobs.$inferSelect;

interface WallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const chicagoFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function toChicago(instant: Date): WallClock {
  const parts: Record<string, number> = {};
  for (const part of chicagoFormatter.formatToParts(instant)) {
    if (part.type !== "literal") {
      parts[part.type] = Number(part.value);
    }
  }
  return {
    year: parts.year ?? 0,
    month: parts.month ?? 0,
    day: parts.day ?? 0,
    hour: parts.hour ?? 0,
    minute: parts.minute ?? 0,
    second: parts.second ?? 0,
  };
}

function wallClockAsUtc(wall: WallClock): number {
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
}

function fromChicago(wall: WallClock): Date {
  const target = wallClockAsUtc(wall);
  let guess = target;
  // Two passes settle the UTC offset even when the guess lands across a daylight-saving change.
  for (let pass = 0; pass < 2; pass++) {
    guess -= wallClockAsUtc(toChicago(new Date(guess))) - target;
  }
  return new Date(guess);
}

const pad = (n: number): string => String(n).padStart(2, "0");

export function chicagoDate(instant: Date): string {
  const { year, month, day } = toChicago(instant);
  return `${year}-${pad(month)}-${pad(day)}`;
}

function addChicagoDays(instant: Date, days: number): Date {
  const wall = toChicago(instant);
  return fromChicago({ ...wall, day: wall.day + days });
}

export type ChicagoTimeInput =
  { readonly instant: Date } | { readonly error: "invalid" | "skipped" };

// Reads `YYYY-MM-DD HH:MM` as a time in Chicago. `skipped` is a real date and time that never
// happens because clocks spring forward; `invalid` is any other text or a date that does not exist.
export function parseChicagoDateTime(text: string): ChicagoTimeInput {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(text.trim());
  if (!match) {
    return { error: "invalid" };
  }
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const wall = { year, month, day, hour, minute, second: 0 };
  const calendar = new Date(wallClockAsUtc(wall));
  const exists =
    calendar.getUTCFullYear() === year &&
    calendar.getUTCMonth() === month - 1 &&
    calendar.getUTCDate() === day &&
    calendar.getUTCHours() === hour &&
    calendar.getUTCMinutes() === minute;
  if (!exists) {
    return { error: "invalid" };
  }
  const instant = fromChicago(wall);
  const back = toChicago(instant);
  return back.hour === hour && back.minute === minute ? { instant } : { error: "skipped" };
}

// The date and time in Chicago as `YYYY-MM-DD HH:MM`, the form parseChicagoDateTime reads.
export function formatChicago(instant: Date): string {
  const { hour, minute } = toChicago(instant);
  return `${chicagoDate(instant)} ${pad(hour)}:${pad(minute)}`;
}

// The first time after `after` that the clock in Chicago reads `hour`:00.
export function nextChicagoTime(after: Date, hour: number): Date {
  const today = fromChicago({ ...toChicago(after), hour, minute: 0, second: 0 });
  return today > after ? today : addChicagoDays(today, 1);
}

// Returns false if a job with the same key already exists. Pass a transaction to add the job
// together with the change that needs it.
export async function schedule(db: Database | Transaction, job: NewJob): Promise<boolean> {
  // On spring-forward day 2:00-2:59 does not exist, so every later run would land an hour early.
  if (job.repeat && toChicago(job.runAt).hour === 2) {
    throw new Error("Repeating jobs cannot run between 2:00 and 3:00 in Chicago");
  }
  return insertJob(db, job);
}

// Deletes the job with this key unless it is running, so the key can be scheduled again. A job
// that already ran loses only its record.
// Returns whether a job was deleted.
export async function unschedule(db: Database | Transaction, key: string): Promise<boolean> {
  const deleted = await db
    .delete(scheduledJobs)
    .where(and(eq(scheduledJobs.key, key), ne(scheduledJobs.status, "running")))
    .returning({ id: scheduledJobs.id });
  return deleted.length > 0;
}

export interface FoundJob {
  readonly key: string;
  readonly status: JobStatus;
  readonly runAt: Date;
}

// The jobs with these keys, in no set order. Keys with no job are left out.
export async function findJobs(db: Database, keys: readonly string[]): Promise<FoundJob[]> {
  if (keys.length === 0) {
    return [];
  }
  return db
    .select({ key: scheduledJobs.key, status: scheduledJobs.status, runAt: scheduledJobs.runAt })
    .from(scheduledJobs)
    .where(inArray(scheduledJobs.key, [...keys]));
}

async function insertJob(db: Database | Transaction, job: NewJob): Promise<boolean> {
  const series = job.repeat ? (job.series ?? job.kind) : null;
  const inserted = await db
    .insert(scheduledJobs)
    .values({
      kind: job.kind,
      key: job.repeat ? `${series}:${chicagoDate(job.runAt)}` : job.key,
      series,
      runAt: job.runAt,
      details: job.details ?? {},
      repeat: job.repeat ?? null,
    })
    .onConflictDoNothing({ target: scheduledJobs.key })
    .returning({ id: scheduledJobs.id });
  return inserted.length === 1;
}

async function scheduleNextRun(tx: Transaction, job: StoredJob, now: Date): Promise<void> {
  if (!job.repeat) {
    return;
  }
  let runAt = addChicagoDays(job.runAt, REPEAT_DAYS[job.repeat]);
  while (runAt <= now) {
    runAt = addChicagoDays(runAt, REPEAT_DAYS[job.repeat]);
  }
  await insertJob(tx, {
    kind: job.kind,
    series: job.series ?? job.kind,
    runAt,
    details: job.details,
    repeat: job.repeat,
  });
}

// Sets the final status and queues each repeating job's next run in one transaction,
// so a crash in between cannot end a repeating job for good.
async function endJobs(
  db: Database,
  where: SQL,
  status: "done" | "failed" | "missed",
  now: Date,
  alsoInTransaction?: (tx: Transaction, ended: StoredJob[]) => Promise<void>,
): Promise<StoredJob[]> {
  return db.transaction(async (tx) => {
    const ended = await tx.update(scheduledJobs).set({ status }).where(where).returning();
    for (const job of ended) {
      await scheduleNextRun(tx, job, now);
    }
    await alsoInTransaction?.(tx, ended);
    return ended;
  });
}

function jobMeta(job: StoredJob): Record<string, unknown> {
  return { id: job.id, kind: job.kind, runAt: job.runAt.toISOString() };
}

async function claimNextDueJob(db: Database, now: Date): Promise<StoredJob | undefined> {
  const due = db
    .select({ id: scheduledJobs.id })
    .from(scheduledJobs)
    .where(
      and(
        eq(scheduledJobs.status, "pending"),
        lte(scheduledJobs.runAt, now),
        gt(scheduledJobs.runAt, missedCutoff(now)),
      ),
    )
    .orderBy(asc(scheduledJobs.runAt), asc(scheduledJobs.id))
    .limit(1)
    .for("update", { skipLocked: true });
  const [claimed] = await db
    .update(scheduledJobs)
    .set({ status: "running" })
    .where(and(inArray(scheduledJobs.id, due), eq(scheduledJobs.status, "pending")))
    .returning();
  return claimed;
}

function missedCutoff(now: Date): Date {
  return new Date(now.getTime() - MAX_LATENESS_MS);
}

// A pending job this late is marked missed instead of run.
export function isTooLate(runAt: Date, now: Date): boolean {
  return runAt <= missedCutoff(now);
}

async function markMissedJobs(
  db: Database,
  now: Date,
  logger: Logger,
  actionLog: ActionLogDestination,
): Promise<void> {
  const missed = await endJobs(
    db,
    sql`${eq(scheduledJobs.status, "pending")} AND ${lte(scheduledJobs.runAt, missedCutoff(now))}`,
    "missed",
    now,
    async (tx, ended) => {
      for (const job of ended) {
        // The scheduler starts once Discord is ready. Throwing rolls back, so a later run retries.
        const botId = actionLog.client.user?.id;
        if (!botId) {
          throw new Error("Discord client is not ready");
        }
        await recordAction(tx, { actorId: botId, action: MISSED_ACTION, targetId: job.key });
      }
    },
  );
  for (const job of missed) {
    logger.warn("Missed scheduled job", jobMeta(job));
    // Details are left out: they can hold personal data.
    const content = `Missed scheduled job \`${job.kind}\` (${job.key}), due ${discordTimestamp(job.runAt)}.`;
    try {
      await postAction(actionLog.client, actionLog.channelId, { content });
    } catch (err) {
      logger.warn("Could not post a missed job to the action log", {
        ...jobMeta(job),
        error: errorType(err),
      });
    }
  }
}

export interface RunOptions {
  readonly timeLimitMs?: number;
  // Aborts when the bot is shutting down.
  readonly stopping?: AbortSignal;
}

async function runJob(
  db: Database,
  handlers: HandlersByKind,
  job: StoredJob,
  now: Date,
  logger: Logger,
  { timeLimitMs = JOB_TIME_LIMIT_MS, stopping }: RunOptions,
): Promise<void> {
  let status: "done" | "failed" = "failed";
  const handler = handlers.get(job.kind);
  if (!handler) {
    logger.error("No handler for scheduled job", jobMeta(job));
  } else {
    const outOfTime = AbortSignal.timeout(timeLimitMs);
    // On shutdown, only ask the job to stop: one that finishes anyway is still done.
    const signal = stopping ? AbortSignal.any([outOfTime, stopping]) : outOfTime;
    const timedOut = new Promise<never>((_resolve, reject) => {
      outOfTime.addEventListener("abort", () => reject(outOfTime.reason), { once: true });
    });
    try {
      await Promise.race([
        handler({ kind: job.kind, runAt: job.runAt, details: job.details }, signal),
        timedOut,
      ]);
      // A handler can finish the moment its time runs out; it still ran out of time.
      status = outOfTime.aborted ? "failed" : "done";
    } catch (err) {
      if (!outOfTime.aborted) {
        logger.error("Scheduled job failed", { ...jobMeta(job), error: errorType(err) });
      }
    }
    if (outOfTime.aborted) {
      logger.error("Scheduled job timed out", { ...jobMeta(job), timeLimitMs });
    }
  }
  // Outside the try: if recording fails, the job stays running and is never blamed or rerun.
  await endJobs(db, eq(scheduledJobs.id, job.id), status, now);
}

export async function runDueJobs(
  db: Database,
  handlers: HandlersByKind,
  now: Date,
  logger: Logger,
  actionLog: ActionLogDestination,
  options: RunOptions = {},
): Promise<void> {
  await markMissedJobs(db, now, logger, actionLog);

  while (!options.stopping?.aborted) {
    const job = await claimNextDueJob(db, now);
    if (!job) {
      return;
    }
    await runJob(db, handlers, job, now, logger, options);
  }
}

export async function failInterruptedJobs(db: Database, now: Date, logger: Logger): Promise<void> {
  const interrupted = await endJobs(db, eq(scheduledJobs.status, "running"), "failed", now);
  for (const job of interrupted) {
    logger.warn("Scheduled job was interrupted by a restart", jobMeta(job));
  }
}

export async function startScheduler(
  db: Database,
  handlers: HandlersByKind,
  logger: Logger,
  actionLog: ActionLogDestination,
): Promise<SchedulerHandle> {
  await failInterruptedJobs(db, new Date(), logger);

  const stopping = new AbortController();
  let inFlight: Promise<void> | undefined;
  const tick = (): void => {
    if (inFlight) {
      return;
    }
    inFlight = runDueJobs(db, handlers, new Date(), logger, actionLog, {
      stopping: stopping.signal,
    })
      .catch((err: unknown) => {
        logger.error("Scheduler run failed", { error: errorType(err) });
      })
      .finally(() => {
        inFlight = undefined;
      });
  };

  const timer = setInterval(tick, POLL_INTERVAL_MS);
  tick();

  return {
    async stop() {
      clearInterval(timer);
      stopping.abort();
      await inFlight;
    },
  };
}
