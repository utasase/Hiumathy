import {
  type Client,
  EmbedBuilder,
  type Message,
  type MessageCreateOptions,
  type MessagePayload,
} from "discord.js";

import type { BotConfig } from "./config";

type ActionLoggerChannels = Pick<BotConfig["channels"], "actionLog">;

export async function logAction(
  client: Client,
  channels: ActionLoggerChannels,
  payload: string | MessagePayload | MessageCreateOptions,
): Promise<Message> {
  const expectedChannelId = channels.actionLog;
  const channel = await client.channels.fetch(expectedChannelId);

  if (!channel || channel.id !== expectedChannelId || !channel.isSendable()) {
    throw new Error("Configured action-log channel is unavailable or not text-based");
  }

  return channel.send(payload);
}

export function logPublishedAnnouncement(
  client: Client,
  channels: ActionLoggerChannels,
  details: {
    authorId: string;
    approverId: string;
    targetChannelId: string;
    messageUrl: string;
  },
): Promise<Message> {
  const { authorId, approverId, targetChannelId, messageUrl } = details;

  const embed = new EmbedBuilder()
    .setColor(0x2ecc71)
    .setTitle("📢 Announcement Published")
    .setDescription(`<@${authorId}>’s message was approved by <@${approverId}>.`)
    .addFields(
      { name: "Channel", value: `<#${targetChannelId}>`, inline: true },
      { name: "Message", value: `[Jump to announcement](${messageUrl})`, inline: true },
    )
    .setTimestamp();

  return logAction(client, channels, { embeds: [embed], allowedMentions: { parse: [] } });
}

// So on so forth for any bot actions that want to be logged
