import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type Client,
  EmbedBuilder,
  ModalBuilder,
  type ModalSubmitInteraction,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { and, eq, inArray } from "drizzle-orm";

import { ANNOUNCEMENT_APPROVE_ACTION, postAction, recordAction } from "../core/action_logger.ts";
import type { Database } from "../core/db.ts";
import { errorType, type Logger } from "../core/logger.ts";
import {
  findJobs,
  formatChicago,
  isTooLate,
  parseChicagoDateTime,
  schedule,
  unschedule,
} from "../core/scheduler.ts";
import { draftedAnnouncements, type JobDetails } from "../core/schema.ts";

import { buildStatusEmbed } from "./builders.ts";
import {
  alreadyHandledReply,
  authorizeOfficer,
  byDraft,
  type DraftRow,
  lastApproverId,
  MESSAGES,
  PostedButNotSavedError,
  publishDraft,
  replyEphemeral,
  restorePendingPrompt,
  reviewDraft,
  settleFollowUps,
} from "./drafts.ts";

// #region Constants

export const SCHEDULE_BUTTON_PREFIX = "announcement:schedule:";
export const SCHEDULE_MODAL_PREFIX = "announcement:schedule-at:";
export const SCHEDULED_POST_JOB = "announcement.post";

const WHEN_INPUT_ID = "when";
const TIME_EXAMPLE = "2027-01-15 18:00";
// About 6 months; it also keeps a scheduled draft well inside the data cleanup's year.
const MAX_AHEAD_MS = 183 * 24 * 60 * 60_000;
// The scheduler starts a little after startup recovery, so a post this close to being missed is
// treated as missed already, rather than left for the scheduler to drop without a word.
const RECOVERY_MARGIN_MS = 5 * 60_000;

// One scheduled post per draft at a time, so a restart can never add it twice.
export const scheduledPostKey = (draftRowId: number): string => `announcement:${draftRowId}`;

// #endregion

// #region Types

export interface ScheduleContext {
  readonly officerRoleId: string;
  readonly bulletinChannelId: string;
  readonly actionLogChannelId: string;
  readonly db: Database;
  readonly logger: Logger;
}

export interface ScheduledPostContext {
  readonly client: Client;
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

export interface StuckPost {
  readonly draft: DraftRow;
  readonly reason: "missed" | "interrupted" | "unsaved";
}

// #endregion

// #region Helpers

export function parsePostDetails(details: JobDetails): PostDetails | undefined {
  const { draftMessageId, approvedAt } = details;
  return typeof draftMessageId === "string" && typeof approvedAt === "number"
    ? { draftMessageId, approvedAt }
    : undefined;
}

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

export function buildScheduleRow(
  draftMessageId: string,
  botReplyId: string,
): ActionRowBuilder<ButtonBuilder> {
  const button = new ButtonBuilder()
    .setCustomId(`${SCHEDULE_BUTTON_PREFIX}${draftMessageId}:${botReplyId}`)
    .setLabel("Post at a set time")
    .setStyle(ButtonStyle.Secondary);

  return new ActionRowBuilder<ButtonBuilder>().addComponents(button);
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

  const reviewStartedAt = interaction.message?.createdTimestamp;
  if (!interaction.channel || reviewStartedAt === undefined) {
    await replyEphemeral(interaction, { content: MESSAGES.invalidInteraction });
    return;
  }
  const { messages } = interaction.channel;

  const finish = (content: string) =>
    interaction.editReply({ content, components: [], allowedMentions: { parse: [] } });
  await interaction.deferUpdate();

  try {
    const review = await reviewDraft(db, {
      draftMessageId,
      approverId: interaction.user.id,
      messages,
      reviewStartedAt,
    });
    if (typeof review === "string") {
      await finish(review);
      return;
    }

    // The approval, its log entry and the job commit together, so none exists without the others.
    const approvedAt = Date.now();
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
      (async () => {
        const botReply = await messages.fetch({ message: botReplyId, force: true });
        await botReply.edit({
          content: null,
          embeds: [
            buildStatusEmbed({
              state: "scheduled",
              draftId: draftMessageId,
              authorId: draft.authorId,
              approverId: interaction.user.id,
              targetChannelId,
              postsAt,
            }),
          ],
          components: [],
          allowedMentions: { parse: [] },
        });
      })(),
    ]);

    await finish(`Announcement scheduled for ${postsAt} Central time in <#${targetChannelId}>.`);
  } catch (error) {
    logger.error("Failed to schedule announcement", { error: errorType(error) });
    await finish("Failed to schedule. Nothing was changed; try again.");
  }
}

// The scheduled job: posts the approved draft, by default to the bulletin channel.
export async function postScheduledAnnouncement(
  details: JobDetails,
  signal: AbortSignal,
  { client, bulletinChannelId, actionLogChannelId, db, logger }: ScheduledPostContext,
): Promise<void> {
  const post = parsePostDetails(details);
  if (!post) {
    throw new Error("Scheduled post has invalid details");
  }
  const { draftMessageId } = post;

  // Only one caller can move a scheduled draft to publishing.
  const [draft] = await db
    .update(draftedAnnouncements)
    .set({ status: "publishing" })
    .where(and(byDraft(draftMessageId), eq(draftedAnnouncements.status, "scheduled")))
    .returning();
  if (!draft) {
    logger.info("Skipped a scheduled post whose draft is no longer scheduled", { draftMessageId });
    return;
  }

  let posted = false;
  try {
    const channel = await client.channels.fetch(draft.sourceChannelId);
    if (!channel?.isSendable()) {
      throw new Error("The draft's channel is unavailable");
    }
    const { messages } = channel;

    const draftMessage = await messages.fetch({ message: draftMessageId, force: true });
    if ((draftMessage.editedTimestamp ?? 0) > post.approvedAt) {
      logger.info("Skipped a scheduled post edited after approval", { draftMessageId });
      return;
    }

    const outcome = await publishDraft({
      client,
      db,
      logger,
      actionLogChannelId,
      draft,
      draftMessage,
      channelId: bulletinChannelId,
      approverId: await lastApproverId(db, draft.id),
      logApproval: false,
      prompt: draft.botMessageId ? { messages, id: draft.botMessageId } : undefined,
      signal,
    });
    if (!outcome.posted) {
      logger.warn("A scheduled post could not go out", { draftMessageId, reason: outcome.reason });
      return;
    }
    posted = true;
  } catch (error) {
    if (error instanceof PostedButNotSavedError) {
      posted = true;
      await settleFollowUps(logger, "Could not report an unsaved scheduled post", [
        postAction(client, actionLogChannelId, {
          content: `Scheduled post #${draft.id} went out but couldn't be saved; don't approve it again.`,
        }),
      ]);
    }
    throw error;
  } finally {
    if (!posted) {
      // Back to pending with an Approve button, so officers can approve it again.
      await db
        .update(draftedAnnouncements)
        .set({ status: "pending" })
        .where(byDraft(draftMessageId));
      await settleFollowUps(logger, "Could not reset the prompt of an unposted scheduled draft", [
        restorePendingPrompt(client, draft),
      ]);
    }
  }
}

// Run at startup, before the scheduler starts, so a job still `running` was cut off by the
// restart. Puts back to pending every scheduled draft whose post will not run, and every draft cut
// off while its scheduled post was going out.
export async function recoverStuckPosts(db: Database, now: Date): Promise<StuckPost[]> {
  const drafts = await db
    .select()
    .from(draftedAnnouncements)
    .where(inArray(draftedAnnouncements.status, ["scheduled", "publishing"]));
  const jobs = new Map(
    (
      await findJobs(
        db,
        drafts.map((draft) => scheduledPostKey(draft.id)),
      )
    ).map((job) => [job.key, job]),
  );

  const soon = new Date(now.getTime() + RECOVERY_MARGIN_MS);
  const stuck = drafts.flatMap((draft): StuckPost[] => {
    const job = jobs.get(scheduledPostKey(draft.id));
    if (draft.status === "scheduled") {
      const willRun = job?.status === "pending" && !isTooLate(job.runAt, soon);
      return willRun ? [] : [{ draft, reason: "missed" }];
    }
    // A scheduled post fails while publishing only once it has gone out; see the job.
    if (job?.status === "failed") return [{ draft, reason: "unsaved" }];
    return job?.status === "running" ? [{ draft, reason: "interrupted" }] : [];
  });

  if (stuck.length === 0) return stuck;
  await db.transaction(async (tx) => {
    for (const { draft } of stuck) {
      await tx
        .update(draftedAnnouncements)
        .set({ status: "pending" })
        .where(
          and(eq(draftedAnnouncements.id, draft.id), eq(draftedAnnouncements.status, draft.status)),
        );
      await unschedule(tx, scheduledPostKey(draft.id));
    }
  });
  return stuck;
}

const STUCK_REPORTS: Readonly<Record<StuckPost["reason"], (id: number) => string>> = {
  missed: (id) =>
    `Scheduled post #${id} was missed while the bot was offline; it needs approving again.`,
  interrupted: (id) =>
    `Scheduled post #${id} was interrupted while posting; ` +
    "check whether it went out before approving it again.",
  unsaved: (id) =>
    `Scheduled post #${id} went out but couldn't be saved; check it before approving it again.`,
};

// Once Discord is ready: gives each stuck draft its Approve button back and tells the officers.
export async function reportStuckPosts(
  client: Client,
  stuck: readonly StuckPost[],
  actionLogChannelId: string,
  logger: Logger,
): Promise<void> {
  await settleFollowUps(
    logger,
    "Could not report a stuck scheduled post",
    stuck.flatMap(({ draft, reason }) => [
      restorePendingPrompt(client, draft),
      postAction(client, actionLogChannelId, { content: STUCK_REPORTS[reason](draft.id) }),
    ]),
  );
}

// #endregion
