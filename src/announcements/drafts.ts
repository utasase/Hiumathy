// What the approval flow and scheduled posts share: reading drafts, checking an approval, and
// publishing a claimed draft.

import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ChannelSelectMenuBuilder,
  type ChannelSelectMenuInteraction,
  type Client,
  EmbedBuilder,
  type Message,
  type MessageContextMenuCommandInteraction,
  MessageFlags,
  type MessageManager,
  type ModalSubmitInteraction,
  type Role,
} from "discord.js";
import { and, desc, eq } from "drizzle-orm";

import { ANNOUNCEMENT_APPROVE_ACTION, postAction, recordAction } from "../core/action_logger.ts";
import type { Database } from "../core/db.ts";
import { errorType, type Logger } from "../core/logger.ts";
import { isCredited, isOfficer, memberRoleIds } from "../core/permissions.ts";
import { actionLog, draftedAnnouncements } from "../core/schema.ts";

// #region Constants

export const APPROVAL_BUTTON_PREFIX = "announcement:approve:";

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

export type DraftRow = typeof draftedAnnouncements.$inferSelect;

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

// Runs steps that must not stop each other, e.g. the action-log post and the prompt edit.
export async function settleFollowUps(
  logger: Logger,
  label: string,
  steps: readonly Promise<unknown>[],
): Promise<void> {
  for (const result of await Promise.allSettled(steps)) {
    if (result.status === "rejected") {
      logger.error(label, { error: errorType(result.reason) });
    }
  }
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

function buildPublishedLogEmbed(details: PublishedDetails): EmbedBuilder {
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

// Shows a draft's prompt as pending again, with its Approve button.
export async function restorePendingPrompt(client: Client, draft: DraftRow): Promise<void> {
  if (!draft.botMessageId) return;
  const channel = await client.channels.fetch(draft.sourceChannelId);
  if (!channel?.isSendable()) {
    throw new Error("The draft's channel is unavailable");
  }
  const guildId = "guildId" in channel ? channel.guildId : undefined;
  const announcementUrl =
    guildId && draft.targetChannelId && draft.announcementMessageId
      ? `https://discord.com/channels/${guildId}/${draft.targetChannelId}/${draft.announcementMessageId}`
      : undefined;
  const prompt = await channel.messages.fetch({ message: draft.botMessageId, force: true });
  await prompt.edit({
    embeds: [
      buildStatusEmbed({
        state: "pending",
        draftId: draft.draftMessageId,
        authorId: draft.authorId,
        announcementUrl,
      }),
    ],
    components: [buildApprovalRow(draft.draftMessageId)],
    allowedMentions: { parse: [] },
  });
}

// #endregion

// #region Approving and publishing

export interface ReviewedDraft {
  readonly current: DraftRow;
  readonly draftMessage: Message;
}

// The checks before any approval. Returns the reply refusing it, or the draft to approve.
export async function reviewDraft(
  db: Database,
  request: {
    readonly draftMessageId: string;
    readonly approverId: string;
    readonly messages: MessageManager;
    readonly reviewStartedAt: number;
  },
): Promise<ReviewedDraft | string> {
  const { draftMessageId } = request;
  const [current] = await db.select().from(draftedAnnouncements).where(byDraft(draftMessageId));
  if (!current) return MESSAGES.invalidInteraction;
  if (isCredited(request.approverId, [current.authorId])) return MESSAGES.ownDraft;

  const draftMessage = await request.messages.fetch({ message: draftMessageId, force: true });
  if ((draftMessage.editedTimestamp ?? 0) > request.reviewStartedAt) {
    return "The draft changed during review. Click Approve again.";
  }
  return { current, draftMessage };
}

// The reply to an officer whose approval lost to another.
export async function alreadyHandledReply(db: Database, draftRowId: number): Promise<string> {
  const approverId = await lastApproverId(db, draftRowId);
  return approverId
    ? `Already handled by <@${approverId}>`
    : "This draft is already published or being published.";
}

// The announcement went out, but marking the draft published failed: never retry it.
export class PostedButNotSavedError extends Error {
  constructor(cause: unknown) {
    super("Posted, but saving the published status failed", { cause });
  }
}

export interface PublishRequest {
  readonly client: Client;
  readonly db: Database;
  readonly logger: Logger;
  readonly actionLogChannelId: string;
  // Already claimed as `publishing` by the caller.
  readonly draft: DraftRow;
  readonly draftMessage: Message;
  // Where to post when the draft has no earlier announcement to update.
  readonly channelId: string;
  readonly approverId: string;
  // Confirm logs its approval as it publishes; a scheduled post was logged when it was scheduled.
  readonly logApproval: boolean;
  readonly prompt: { readonly messages: MessageManager; readonly id: string } | undefined;
  readonly signal?: AbortSignal;
}

export type PublishOutcome =
  | { readonly posted: true; readonly targetChannelId: string }
  | { readonly posted: false; readonly reason: string };

// Posts a claimed draft, or updates its earlier announcement, and marks it published. A refusal or
// an error before posting leaves the draft for the caller to reset; after posting, errors are
// PostedButNotSavedError.
export async function publishDraft(request: PublishRequest): Promise<PublishOutcome> {
  const { client, db, logger, draft, draftMessage, prompt } = request;
  if (!client.user) {
    throw new Error("The Discord client is not ready");
  }

  const { content, roles } = prepareAnnouncement(
    draftMessage.content,
    client.user,
    draftMessage.guild?.roles.cache.values() ?? [],
  );

  const targetChannelId = draft.targetChannelId ?? request.channelId;
  const targetChannel = await client.channels.fetch(targetChannelId);
  if (!targetChannel?.isSendable()) {
    return { posted: false, reason: MESSAGES.invalidChannel };
  }

  const files = [...draftMessage.attachments.values()].map((att) => att.url);
  if (!content && files.length === 0) {
    return { posted: false, reason: "The draft message has no content to post." };
  }

  request.signal?.throwIfAborted();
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
      nonce: draft.draftMessageId,
      enforceNonce: true,
      allowedMentions: { parse: [], roles },
    });
  }

  try {
    // A published draft always has its approval logged.
    await db.transaction(async (tx) => {
      await tx
        .update(draftedAnnouncements)
        .set({
          status: "published",
          announcementMessageId: announcement.id,
          targetChannelId,
          botMessageId: prompt?.id ?? draft.botMessageId,
        })
        .where(byDraft(draft.draftMessageId));
      if (request.logApproval) {
        await recordAction(tx, {
          actorId: request.approverId,
          action: ANNOUNCEMENT_APPROVE_ACTION,
          targetId: String(draft.id),
        });
      }
    });
  } catch (error) {
    throw new PostedButNotSavedError(error);
  }

  await settleFollowUps(logger, "Published, but a follow-up step failed", [
    postAction(client, request.actionLogChannelId, {
      embeds: [
        buildPublishedLogEmbed({
          authorId: draft.authorId,
          approverId: request.approverId,
          targetChannelId,
          messageUrl: announcement.url,
        }),
      ],
    }),
    (async () => {
      if (!prompt) return;
      const reply = await prompt.messages.fetch({ message: prompt.id, force: true });
      await reply.edit({
        content: null,
        embeds: [
          buildStatusEmbed({
            state: "published",
            draftId: draft.draftMessageId,
            authorId: draft.authorId,
            approverId: request.approverId,
            targetChannelId,
            announcementUrl: announcement.url,
          }),
        ],
        components: [],
        allowedMentions: { parse: [] },
      });
    })(),
  ]);

  return { posted: true, targetChannelId };
}

// #endregion
