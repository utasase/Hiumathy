import {
  type Channel,
  type Client,
  cleanContent,
  DiscordAPIError,
  type GuildTextBasedChannel,
  type Message,
  RESTJSONErrorCodes,
} from "discord.js";

import { isOfficer } from "../core/permissions.ts";

import { resolveAnswerChannel } from "./gate.ts";
import type { KnowledgePost } from "./knowledge.ts";

const LATEST_POSTS_PER_CHANNEL = 10;
const CHANNEL_MENTION = /<#(\d{17,20})>/g;
// Deleted, or hidden from the bot: either way its old posts must stop being served.
const UNREACHABLE_CODES: ReadonlySet<number | string> = new Set([
  RESTJSONErrorCodes.UnknownChannel,
  RESTJSONErrorCodes.MissingAccess,
]);

export type ChannelRead =
  | { readonly posts: KnowledgePost[] }
  | { readonly skipped: "not-text" | "private" }
  | { readonly unreachable: number | string };

function isPublicChannel(channel: Channel | null | undefined): channel is GuildTextBasedChannel {
  return (
    channel?.isTextBased() === true &&
    !channel.isDMBased() &&
    resolveAnswerChannel(channel).everyoneCanView
  );
}

// Anyone else could plant instructions or a phishing link in a public channel.
async function isTrustedAuthor(
  message: Message,
  channel: GuildTextBasedChannel,
  client: Client,
  officersRoleId: string,
): Promise<boolean> {
  // The bot posts approved announcements as plain messages. Its replies answer members (#2) and
  // can echo what they asked, so they are not a source.
  if (message.author.id === client.user?.id) return message.reference === null;
  const member =
    message.member ?? (await channel.guild.members.fetch(message.author.id).catch(() => null));
  return member !== null && isOfficer([...member.roles.cache.keys()], officersRoleId);
}

// `cleanContent` would show the real name of a private channel a post mentions.
function readableText(message: Message, channel: GuildTextBasedChannel, client: Client): string {
  const withChannels = message.content.replace(CHANNEL_MENTION, (_, id: string) => {
    const mentioned = client.channels.cache.get(id);
    return isPublicChannel(mentioned) ? `#${mentioned.name}` : "#private-channel";
  });
  return cleanContent(withChannels, channel);
}

export async function readChannel(
  client: Client,
  channelId: string,
  officersRoleId: string,
): Promise<ChannelRead> {
  let channel: Channel | null;
  try {
    channel = await client.channels.fetch(channelId);
  } catch (err) {
    if (err instanceof DiscordAPIError && UNREACHABLE_CODES.has(err.code)) {
      return { unreachable: err.code };
    }
    throw err;
  }
  if (!channel?.isTextBased() || channel.isDMBased()) return { skipped: "not-text" };
  // A misconfigured staff channel must never reach the model.
  if (!isPublicChannel(channel)) return { skipped: "private" };

  const [latest, pins] = await Promise.all([
    channel.messages.fetch({ limit: LATEST_POSTS_PER_CHANNEL }),
    channel.messages.fetchPins(),
  ]);
  const pinnedIds = new Set(pins.items.map((pin) => pin.message.id));
  const byId = new Map<string, Message>();
  for (const message of [...latest.values(), ...pins.items.map((pin) => pin.message)]) {
    byId.set(message.id, message);
  }
  const messages = [...byId.values()];
  const trusted = await Promise.all(
    messages.map((message) => isTrustedAuthor(message, channel, client, officersRoleId)),
  );
  const posts: KnowledgePost[] = [];
  messages.forEach((message, index) => {
    if (!trusted[index]) return;
    const text = readableText(message, channel, client);
    if (text.trim() === "") return;
    posts.push({
      channelName: channel.name,
      createdAt: message.createdTimestamp,
      text,
      pinned: pinnedIds.has(message.id),
    });
  });
  return { posts };
}
