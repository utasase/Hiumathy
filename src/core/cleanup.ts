// Deletes personal data past the limits in #45. Each table that holds personal data adds its
// limit here when it is created.

import { lte } from "drizzle-orm";

import { logAction } from "./action_logger.ts";
import type { Database } from "./db.ts";
import type { BotContext, ModuleSetup } from "./module.ts";
import { nextChicagoTime, schedule } from "./scheduler.ts";
import { loggedAnnouncements } from "./schema.ts";

export const DATA_CLEANUP_JOB = "data-cleanup";
const CLEANUP_HOUR = 4;

export interface DeletedCounts {
  readonly announcementApprovals: number;
}

function yearBefore(now: Date): Date {
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
  // Feb 29 has no match a year earlier and rolls to Mar 1; step back to Feb 28 so nothing is
  // deleted a day early.
  if (cutoff.getUTCMonth() !== now.getUTCMonth()) {
    cutoff.setUTCDate(0);
  }
  return cutoff;
}

export async function deleteExpiredData(db: Database, now: Date): Promise<DeletedCounts> {
  // Approval records are part of the action log, which is kept for 1 year.
  const approvals = await db
    .delete(loggedAnnouncements)
    .where(lte(loggedAnnouncements.createdAt, yearBefore(now)))
    .returning({ id: loggedAnnouncements.id });
  return { announcementApprovals: approvals.length };
}

function summarize(deleted: DeletedCounts): string {
  const count = deleted.announcementApprovals;
  const records = count === 1 ? "record" : "records";
  return `Data cleanup: deleted ${count} announcement approval ${records} older than 1 year.`;
}

// Runs on every startup, whichever modules are enabled. The daily run is keyed by its date, so
// one already queued is kept.
export async function dataCleanupSetup(
  { client, config, db }: BotContext,
  now: Date = new Date(),
): Promise<ModuleSetup> {
  await schedule(db, {
    kind: DATA_CLEANUP_JOB,
    runAt: nextChicagoTime(now, CLEANUP_HOUR),
    repeat: "daily",
  });
  return {
    jobs: {
      [DATA_CLEANUP_JOB]: async (job) => {
        const deleted = await deleteExpiredData(db, job.runAt);
        // The delete is already committed: if this post fails the data stays deleted and the
        // job is marked failed; the next run is tomorrow.
        await logAction(client, config.channels, summarize(deleted));
      },
    },
  };
}
