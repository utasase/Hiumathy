import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  type ChannelSelectMenuInteraction,
  ChannelType,
  EmbedBuilder,
  type Message,
  type MessageContextMenuCommandInteraction,
  MessageFlags,
  type ModalSubmitInteraction,
  type Role,
} from "discord.js";
import { and, desc, eq } from "drizzle-orm";

import { ANNOUNCEMENT_APPROVE_ACTION, postAction, recordAction } from "../core/action_logger.ts";
import type { Database } from "../core/db.ts";
import type { Logger } from "../core/logger.ts";
import { isCredited, isOfficer, memberRoleIds } from "../core/permissions.ts";
import { unschedule } from "../core/scheduler.ts";
import { actionLog, draftedAnnouncements } from "../core/schema.ts";

import { SUBMIT_DRAFT_COMMAND_NAME } from "./command.ts";

// #region Constants

export const APPROVAL_BUTTON_PREFIX = "announcement:approve:";
export const CHANNEL_SELECT_PREFIX = "announcement:select-channel:";
export const CONFIRM_BUTTON_PREFIX = "announcement:confirm:";
export const CANCEL_BUTTON_PREFIX = "announcement:cancel:";
export const SCHEDULE_BUTTON_PREFIX = "announcement:schedule:";
export const SCHEDULE_MODAL_PREFIX = "announcement:schedule-at:";

// One scheduled post per draft at a time, so a restart can never add it twice.
export const scheduledPostKey = (draftRowId: number): string => `announcement:${draftRowId}`;

const DISCORD_ID_PATTERN = /^\d{17,20}$/;

const PUBLISHED_TITLE = "✅ Announcement Published";
const draftFooter = (draftId: string): string => `Draft ID: ${draftId}`;

// Block pings to broad or privileged roles.
const BLOCKED_ROLE_TAGS = new Set(["@everyone", "admin", "officers"]);

export const MESSAGES = {
  invalidInteraction: "This announcement action is invalid or has expired.",
  notOfficer: "You do not have permission to approve announcements.",
  ownDraft: "You can't approve a draft you wrote.",
  invalidChannel: "Select a valid announcement channel.",
} as const;

// #endregion

// #region Types

interface PublishedDetails {
  authorId: string;
  approverId: string;
  targetChannelId: string;
  messageUrl: string;
}

type OfficerInteraction = ButtonInteraction | ChannelSelectMenuInteraction | ModalSubmitInteraction;

type IdTuples = { 1: [string]; 2: [string, string]; 3: [string, string, string] };

type DraftStatus =
  | { state: "pending"; draftId: string; authorId: string; announcementUrl?: string | undefined }
  | {
      state: "scheduled";
      draftId: string;
      authorId: string;
      approverId: string;
      targetChannelId: string;
      postsAt: string;
    }
  | {
      state: "published";
      draftId: string;
      authorId: string;
      approverId: string;
      targetChannelId: string;
      announcementUrl: string;
    };

// #endregion

// #region Helpers
export const byDraft = (draftId: string) => eq(draftedAnnouncements.draftMessageId, draftId);

export function isDiscordId(value: string | undefined): value is string {
  return value !== undefined && DISCORD_ID_PATTERN.test(value);
}

function parseIds<N extends keyof IdTuples>(
  customId: string,
  prefix: string,
  count: N,
): IdTuples[N] | undefined {
  const parts = customId.slice(prefix.length).split(":");
  if (parts.length !== count || !parts.every(isDiscordId)) return undefined;
  return parts as IdTuples[N];
}

export function replyEphemeral(
  interaction: OfficerInteraction | MessageContextMenuCommandInteraction,
  options: {
    content: string;
    components?: (ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<ChannelSelectMenuBuilder>)[];
  },
): Promise<unknown> {
  return interaction.reply({ ...options, flags: MessageFlags.Ephemeral });
}

export async function authorizeOfficer<N extends keyof IdTuples>(
  interaction: OfficerInteraction,
  prefix: string,
  officerRoleId: string,
  idCount: N,
): Promise<IdTuples[N] | undefined> {
  const ids = parseIds(interaction.customId, prefix, idCount);

  if (!interaction.guildId || !ids) {
    await replyEphemeral(interaction, { content: MESSAGES.invalidInteraction });
    return undefined;
  }

  if (!isOfficer(memberRoleIds(interaction.member), officerRoleId)) {
    await replyEphemeral(interaction, { content: MESSAGES.notOfficer });
    return undefined;
  }

  return ids;
}

function getAnnouncementUrl(embeds: Message["embeds"]): string | undefined {
  const field = embeds.flatMap((e) => e.fields ?? []).find((f) => f.name === "Announcement");
  return field?.value.match(/https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+/)?.[0];
}

export async function lastApproverId(
  db: Database,
  draftRowId: number,
): Promise<string | undefined> {
  const [entry] = await db
    .select({ actorId: actionLog.actorId })
    .from(actionLog)
    .where(
      and(
        eq(actionLog.action, ANNOUNCEMENT_APPROVE_ACTION),
        eq(actionLog.targetId, String(draftRowId)),
      ),
    )
    .orderBy(desc(actionLog.id))
    .limit(1);
  return entry?.actorId;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function prepareAnnouncement(
  text: string,
  bot: { readonly id: string; readonly username: string },
  guildRoles: Iterable<Pick<Role, "id" | "name">>,
): { content: string; roles: string[] } {
  // Match longer role names before shorter overlapping names.
  const allRoles = [...guildRoles].sort((a, b) => b.name.length - a.name.length);
  const botName = bot.username.toLowerCase();

  // Remove every mention form of the bot before resolving role pings.
  const botForms = [
    `<@!?${bot.id}>`,
    ...allRoles.filter((r) => r.name.toLowerCase() === botName).map((r) => `<@&${r.id}>`),
    `@${escapeRegExp(bot.username)}(?![\\w-])`,
  ];
  let content = text.replace(new RegExp(`(?:${botForms.join("|")})[ \\t]*`, "gi"), "");

  const roles = new Set<string>();
  for (const { id, name } of allRoles) {
    if (BLOCKED_ROLE_TAGS.has(name.toLowerCase())) continue;
    content = content.replace(new RegExp(`@-${escapeRegExp(name)}(?![\\w-])`, "gi"), () => {
      roles.add(id);
      return `<@&${id}>`;
    });
  }

  return { content: content.trim(), roles: [...roles] };
}

// #endregion

// #region Component builders

export function buildStatusEmbed(status: DraftStatus): EmbedBuilder {
  const embed = new EmbedBuilder().setFooter({ text: draftFooter(status.draftId) }).setTimestamp();

  if (status.state !== "scheduled" && status.announcementUrl) {
    embed.addFields({
      name: "Announcement",
      value: `[Jump to announcement](${status.announcementUrl})`,
    });
  }

  if (status.state === "pending") {
    return embed
      .setColor(0xf1c40f)
      .setTitle("⏳ Announcement Draft Pending Review")
      .setDescription(
        "Review the message above. Approving will let you choose a destination channel to publish it.",
      )
      .addFields(
        { name: "Submitted By", value: `<@${status.authorId}>`, inline: true },
        { name: "Status", value: "Pending Review", inline: true },
      );
  }

  if (status.state === "scheduled") {
    return embed
      .setColor(0x3498db)
      .setTitle("🕒 Announcement Scheduled")
      .addFields(
        { name: "Submitted By", value: `<@${status.authorId}>`, inline: true },
        { name: "Approved By", value: `<@${status.approverId}>`, inline: true },
        { name: "Posts To", value: `<#${status.targetChannelId}>`, inline: true },
        { name: "Posts At", value: `${status.postsAt} Central time`, inline: true },
      );
  }

  return embed
    .setColor(0x2ecc71)
    .setTitle(PUBLISHED_TITLE)
    .addFields(
      { name: "Submitted By", value: `<@${status.authorId}>`, inline: true },
      { name: "Approved By", value: `<@${status.approverId}>`, inline: true },
      { name: "Posted To", value: `<#${status.targetChannelId}>`, inline: true },
    );
}

export function buildPublishedLogEmbed(details: PublishedDetails): EmbedBuilder {
  const { authorId, approverId, targetChannelId, messageUrl } = details;

  return new EmbedBuilder()
    .setColor(0x2ecc71)
    .setTitle("📢 Announcement Published")
    .setDescription(`<@${authorId}>’s message was approved by <@${approverId}>.`)
    .addFields(
      { name: "Channel", value: `<#${targetChannelId}>`, inline: true },
      { name: "Message", value: `[Jump to announcement](${messageUrl})`, inline: true },
    )
    .setTimestamp();
}

export function buildApprovalRow(draftMessageId: string): ActionRowBuilder<ButtonBuilder> {
  const button = new ButtonBuilder()
    .setCustomId(`${APPROVAL_BUTTON_PREFIX}${draftMessageId}`)
    .setLabel("Approve")
    .setStyle(ButtonStyle.Primary);

  return new ActionRowBuilder<ButtonBuilder>().addComponents(button);
}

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

function buildScheduleRow(
  draftMessageId: string,
  botReplyId: string,
): ActionRowBuilder<ButtonBuilder> {
  const button = new ButtonBuilder()
    .setCustomId(`${SCHEDULE_BUTTON_PREFIX}${draftMessageId}:${botReplyId}`)
    .setLabel("Post at a set time")
    .setStyle(ButtonStyle.Secondary);

  return new ActionRowBuilder<ButtonBuilder>().addComponents(button);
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
  if (row?.status !== "published" || !row.botMessageId) return false;

  const prompt = await draft.channel.messages.fetch({ message: row.botMessageId, force: true });
  if (editedTimestamp <= (prompt.editedTimestamp ?? prompt.createdTimestamp)) return false;

  // An edit withdraws the approval, so a scheduled post of the old text must not go out.
  await db.transaction(async (tx) => {
    await tx.update(draftedAnnouncements).set({ status: "pending" }).where(byDraft(draft.id));
    await unschedule(tx, scheduledPostKey(row.id));
  });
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
      components: [buildConfirmationRow(draftMessageId, existingChannelId, botReplyId)],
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
  const reviewStartedAt = interaction.message.createdTimestamp;

  const { messages } = interaction.channel;
  const finish = (content: string) => interaction.editReply({ content, components: [] });
  await interaction.deferUpdate();

  let claimed = false;
  let posted = false;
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

    // Only one caller can move a draft from pending to publishing.
    const [draft] = await db
      .update(draftedAnnouncements)
      .set({ status: "publishing" })
      .where(and(byDraft(draftMessageId), eq(draftedAnnouncements.status, "pending")))
      .returning();

    if (!draft) {
      const approverId = await lastApproverId(db, current.id);
      await interaction.editReply({
        content: approverId
          ? `Already handled by <@${approverId}>`
          : "This draft is already published or being published.",
        components: [],
        allowedMentions: { parse: [] },
      });
      return;
    }
    claimed = true;

    const botReply = await messages.fetch({ message: botReplyId, force: true });
    const draftMessage = await messages.fetch({ message: draftMessageId, force: true });
    if ((draftMessage.editedTimestamp ?? 0) > reviewStartedAt) {
      await finish("The draft changed during review. Click Approve again.");
      return;
    }

    const { content, roles } = prepareAnnouncement(
      draftMessage.content,
      interaction.client.user,
      draftMessage.guild?.roles.cache.values() ?? [],
    );

    const targetChannelId = draft.targetChannelId ?? selectedChannelId;
    const targetChannel = await interaction.client.channels.fetch(targetChannelId);
    if (!targetChannel?.isSendable()) {
      await finish(MESSAGES.invalidChannel);
      return;
    }

    const files = [...draftMessage.attachments.values()].map((att) => att.url);
    if (!content && files.length === 0) {
      await finish("The draft message has no content to post.");
      return;
    }

    let announcement: Message;
    if (draft.announcementMessageId) {
      const previous = await targetChannel.messages.fetch(draft.announcementMessageId);
      announcement = await previous.edit({
        content,
        files,
        attachments: [],
        allowedMentions: { parse: [] },
      });
    } else {
      announcement = await targetChannel.send({
        content,
        files,
        nonce: draftMessageId,
        enforceNonce: true,
        allowedMentions: { parse: [], roles },
      });
    }
    posted = true; // From here on, never reset to pending.

    // A published draft always has its approval logged.
    await db.transaction(async (tx) => {
      await tx
        .update(draftedAnnouncements)
        .set({
          status: "published",
          announcementMessageId: announcement.id,
          targetChannelId,
          botMessageId: botReplyId,
        })
        .where(byDraft(draftMessageId));
      await recordAction(tx, {
        actorId: interaction.user.id,
        action: ANNOUNCEMENT_APPROVE_ACTION,
        targetId: String(draft.id),
      });
    });

    // Each follow-up is separate, so one failing doesn't skip the others.
    const followUps = await Promise.allSettled([
      postAction(interaction.client, actionLogChannelId, {
        embeds: [
          buildPublishedLogEmbed({
            authorId: draft.authorId,
            approverId: interaction.user.id,
            targetChannelId,
            messageUrl: announcement.url,
          }),
        ],
      }),
      (async () =>
        botReply.edit({
          content: null,
          embeds: [
            buildStatusEmbed({
              state: "published",
              draftId: draftMessageId,
              authorId: draft.authorId,
              approverId: interaction.user.id,
              targetChannelId,
              announcementUrl: announcement.url,
            }),
          ],
          components: [],
          allowedMentions: { parse: [] },
        }))(),
    ]);
    for (const result of followUps) {
      if (result.status === "rejected") {
        logger.error("Published, but a follow-up step failed", {
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
      }
    }

    await finish(`Announcement successfully published to <#${targetChannelId}>!`);
  } catch (error) {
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
