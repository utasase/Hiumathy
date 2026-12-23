import { fileURLToPath } from "node:url";
import {
  type Client,
  cleanContent,
  Events,
  type GuildTextBasedChannel,
  type Message,
} from "discord.js";

import { errorType, type Logger } from "../core/logger.ts";
import type { BotContext, ModuleSetup } from "../core/module.ts";
import { isOfficer } from "../core/permissions.ts";
import { chicagoDate, nextChicagoTime, type OneOffJob, schedule } from "../core/scheduler.ts";

import { sanitizeChatText } from "./context.ts";
import { resolveAnswerChannel } from "./gate.ts";

const REFRESH_JOB = "sase-knowledge";
const RESEED_JOB = "sase-knowledge-reseed";
const RESEED_HOUR = 5;
const KNOWLEDGE_CHAR_BUDGET = 6000;
const MAX_POST_CHARS = 1000;
const REFRESH_EVERY_MS = 10 * 60_000;
const LATEST_POSTS_PER_CHANNEL = 10;
const START_MARKER = "<<<SASE KNOWLEDGE START>>>";
const END_MARKER = "<<<SASE KNOWLEDGE END>>>";
const POSTS_HEADING = "Recent posts, newest first:";
const FACTS_PATH = fileURLToPath(new URL("./sase-facts.md", import.meta.url));

const LINK_PATTERN = /https?:\/\/[^\s<>"'`]+/g;
const TRAILING_MARKUP = /[*_~|.,;:!?>]$/;
const CHANNEL_MENTION = /<#(\d{17,20})>/g;

export interface KnowledgePost {
  readonly channelName: string;
  readonly createdAt: number;
  readonly text: string;
  readonly pinned: boolean;
}

export interface SaseKnowledge {
  // Goes into the model's system prompt (#2).
  readonly block: string;
  // Every link in the sources: the only links a reply may contain (#8).
  readonly allowedLinks: readonly string[];
}

export async function loadSaseFacts(): Promise<string> {
  return (await Bun.file(FACTS_PATH).text()).trim();
}

function count(text: string, char: string): number {
  return text.split(char).length - 1;
}

// Strips markdown and punctuation that end a sentence, but keeps a `)` the URL itself opened.
function trimLink(link: string): string {
  let trimmed = link;
  for (;;) {
    if (TRAILING_MARKUP.test(trimmed)) {
      trimmed = trimmed.slice(0, -1);
    } else if (trimmed.endsWith(")") && count(trimmed, ")") > count(trimmed, "(")) {
      trimmed = trimmed.slice(0, -1);
    } else {
      return trimmed;
    }
  }
}

function collectLinks(texts: readonly string[]): string[] {
  const links = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(LINK_PATTERN)) {
      links.add(trimLink(match[0]));
    }
  }
  return [...links];
}

function formatPost(post: KnowledgePost): string {
  const text = sanitizeChatText(post.text);
  const body = text.length > MAX_POST_CHARS ? `${text.slice(0, MAX_POST_CHARS)}…` : text;
  const pinned = post.pinned ? " (pinned)" : "";
  const channel = sanitizeChatText(post.channelName);
  return `[${chicagoDate(new Date(post.createdAt))}] #${channel}${pinned}: ${body}`;
}

function renderBlock(facts: string, postLines: readonly string[]): string {
  const posted = postLines.length > 0 ? ["", POSTS_HEADING, ...postLines] : [];
  return [START_MARKER, facts, ...posted, END_MARKER].join("\n");
}

/**
 * The facts always come first. Posts follow newest first until the next one would go over the
 * budget. Links come from every post, including those cut for space.
 */
export function buildSaseKnowledge(facts: string, posts: readonly KnowledgePost[]): SaseKnowledge {
  const newestFirst = [...posts].sort((a, b) => b.createdAt - a.createdAt);
  const postLines: string[] = [];
  for (const post of newestFirst) {
    const line = formatPost(post);
    if (renderBlock(facts, [...postLines, line]).length > KNOWLEDGE_CHAR_BUDGET) break;
    postLines.push(line);
  }
  return {
    block: renderBlock(facts, postLines),
    allowedLinks: collectLinks([facts, ...newestFirst.map((post) => post.text)]),
  };
}

function isPublicChannel(channel: unknown): channel is GuildTextBasedChannel {
  const candidate = channel as GuildTextBasedChannel | null | undefined;
  return (
    candidate?.isTextBased() === true &&
    !candidate.isDMBased() &&
    resolveAnswerChannel(candidate).everyoneCanView
  );
}

// Anyone else could plant instructions or a phishing link in a public channel.
async function isTrustedAuthor(
  message: Message,
  channel: GuildTextBasedChannel,
  client: Client,
  officersRoleId: string,
): Promise<boolean> {
  if (message.author.id === client.user?.id) return true;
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

type ChannelRead =
  { readonly posts: KnowledgePost[] } | { readonly skipped: "missing" | "not-text" | "private" };

async function readChannel(
  client: Client,
  channelId: string,
  officersRoleId: string,
): Promise<ChannelRead> {
  const channel = await client.channels.fetch(channelId);
  if (!channel) return { skipped: "missing" };
  if (!channel.isTextBased() || channel.isDMBased()) return { skipped: "not-text" };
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
  const posts: KnowledgePost[] = [];
  for (const message of byId.values()) {
    if (!(await isTrustedAuthor(message, channel, client, officersRoleId))) continue;
    const text = readableText(message, channel, client);
    if (text.trim() === "") continue;
    posts.push({
      channelName: channel.name,
      createdAt: message.createdTimestamp,
      text,
      pinned: pinnedIds.has(message.id),
    });
  }
  return { posts };
}

export interface KnowledgeChannel {
  // The config name, e.g. `bulletin`, used in logs.
  readonly name: string;
  readonly id: string;
}

export interface SaseKnowledgeCacheOptions {
  readonly facts: string;
  readonly client: Client;
  readonly channels: readonly KnowledgeChannel[];
  readonly officersRoleId: string;
  readonly logger: Logger;
}

// Kept in memory on purpose: it is rebuilt from Discord at every startup, so a restart loses
// nothing. Questions read this copy, so answers never wait on Discord.
export class SaseKnowledgeCache {
  private readonly postsByChannel = new Map<string, readonly KnowledgePost[]>();
  private knowledge: SaseKnowledge;

  constructor(private readonly options: SaseKnowledgeCacheOptions) {
    this.knowledge = buildSaseKnowledge(options.facts, []);
  }

  current(): SaseKnowledge {
    return this.knowledge;
  }

  // Each channel is read on its own: one that fails keeps its last posts, one that is missing or
  // private loses them.
  async refresh(): Promise<void> {
    const { client, channels, officersRoleId, logger } = this.options;
    await Promise.all(
      channels.map(async (channel) => {
        let read: ChannelRead;
        try {
          read = await readChannel(client, channel.id, officersRoleId);
        } catch (err) {
          logger.warn("Could not read a SASE knowledge channel", {
            channel: channel.name,
            error: errorType(err),
          });
          return;
        }
        if ("skipped" in read) {
          this.postsByChannel.delete(channel.name);
          logger.warn("Skipped a SASE knowledge channel", {
            channel: channel.name,
            reason: read.skipped,
          });
        } else {
          this.postsByChannel.set(channel.name, read.posts);
        }
      }),
    );
    this.knowledge = buildSaseKnowledge(
      this.options.facts,
      [...this.postsByChannel.values()].flat(),
    );
  }
}

// Keyed by its 10-minute slot, so a restart or a repeat scheduling keeps one job per slot.
export function nextKnowledgeRefresh(after: Date): OneOffJob {
  const runAt = new Date((Math.floor(after.getTime() / REFRESH_EVERY_MS) + 1) * REFRESH_EVERY_MS);
  return { kind: REFRESH_JOB, key: `${REFRESH_JOB}:${runAt.toISOString().slice(0, 16)}Z`, runAt };
}

export type SaseKnowledgeSetup = Required<ModuleSetup> & {
  readonly knowledge: SaseKnowledgeCache;
};

export async function setUpSaseKnowledge(
  { client, config, db, logger }: BotContext,
  now: Date = new Date(),
): Promise<SaseKnowledgeSetup> {
  const { announcements, bulletin, forms } = config.channels;
  const knowledge = new SaseKnowledgeCache({
    facts: await loadSaseFacts(),
    client,
    channels: [
      { name: "announcements", id: announcements },
      { name: "bulletin", id: bulletin },
      { name: "forms", id: forms },
    ],
    officersRoleId: config.roles.officers,
    logger,
  });
  await schedule(db, nextKnowledgeRefresh(now));
  // A slot missed during a long stall never runs, so nothing queues the next one. Daily jobs
  // keep repeating even when missed, so this restarts a dead chain within a day.
  await schedule(db, {
    kind: RESEED_JOB,
    runAt: nextChicagoTime(now, RESEED_HOUR),
    repeat: "daily",
  });

  // So answers have posts before the first slot. Reading channels needs a ready client.
  client.once(Events.ClientReady, () => {
    knowledge.refresh().catch((err: unknown) => {
      logger.warn("Could not load SASE knowledge at startup", { error: errorType(err) });
    });
  });

  return {
    knowledge,
    jobs: {
      [REFRESH_JOB]: async (job) => {
        // Queued first, so a failed refresh does not end the chain.
        await schedule(db, nextKnowledgeRefresh(job.runAt));
        await knowledge.refresh();
      },
      [RESEED_JOB]: async (job) => {
        await schedule(db, nextKnowledgeRefresh(job.runAt));
      },
    },
  };
}
