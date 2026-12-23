// Deletes personal data past the limits in #45. Each table that holds personal data adds its
// limit here when it is created.

import { and, eq, gt, inArray, isNotNull, lt, lte, max, notInArray, sql } from "drizzle-orm";

import { ANNOUNCEMENT_APPROVE_ACTION, count, postAction, recordAction } from "./action_logger.ts";
import type { Database } from "./db.ts";
import type { BotContext, ModuleSetup } from "./module.ts";
import { chicagoDate, nextChicagoTime, schedule } from "./scheduler.ts";
import {
  actionLog,
  codeEmailsToAddress,
  draftedAnnouncements,
  paidMembers,
  registrationDays,
  registryLinks,
  verificationCodes,
} from "./schema.ts";

export const DATA_CLEANUP_JOB = "data-cleanup";
const CLEANUP_HOUR = 4;
const CLEANUP_ACTION = "cleanup.run";

export interface DeletedCounts {
  readonly publishedDrafts: number;
  readonly actionLogEntries: number;
  readonly unpublishedDrafts: number;
  readonly paidMemberRows: number;
  readonly expiredCodes: number;
  readonly registrationDays: number;
  readonly addressDays: number;
  readonly registryLinks: number;
}

// Last school year's label, e.g. `2025-26` on any day from 2026-08-01 to 2027-07-31 in Chicago.
// Older paid-member lists are deleted; last year's stays for the renewal grace period (#23).
function lastSchoolYear(now: Date): string {
  const today = chicagoDate(now);
  const year = Number(today.slice(0, 4));
  const start = Number(today.slice(5, 7)) >= 8 ? year - 1 : year - 2;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

function monthsBefore(now: Date, months: number): Date {
  const cutoff = new Date(now);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
  // A day the earlier month lacks (Mar 31 to "Feb 31", Feb 29 to "Feb 29" a year back) rolls
  // into the next month; step back to that month's last day so nothing is deleted early.
  if (cutoff.getUTCDate() !== now.getUTCDate()) {
    cutoff.setUTCDate(0);
  }
  return cutoff;
}

// `botId` is recorded as the actor of the run's own action log entry, saved with the deletes.
export async function deleteExpiredData(
  db: Database,
  now: Date,
  botId: string,
): Promise<DeletedCounts> {
  const cutoff = monthsBefore(now, 12);
  const monthCutoff = monthsBefore(now, 1);
  return db.transaction(async (tx) => {
    // Drafts have no publish time of their own: it is their latest approval. A draft re-approved
    // after an edit counts from the newest one.
    const publishedBeforeCutoff = tx
      .select({ draftId: actionLog.targetId })
      .from(actionLog)
      .where(eq(actionLog.action, ANNOUNCEMENT_APPROVE_ACTION))
      .groupBy(actionLog.targetId)
      .having(lte(max(actionLog.createdAt), cutoff));
    // Both draft deletes come before the action log delete, which removes the approvals they
    // are judged by.
    const drafts = await tx
      .delete(draftedAnnouncements)
      .where(
        and(
          eq(draftedAnnouncements.status, "published"),
          inArray(sql`${draftedAnnouncements.id}::text`, publishedBeforeCutoff),
        ),
      )
      .returning({ id: draftedAnnouncements.id });
    // A pending draft was never published or was edited after publishing; its newest activity
    // is its creation or its latest approval. `publishing` drafts are reset at startup instead.
    const approvedSinceMonthCutoff = tx
      .select({ draftId: actionLog.targetId })
      .from(actionLog)
      .where(
        and(
          eq(actionLog.action, ANNOUNCEMENT_APPROVE_ACTION),
          gt(actionLog.createdAt, monthCutoff),
        ),
      );
    const unpublished = await tx
      .delete(draftedAnnouncements)
      .where(
        and(
          eq(draftedAnnouncements.status, "pending"),
          lte(draftedAnnouncements.createdAt, monthCutoff),
          notInArray(sql`${draftedAnnouncements.id}::text`, approvedSinceMonthCutoff),
        ),
      )
      .returning({ id: draftedAnnouncements.id });
    const entries = await tx
      .delete(actionLog)
      .where(lte(actionLog.createdAt, cutoff))
      .returning({ id: actionLog.id });
    // School-year labels have a fixed width, so they sort in year order.
    const members = await tx
      .delete(paidMembers)
      .where(lt(paidMembers.schoolYear, lastSchoolYear(now)))
      .returning({ id: paidMembers.id });
    // Used codes are deleted when used, so only expired ones are left.
    const codes = await tx
      .delete(verificationCodes)
      .where(lte(verificationCodes.expiresAt, now))
      .returning({ discordUserId: verificationCodes.discordUserId });
    // The daily code limit and help requests only look at today.
    const days = await tx
      .delete(registrationDays)
      .where(lt(registrationDays.day, chicagoDate(now)))
      .returning({ discordUserId: registrationDays.discordUserId });
    const addressDays = await tx
      .delete(codeEmailsToAddress)
      .where(lt(codeEmailsToAddress.day, chicagoDate(now)))
      .returning({ emailHash: codeEmailsToAddress.emailHash });
    // After the paid-member delete: lists are kept until a year after their school year ends,
    // so a link with no row left lapsed a year or more ago.
    const paidEmails = tx
      .select({ emailHash: paidMembers.emailHash })
      .from(paidMembers)
      .where(isNotNull(paidMembers.emailHash));
    const links = await tx
      .delete(registryLinks)
      .where(notInArray(registryLinks.emailHash, paidEmails))
      .returning({ discordUserId: registryLinks.discordUserId });
    await recordAction(tx, { actorId: botId, action: CLEANUP_ACTION, targetId: now.toISOString() });
    return {
      publishedDrafts: drafts.length,
      actionLogEntries: entries.length,
      unpublishedDrafts: unpublished.length,
      paidMemberRows: members.length,
      expiredCodes: codes.length,
      registrationDays: days.length,
      addressDays: addressDays.length,
      registryLinks: links.length,
    };
  });
}

function summarize(deleted: DeletedCounts): string {
  const parts = [
    `${count(deleted.publishedDrafts, "published announcement draft", "published announcement drafts")} older than 1 year`,
    `${count(deleted.actionLogEntries, "action log entry", "action log entries")} older than 1 year`,
    `${count(deleted.unpublishedDrafts, "unpublished announcement draft", "unpublished announcement drafts")} older than 1 month`,
    `${count(deleted.paidMemberRows, "paid-member row", "paid-member rows")} from before last school year`,
    count(deleted.expiredCodes, "expired one-time code", "expired one-time codes"),
    `${count(deleted.registrationDays, "registration day", "registration days")} from before today`,
    `${count(deleted.addressDays, "code email count per address", "code email counts per address")} from before today`,
    `${count(deleted.registryLinks, "registry link", "registry links")} with no paid-member row left`,
  ];
  const last = parts.pop();
  return `Data cleanup: deleted ${parts.join(", ")}, and ${last}.`;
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
        // Jobs start only once the client is ready, so the bot's user is known.
        if (!client.user) {
          throw new Error("Discord client is not ready");
        }
        const deleted = await deleteExpiredData(db, job.runAt, client.user.id);
        // The delete is already committed: if this post fails the data stays deleted and the
        // job is marked failed; the next run is tomorrow.
        await postAction(client, config.channels.actionLog, { content: summarize(deleted) });
      },
    },
  };
}
