// Deletes personal data past the limits in #45. Each table that holds personal data adds its
// limit here when it is created.

import { and, eq, inArray, lte, max, sql } from "drizzle-orm";

import { postAction } from "./action_logger.ts";
import type { Database } from "./db.ts";
import type { BotContext, ModuleSetup } from "./module.ts";
import { nextChicagoTime, schedule } from "./scheduler.ts";
import { actionLog, draftedAnnouncements } from "./schema.ts";

export const DATA_CLEANUP_JOB = "data-cleanup";
const CLEANUP_HOUR = 4;
// Written by the announcements module each time a draft is published; core can't import it.
const ANNOUNCEMENT_APPROVE = "announcement.approve";

export interface DeletedCounts {
  readonly publishedDrafts: number;
  readonly actionLogEntries: number;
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
  const cutoff = yearBefore(now);
  return db.transaction(async (tx) => {
    // Drafts have no publish time of their own: it is their latest approval. A draft re-approved
    // after an edit counts from the newest one.
    const publishedBeforeCutoff = tx
      .select({ draftId: actionLog.targetId })
      .from(actionLog)
      .where(eq(actionLog.action, ANNOUNCEMENT_APPROVE))
      .groupBy(actionLog.targetId)
      .having(lte(max(actionLog.createdAt), cutoff));
    // Before the action log delete below, which removes the approvals drafts are judged by.
    const drafts = await tx
      .delete(draftedAnnouncements)
      .where(
        and(
          eq(draftedAnnouncements.status, "published"),
          inArray(sql`${draftedAnnouncements.id}::text`, publishedBeforeCutoff),
        ),
      )
      .returning({ id: draftedAnnouncements.id });
    const entries = await tx
      .delete(actionLog)
      .where(lte(actionLog.createdAt, cutoff))
      .returning({ id: actionLog.id });
    return { publishedDrafts: drafts.length, actionLogEntries: entries.length };
  });
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function summarize(deleted: DeletedCounts): string {
  const drafts = count(
    deleted.publishedDrafts,
    "published announcement draft",
    "published announcement drafts",
  );
  const entries = count(deleted.actionLogEntries, "action log entry", "action log entries");
  return `Data cleanup: deleted ${drafts} and ${entries} older than 1 year.`;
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
        await postAction(client, config.channels.actionLog, { content: summarize(deleted) });
      },
    },
  };
}
