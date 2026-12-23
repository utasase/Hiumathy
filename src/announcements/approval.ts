import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  type ChannelSelectMenuInteraction,
  ChannelType,
  type Message,
  type MessageContextMenuCommandInteraction,
} from "discord.js";
import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "../core/db.ts";
import type { Logger } from "../core/logger.ts";
import { isOfficer, memberRoleIds } from "../core/permissions.ts";
import { unschedule } from "../core/scheduler.ts";
import { draftedAnnouncements } from "../core/schema.ts";

import { APPROVAL_BUTTON_PREFIX, buildApprovalRow, buildStatusEmbed } from "./builders.ts";
import { SUBMIT_DRAFT_COMMAND_NAME } from "./command.ts";
import {
  alreadyHandledReply,
  authorizeOfficer,
  byDraft,
  isDiscordId,
  MESSAGES,
  PostedButNotSavedError,
  publishDraft,
  replyEphemeral,
  reviewDraft,
} from "./drafts.ts";
import { buildScheduleRow, scheduledPostKey } from "./scheduled.ts";

// The tests and other callers have always read it from here.
export { prepareAnnouncement } from "./drafts.ts";

// #region Constants

export const CHANNEL_SELECT_PREFIX = "announcement:select-channel:";
export const CONFIRM_BUTTON_PREFIX = "announcement:confirm:";
export const CANCEL_BUTTON_PREFIX = "announcement:cancel:";

// #endregion

// #region Helpers

function getAnnouncementUrl(embeds: Message["embeds"]): string | undefined {
  const field = embeds.flatMap((e) => e.fields ?? []).find((f) => f.name === "Announcement");
  return field?.value.match(/https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+/)?.[0];
}

// #endregion

// #region Component builders

function buildChannelSelectRow(
  draftMessageId: string,
  botReplyId: string,
): ActionRowBuilder<ChannelSelectMenuBuilder> {
  const select = new ChannelSelectMenuBuilder()
    .setCustomId(`${CHANNEL_SELECT_PREFIX}${draftMessageId}:${botReplyId}`)
    .setPlaceholder("Select a channel to post the announcement")
    .setChannelTypes([ChannelType.GuildText, ChannelType.GuildAnnouncement])
    .setMinValues(1)
    .setMaxValues(1);

  return new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(select);
}

function buildConfirmationRow(
  draftMessageId: string,
  targetChannelId: string,
  botReplyId: string,
): ActionRowBuilder<ButtonBuilder> {
  const confirmButton = new ButtonBuilder()
    .setCustomId(`${CONFIRM_BUTTON_PREFIX}${draftMessageId}:${targetChannelId}:${botReplyId}`)
    .setLabel("Confirm")
    .setStyle(ButtonStyle.Success);

  const cancelButton = new ButtonBuilder()
    .setCustomId(CANCEL_BUTTON_PREFIX)
    .setLabel("Cancel")
    .setStyle(ButtonStyle.Danger);

  return new ActionRowBuilder<ButtonBuilder>().addComponents(confirmButton, cancelButton);
}

// #endregion

// #region Handlers

// Return false only when another handler should process the interaction.

export async function postApprovalPrompt(message: Message, db: Database): Promise<boolean> {
  await db
    .insert(draftedAnnouncements)
    .values({
      draftMessageId: message.id,
      authorId: message.author.id,
      sourceChannelId: message.channelId,
    })
    .onConflictDoNothing();

  const [row] = await db.select().from(draftedAnnouncements).where(byDraft(message.id));
  if (row?.status !== "pending") return false;

  const reply = await message.reply({
    embeds: [
      buildStatusEmbed({ state: "pending", draftId: message.id, authorId: message.author.id }),
    ],
    components: [buildApprovalRow(message.id)],
    allowedMentions: { repliedUser: false, parse: [] },
  });

  await db.update(draftedAnnouncements).set({ botMessageId: reply.id }).where(byDraft(message.id));
  return true;
}

export async function replyWithApprovalButton(
  message: Message,
  screeningChannelId: string,
  db: Database,
): Promise<boolean> {
  if (message.channelId !== screeningChannelId || message.author.bot) {
    return false;
  }

  await postApprovalPrompt(message, db);
  return true;
}

export async function handleDraftEdited(
  draft: Message,
  screeningChannelId: string,
  db: Database,
): Promise<boolean> {
  const { editedTimestamp } = draft;
  if (draft.channelId !== screeningChannelId || draft.author.bot || !editedTimestamp) {
    return false;
  }

  const [row] = await db.select().from(draftedAnnouncements).where(byDraft(draft.id));
  if ((row?.status !== "published" && row?.status !== "scheduled") || !row.botMessageId) {
    return false;
  }

  const prompt = await draft.channel.messages.fetch({ message: row.botMessageId, force: true });
  if (editedTimestamp <= (prompt.editedTimestamp ?? prompt.createdTimestamp)) return false;

  // An edit withdraws the approval, so a scheduled post of the old text must not go out.
  const reset = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(draftedAnnouncements)
      .set({ status: "pending" })
      .where(
        and(byDraft(draft.id), inArray(draftedAnnouncements.status, ["published", "scheduled"])),
      )
      .returning({ id: draftedAnnouncements.id });
    if (updated && row.status === "scheduled") {
      await unschedule(tx, scheduledPostKey(row.id));
    }
    return updated !== undefined;
  });
  if (!reset) return false;

  await prompt.edit({
    embeds: [
      buildStatusEmbed({
        state: "pending",
        draftId: draft.id,
        authorId: draft.author.id,
        announcementUrl: getAnnouncementUrl(prompt.embeds),
      }),
    ],
    components: [buildApprovalRow(draft.id)],
    allowedMentions: { parse: [] },
  });
  return true;
}

export async function handleApprovalButton(
  interaction: ButtonInteraction,
  officerRoleId: string,
  _db: Database,
): Promise<void> {
  const ids = await authorizeOfficer(interaction, APPROVAL_BUTTON_PREFIX, officerRoleId, 1);
  if (!ids) return;

  const [draftMessageId] = ids;

  // Carry this public reply's ID through the ephemeral confirmation steps.
  const botReplyId = interaction.message.id;

  const url = getAnnouncementUrl(interaction.message.embeds);
  const existingChannelId = url?.split("/").at(-2);
  if (existingChannelId) {
    await replyEphemeral(interaction, {
      content: `Update the existing announcement in <#${existingChannelId}>?`,
      components: [
        buildConfirmationRow(draftMessageId, existingChannelId, botReplyId),
        buildScheduleRow(draftMessageId, botReplyId),
      ],
    });
    return;
  }

  await replyEphemeral(interaction, {
    content: "Select a channel to publish this draft to, or post it later in the bulletin.",
    components: [
      buildChannelSelectRow(draftMessageId, botReplyId),
      buildScheduleRow(draftMessageId, botReplyId),
    ],
  });
}

export async function handleAnnouncementChannelSelect(
  interaction: ChannelSelectMenuInteraction,
  officerRoleId: string,
  _db: Database,
): Promise<void> {
  const ids = await authorizeOfficer(interaction, CHANNEL_SELECT_PREFIX, officerRoleId, 2);
  if (!ids) return;

  const [draftMessageId, botReplyId] = ids;

  const selectedChannelId = interaction.values.length === 1 ? interaction.values[0] : undefined;
  if (!isDiscordId(selectedChannelId)) {
    await replyEphemeral(interaction, { content: MESSAGES.invalidChannel });
    return;
  }

  await interaction.update({
    content: `Are you sure you want to publish this announcement to <#${selectedChannelId}>?`,
    components: [buildConfirmationRow(draftMessageId, selectedChannelId, botReplyId)],
  });
}

export async function handleCancelAnnouncement(interaction: ButtonInteraction): Promise<void> {
  await interaction.update({
    content: "Announcement posting canceled.",
    components: [],
  });
}

export async function handleConfirmAnnouncement(
  interaction: ButtonInteraction,
  officerRoleId: string,
  db: Database,
  logger: Logger,
  actionLogChannelId: string,
): Promise<void> {
  const ids = await authorizeOfficer(interaction, CONFIRM_BUTTON_PREFIX, officerRoleId, 3);
  if (!ids) return;

  if (!interaction.channel) {
    await replyEphemeral(interaction, { content: MESSAGES.invalidInteraction });
    return;
  }

  const [draftMessageId, selectedChannelId, botReplyId] = ids;
  const { messages } = interaction.channel;
  const finish = (content: string) =>
    interaction.editReply({ content, components: [], allowedMentions: { parse: [] } });
  await interaction.deferUpdate();

  let claimed = false;
  let posted = false;
  try {
    const review = await reviewDraft(db, {
      draftMessageId,
      approverId: interaction.user.id,
      messages,
      reviewStartedAt: interaction.message.createdTimestamp,
    });
    if (typeof review === "string") {
      await finish(review);
      return;
    }

    // Only one caller can move a draft from pending to publishing.
    const [draft] = await db
      .update(draftedAnnouncements)
      .set({ status: "publishing" })
      .where(and(byDraft(draftMessageId), eq(draftedAnnouncements.status, "pending")))
      .returning();
    if (!draft) {
      await finish(await alreadyHandledReply(db, review.current.id));
      return;
    }
    claimed = true;

    const outcome = await publishDraft({
      client: interaction.client,
      db,
      logger,
      actionLogChannelId,
      draft,
      draftMessage: review.draftMessage,
      channelId: selectedChannelId,
      approverId: interaction.user.id,
      logApproval: true,
      prompt: { messages, id: botReplyId },
    });
    if (!outcome.posted) {
      await finish(outcome.reason);
      return;
    }
    posted = true; // From here on, never reset to pending.

    await finish(`Announcement successfully published to <#${outcome.targetChannelId}>!`);
  } catch (error) {
    posted ||= error instanceof PostedButNotSavedError;
    logger.error("Failed to publish announcement", {
      error: error instanceof Error ? error.message : String(error),
    });
    await finish(
      posted
        ? "Posted, but saving the status failed. Don't retry; check the database."
        : "Failed to publish. Check bot permissions, the draft, and the target channel.",
    );
  } finally {
    if (claimed && !posted) {
      await db
        .update(draftedAnnouncements)
        .set({ status: "pending" })
        .where(byDraft(draftMessageId));
    }
  }
}

export async function handleSubmitDraftCommand(
  interaction: MessageContextMenuCommandInteraction,
  officerRoleId: string,
  db: Database,
): Promise<boolean> {
  if (interaction.commandName !== SUBMIT_DRAFT_COMMAND_NAME) return false;

  if (!interaction.guildId || !isOfficer(memberRoleIds(interaction.member), officerRoleId)) {
    await replyEphemeral(interaction, { content: MESSAGES.notOfficer });
    return true;
  }

  if (interaction.targetMessage.author.bot) {
    await replyEphemeral(interaction, { content: "Bot messages can't be used as drafts." });
    return true;
  }

  const posted = await postApprovalPrompt(interaction.targetMessage, db);
  await replyEphemeral(interaction, {
    content: posted
      ? "Approval prompt posted under that message."
      : "That draft is already published or being published.",
  });
  return true;
}

// #endregion
