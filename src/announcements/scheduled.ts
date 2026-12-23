import {
  ActionRowBuilder,
  type ButtonInteraction,
  EmbedBuilder,
  ModalBuilder,
  type ModalSubmitInteraction,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { and, eq } from "drizzle-orm";

import { ANNOUNCEMENT_APPROVE_ACTION, postAction, recordAction } from "../core/action_logger.ts";
import type { Database } from "../core/db.ts";
import { errorType, type Logger } from "../core/logger.ts";
import { formatChicago, parseChicagoDateTime, schedule, unschedule } from "../core/scheduler.ts";
import { draftedAnnouncements, type JobDetails } from "../core/schema.ts";

import {
  alreadyHandledReply,
  authorizeOfficer,
  byDraft,
  finishWith,
  openReview,
  replyEphemeral,
  settleFollowUps,
  showStatus,
} from "./drafts.ts";

// #region Constants

export const SCHEDULE_BUTTON_PREFIX = "announcement:schedule:";
export const SCHEDULE_MODAL_PREFIX = "announcement:schedule-at:";
export const SCHEDULED_POST_JOB = "announcement.post";

const WHEN_INPUT_ID = "when";
const TIME_EXAMPLE = "2027-01-15 18:00";
// About 6 months; it also keeps a scheduled draft well inside the data cleanup's year.
const MAX_AHEAD_MS = 183 * 24 * 60 * 60_000;

// One scheduled post per draft at a time, so a restart can never add it twice.
export const scheduledPostKey = (draftRowId: number): string => `announcement:${draftRowId}`;

// #endregion

// #region Types

interface ScheduleContext {
  readonly officerRoleId: string;
  readonly bulletinChannelId: string;
  readonly actionLogChannelId: string;
  readonly db: Database;
  readonly logger: Logger;
}

interface PostDetails {
  readonly draftMessageId: string;
  // When the officer approved it: an edit after this means the approved text changed.
  readonly approvedAt: number;
}

// #endregion

// #region Helpers

function timeProblem(text: string, now: number): Date | string {
  const parsed = parseChicagoDateTime(text);
  if ("error" in parsed) {
    return parsed.error === "skipped"
      ? "That time doesn't exist in Central time because of the daylight-saving change."
      : `Type the time as YYYY-MM-DD HH:MM in Central time, like ${TIME_EXAMPLE}.`;
  }
  const at = parsed.instant.getTime();
  if (at <= now) return "Pick a time in the future.";
  if (at > now + MAX_AHEAD_MS) return "Pick a time within the next 6 months.";
  return parsed.instant;
}

// #endregion

// #region Handlers

export async function handleScheduleButton(
  interaction: ButtonInteraction,
  officerRoleId: string,
): Promise<void> {
  const ids = await authorizeOfficer(interaction, SCHEDULE_BUTTON_PREFIX, officerRoleId, 2);
  if (!ids) return;

  const [draftMessageId, botReplyId] = ids;
  const when = new TextInputBuilder()
    .setCustomId(WHEN_INPUT_ID)
    .setLabel("Date and time (Central time)")
    .setPlaceholder(TIME_EXAMPLE)
    .setStyle(TextInputStyle.Short)
    .setRequired(true);
  const modal = new ModalBuilder()
    .setCustomId(`${SCHEDULE_MODAL_PREFIX}${draftMessageId}:${botReplyId}`)
    .setTitle("Post at a set time")
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(when));

  await interaction.showModal(modal);
}

export async function handleScheduleSubmit(
  interaction: ModalSubmitInteraction,
  { officerRoleId, bulletinChannelId, actionLogChannelId, db, logger }: ScheduleContext,
): Promise<void> {
  const ids = await authorizeOfficer(interaction, SCHEDULE_MODAL_PREFIX, officerRoleId, 2);
  if (!ids) return;

  const [draftMessageId, botReplyId] = ids;

  const runAt = timeProblem(interaction.fields.getTextInputValue(WHEN_INPUT_ID), Date.now());
  if (typeof runAt === "string") {
    await replyEphemeral(interaction, { content: runAt });
    return;
  }

  const finish = finishWith(interaction);
  try {
    const opened = await openReview(interaction, db, draftMessageId);
    if (!opened) return;
    const { review, messages, reviewStartedAt } = opened;

    // The approval, its log entry and the job commit together, so none exists without the others.
    // The review checked edits only up to when it started, so a later edit withdraws the approval.
    const approvedAt = reviewStartedAt;
    const draft = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(draftedAnnouncements)
        .set({ status: "scheduled", botMessageId: botReplyId })
        .where(and(byDraft(draftMessageId), eq(draftedAnnouncements.status, "pending")))
        .returning();
      if (!claimed) return undefined;

      await recordAction(tx, {
        actorId: interaction.user.id,
        action: ANNOUNCEMENT_APPROVE_ACTION,
        targetId: String(claimed.id),
      });
      const key = scheduledPostKey(claimed.id);
      // Clears the record of an earlier scheduled post of this draft, so the key is free.
      await unschedule(tx, key);
      const details: JobDetails = { draftMessageId, approvedAt } satisfies PostDetails;
      if (!(await schedule(tx, { kind: SCHEDULED_POST_JOB, key, runAt, details }))) {
        throw new Error("A scheduled post for this draft is already running");
      }
      return claimed;
    });

    if (!draft) {
      await finish(await alreadyHandledReply(db, review.current.id));
      return;
    }

    // A draft published before keeps its channel: the post updates that announcement.
    const targetChannelId = draft.targetChannelId ?? bulletinChannelId;
    const postsAt = formatChicago(runAt);
    await settleFollowUps(logger, "Scheduled, but a follow-up step failed", [
      postAction(interaction.client, actionLogChannelId, {
        embeds: [
          new EmbedBuilder()
            .setColor(0x3498db)
            .setTitle("🕒 Announcement Scheduled")
            .setDescription(
              `<@${draft.authorId}>’s message was approved by <@${interaction.user.id}>.`,
            )
            .addFields(
              { name: "Channel", value: `<#${targetChannelId}>`, inline: true },
              { name: "Posts At", value: `${postsAt} Central time`, inline: true },
            )
            .setTimestamp(),
        ],
      }),
      showStatus(messages, botReplyId, {
        state: "scheduled",
        draftId: draftMessageId,
        authorId: draft.authorId,
        approverId: interaction.user.id,
        targetChannelId,
        postsAt,
      }),
    ]);

    await finish(`Announcement scheduled for ${postsAt} Central time in <#${targetChannelId}>.`);
  } catch (error) {
    logger.error("Failed to schedule announcement", { error: errorType(error) });
    await finish("Failed to schedule. Nothing was changed; try again.");
  }
}

// #endregion
