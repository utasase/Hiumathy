import {
  ActionRowBuilder,
  type ButtonInteraction,
  type Client,
  EmbedBuilder,
  ModalBuilder,
  type ModalSubmitInteraction,
  type SendableChannels,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { and, eq, isNull } from "drizzle-orm";

import { ANNOUNCEMENT_APPROVE_ACTION, postAction, recordAction } from "../core/action_logger.ts";
import type { Database } from "../core/db.ts";
import { errorType, type Logger } from "../core/logger.ts";
import { isCredited } from "../core/permissions.ts";
import { formatChicago, parseChicagoDateTime, schedule, unschedule } from "../core/scheduler.ts";
import { draftedAnnouncements, type JobDetails } from "../core/schema.ts";

import {
  authorizeOfficer,
  buildApprovalRow,
  buildPublishedLogEmbed,
  buildStatusEmbed,
  byDraft,
  lastApproverId,
  MESSAGES,
  prepareAnnouncement,
  replyEphemeral,
  SCHEDULE_BUTTON_PREFIX,
  SCHEDULE_MODAL_PREFIX,
  scheduledPostKey,
} from "./approval.ts";

export const SCHEDULED_POST_JOB = "announcement.post";

const WHEN_INPUT_ID = "when";
const TIME_EXAMPLE = "2027-01-15 18:00";

// A scheduled draft is approved (`published`) but has no announcement message yet.
const isScheduled = (draftMessageId: string) =>
  and(
    byDraft(draftMessageId),
    eq(draftedAnnouncements.status, "published"),
    isNull(draftedAnnouncements.announcementMessageId),
  );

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

  const runAt = parseChicagoDateTime(interaction.fields.getTextInputValue(WHEN_INPUT_ID));
  if (!runAt) {
    await replyEphemeral(interaction, {
      content: `Type the time as YYYY-MM-DD HH:MM in Central time, like ${TIME_EXAMPLE}.`,
    });
    return;
  }
  if (runAt.getTime() <= Date.now()) {
    await replyEphemeral(interaction, { content: "Pick a time in the future." });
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
    const [current] = await db.select().from(draftedAnnouncements).where(byDraft(draftMessageId));
    if (!current) {
      await finish(MESSAGES.invalidInteraction);
      return;
    }
    if (isCredited(interaction.user.id, [current.authorId])) {
      await finish(MESSAGES.ownDraft);
      return;
    }

    const draftMessage = await messages.fetch({ message: draftMessageId, force: true });
    if ((draftMessage.editedTimestamp ?? 0) > reviewStartedAt) {
      await finish("The draft changed during review. Click Approve again.");
      return;
    }

    // The approval, its log entry and the job commit together, so none exists without the others.
    const approvedAt = Date.now();
    const draft = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(draftedAnnouncements)
        .set({ status: "published", botMessageId: botReplyId })
        .where(
          and(
            byDraft(draftMessageId),
            eq(draftedAnnouncements.status, "pending"),
            isNull(draftedAnnouncements.announcementMessageId),
          ),
        )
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
      const details: JobDetails = { draftMessageId, approvedAt };
      if (!(await schedule(tx, { kind: SCHEDULED_POST_JOB, key, runAt, details }))) {
        throw new Error("A scheduled post for this draft is already running");
      }
      return claimed;
    });

    if (!draft) {
      const approverId = await lastApproverId(db, current.id);
      await finish(
        approverId
          ? `Already handled by <@${approverId}>`
          : "This draft is already published or being published.",
      );
      return;
    }

    const postsAt = formatChicago(runAt);
    const followUps = await Promise.allSettled([
      postAction(interaction.client, actionLogChannelId, {
        embeds: [
          new EmbedBuilder()
            .setColor(0x3498db)
            .setTitle("🕒 Announcement Scheduled")
            .setDescription(
              `<@${draft.authorId}>’s message was approved by <@${interaction.user.id}>.`,
            )
            .addFields(
              { name: "Channel", value: `<#${bulletinChannelId}>`, inline: true },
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
              targetChannelId: bulletinChannelId,
              postsAt,
            }),
          ],
          components: [],
          allowedMentions: { parse: [] },
        });
      })(),
    ]);
    for (const result of followUps) {
      if (result.status === "rejected") {
        logger.error("Scheduled, but a follow-up step failed", { error: errorType(result.reason) });
      }
    }

    await finish(`Announcement scheduled for ${postsAt} Central time in <#${bulletinChannelId}>.`);
  } catch (error) {
    logger.error("Failed to schedule announcement", { error: errorType(error) });
    await finish("Failed to schedule. Nothing was changed; try again.");
  }
}

// The scheduled job: posts the approved draft to the bulletin channel.
export async function postScheduledAnnouncement(
  details: JobDetails,
  { client, bulletinChannelId, actionLogChannelId, db, logger }: ScheduledPostContext,
): Promise<void> {
  const { draftMessageId, approvedAt } = details;
  if (typeof draftMessageId !== "string" || typeof approvedAt !== "number") {
    throw new Error("Scheduled post has invalid details");
  }

  // Only one caller can move a scheduled draft to publishing.
  const [draft] = await db
    .update(draftedAnnouncements)
    .set({ status: "publishing" })
    .where(isScheduled(draftMessageId))
    .returning();
  if (!draft) {
    logger.info("Skipped a scheduled post whose draft is no longer approved", { draftMessageId });
    return;
  }

  let source: SendableChannels | undefined;
  let posted = false;
  try {
    const channel = await client.channels.fetch(draft.sourceChannelId);
    if (!channel?.isSendable() || !client.user) {
      throw new Error("The draft's channel is unavailable");
    }
    source = channel;
    const { messages } = channel;

    const draftMessage = await messages.fetch({ message: draftMessageId, force: true });
    if ((draftMessage.editedTimestamp ?? 0) > approvedAt) {
      logger.info("Skipped a scheduled post edited after approval", { draftMessageId });
      return;
    }

    const { content, roles } = prepareAnnouncement(
      draftMessage.content,
      client.user,
      draftMessage.guild?.roles.cache.values() ?? [],
    );
    const files = [...draftMessage.attachments.values()].map((att) => att.url);
    if (!content && files.length === 0) {
      throw new Error("The draft has no content to post");
    }

    const bulletin = await client.channels.fetch(bulletinChannelId);
    if (!bulletin?.isSendable()) {
      throw new Error("The bulletin channel is unavailable");
    }
    const announcement = await bulletin.send({
      content,
      files,
      nonce: draftMessageId,
      enforceNonce: true,
      allowedMentions: { parse: [], roles },
    });
    posted = true;

    await db
      .update(draftedAnnouncements)
      .set({
        status: "published",
        announcementMessageId: announcement.id,
        targetChannelId: bulletinChannelId,
      })
      .where(byDraft(draftMessageId));

    const approverId = (await lastApproverId(db, draft.id)) ?? "unknown";
    const followUps = await Promise.allSettled([
      postAction(client, actionLogChannelId, {
        embeds: [
          buildPublishedLogEmbed({
            authorId: draft.authorId,
            approverId,
            targetChannelId: bulletinChannelId,
            messageUrl: announcement.url,
          }),
        ],
      }),
      (async () => {
        if (!draft.botMessageId) return;
        const prompt = await messages.fetch({ message: draft.botMessageId, force: true });
        await prompt.edit({
          embeds: [
            buildStatusEmbed({
              state: "published",
              draftId: draftMessageId,
              authorId: draft.authorId,
              approverId,
              targetChannelId: bulletinChannelId,
              announcementUrl: announcement.url,
            }),
          ],
          components: [],
          allowedMentions: { parse: [] },
        });
      })(),
    ]);
    for (const result of followUps) {
      if (result.status === "rejected") {
        logger.error("Posted a scheduled announcement, but a follow-up step failed", {
          error: errorType(result.reason),
        });
      }
    }
  } finally {
    if (!posted) {
      // Back to pending with an Approve button, so officers can approve it again.
      await db
        .update(draftedAnnouncements)
        .set({ status: "pending" })
        .where(byDraft(draftMessageId));
      if (draft.botMessageId && source) {
        try {
          const prompt = await source.messages.fetch({ message: draft.botMessageId, force: true });
          await prompt.edit({
            embeds: [
              buildStatusEmbed({
                state: "pending",
                draftId: draftMessageId,
                authorId: draft.authorId,
              }),
            ],
            components: [buildApprovalRow(draftMessageId)],
            allowedMentions: { parse: [] },
          });
        } catch (error) {
          logger.error("Could not reset the prompt of an unposted scheduled draft", {
            error: errorType(error),
          });
        }
      }
    }
  }
}
