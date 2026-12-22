// Deletes personal data past the limits in #45. Each table that holds personal data adds its
// limit here when it is created.

import { lte } from "drizzle-orm";

import type { Database } from "./db.ts";
import { type JobHandler, nextChicagoTime, schedule } from "./scheduler.ts";
import { loggedAnnouncements } from "./schema.ts";

export const DATA_CLEANUP_JOB = "data-cleanup";
const CLEANUP_HOUR = 4;

export interface DeletedCounts {
  readonly announcementApprovals: number;
}

function yearBefore(now: Date): Date {
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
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

export function createDataCleanupHandler(
  db: Database,
  postToActionLog: (message: string) => Promise<unknown>,
): JobHandler {
  return async (job) => {
    await postToActionLog(summarize(await deleteExpiredData(db, job.runAt)));
  };
}

// Safe on every startup: the run is keyed by its date, so one already queued is kept.
export async function scheduleDataCleanup(db: Database, now: Date): Promise<void> {
  await schedule(db, {
    kind: DATA_CLEANUP_JOB,
    runAt: nextChicagoTime(now, CLEANUP_HOUR),
    repeat: "daily",
  });
}
