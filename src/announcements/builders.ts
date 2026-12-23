// Embeds and buttons for announcement drafts.

import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from "discord.js";

export const APPROVAL_BUTTON_PREFIX = "announcement:approve:";

const PUBLISHED_TITLE = "✅ Announcement Published";
const draftFooter = (draftId: string): string => `Draft ID: ${draftId}`;

interface PublishedDetails {
  authorId: string;
  // Left out of the message when no approval is on record.
  approverId: string | undefined;
  targetChannelId: string;
  messageUrl: string;
}

export type DraftStatus =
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
      approverId: string | undefined;
      targetChannelId: string;
      announcementUrl: string;
    };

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
      ...(status.approverId
        ? [{ name: "Approved By", value: `<@${status.approverId}>`, inline: true }]
        : []),
      { name: "Posted To", value: `<#${status.targetChannelId}>`, inline: true },
    );
}

export function buildPublishedLogEmbed(details: PublishedDetails): EmbedBuilder {
  const { authorId, approverId, targetChannelId, messageUrl } = details;

  return new EmbedBuilder()
    .setColor(0x2ecc71)
    .setTitle("📢 Announcement Published")
    .setDescription(
      approverId
        ? `<@${authorId}>’s message was approved by <@${approverId}>.`
        : `<@${authorId}>’s message was published.`,
    )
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
