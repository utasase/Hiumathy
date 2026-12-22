import { and, asc, eq, gt, inArray, lte, type SQL, sql } from "drizzle-orm";

import type { Database } from "./db.ts";
import { errorType, type Logger } from "./logger.ts";
import { type JobDetails, scheduledJobs } from "./schema.ts";

const MINUTE_MS = 60_000;
const MAX_LATENESS_MS = 15 * MINUTE_MS;
const POLL_INTERVAL_MS = MINUTE_MS / 2;

export interface Job {
  readonly kind: string;
  readonly runAt: Date;
  readonly details?: JobDetails;
}

// `key` names what makes the job unique, e.g. `announcement:42`, so adding it twice keeps one.
export interface NewJob extends Job {
  readonly key: string;
}

// Every stored job has details, `{}` if none were given.
export type JobHandler = (job: Required<Job>) => Promise<void>;

export type HandlersByKind = ReadonlyMap<string, JobHandler>;

export interface SchedulerHandle {
  stop(): Promise<void>;
}

type StoredJob = typeof scheduledJobs.$inferSelect;

// Returns false if a job with the same key already exists
export async function schedule(db: Database, job: NewJob): Promise<boolean> {
  const inserted = await db
    .insert(scheduledJobs)
    .values({
      kind: job.kind,
      key: job.key,
      runAt: job.runAt,
      details: job.details ?? {},
    })
    .onConflictDoNothing({ target: scheduledJobs.key })
    .returning({ id: scheduledJobs.id });
  return inserted.length === 1;
}

async function endJobs(
  db: Database,
  where: SQL,
  status: "done" | "failed" | "missed",
): Promise<StoredJob[]> {
  return db.update(scheduledJobs).set({ status }).where(where).returning();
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

async function markMissedJobs(db: Database, now: Date, logger: Logger): Promise<void> {
  const missed = await endJobs(
    db,
    sql`${eq(scheduledJobs.status, "pending")} AND ${lte(scheduledJobs.runAt, missedCutoff(now))}`,
    "missed",
  );
  for (const job of missed) {
    // TODO(#17): post this to the action log once it exists.
    logger.warn("Missed scheduled job", jobMeta(job));
  }
}

async function runJob(
  db: Database,
  handlers: HandlersByKind,
  job: StoredJob,
  logger: Logger,
): Promise<void> {
  let status: "done" | "failed" = "failed";
  const handler = handlers.get(job.kind);
  if (!handler) {
    logger.error("No handler for scheduled job", jobMeta(job));
  } else {
    try {
      await handler({ kind: job.kind, runAt: job.runAt, details: job.details });
      status = "done";
    } catch (err) {
      logger.error("Scheduled job failed", { ...jobMeta(job), error: errorType(err) });
    }
  }
  // Outside the try: if recording fails, the job stays running and is never blamed or rerun.
  await endJobs(db, eq(scheduledJobs.id, job.id), status);
}

export async function runDueJobs(
  db: Database,
  handlers: HandlersByKind,
  now: Date,
  logger: Logger,
): Promise<void> {
  await markMissedJobs(db, now, logger);

  while (true) {
    const job = await claimNextDueJob(db, now);
    if (!job) {
      return;
    }
    await runJob(db, handlers, job, logger);
  }
}

export async function failInterruptedJobs(db: Database, logger: Logger): Promise<void> {
  const interrupted = await endJobs(db, eq(scheduledJobs.status, "running"), "failed");
  for (const job of interrupted) {
    logger.warn("Scheduled job was interrupted by a restart", jobMeta(job));
  }
}

export async function startScheduler(
  db: Database,
  handlers: HandlersByKind,
  logger: Logger,
): Promise<SchedulerHandle> {
  await failInterruptedJobs(db, logger);

  let inFlight: Promise<void> | undefined;
  const tick = (): void => {
    if (inFlight) {
      return;
    }
    inFlight = runDueJobs(db, handlers, new Date(), logger)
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
      await inFlight;
    },
  };
}
