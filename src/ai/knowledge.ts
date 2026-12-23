import { fileURLToPath } from "node:url";
import { type Client, Events, type Message } from "discord.js";

import { errorType } from "../core/logger.ts";
import type { BotContext } from "../core/module.ts";
import { chicagoDate, type JobHandler, type OneOffJob, schedule } from "../core/scheduler.ts";

import { sanitizeChatText } from "./context.ts";
import { resolveAnswerChannel } from "./gate.ts";

export const KNOWLEDGE_REFRESH_JOB = "sase-knowledge";
export const KNOWLEDGE_TOKEN_BUDGET = 1500;
export const MAX_POST_CHARS = 1000;

const CHARS_PER_TOKEN = 4;
const REFRESH_EVERY_MS = 10 * 60_000;
const LATEST_POSTS_PER_CHANNEL = 10;
const START_MARKER = "<<<SASE KNOWLEDGE START>>>";
const END_MARKER = "<<<SASE KNOWLEDGE END>>>";
const POSTS_HEADING = "Recent posts, newest first:";
const DEFAULT_FACTS_PATH = fileURLToPath(new URL("./sase-facts.md", import.meta.url));

const LINK_PATTERN = /https?:\/\/[^\s<>()"'`]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

export interface KnowledgePost {
  readonly id: string;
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

export async function loadSaseFacts(path: string = DEFAULT_FACTS_PATH): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new Error(`SASE facts file is missing: ${path}`);
  }
  return (await file.text()).trim();
}

function collectLinks(texts: readonly string[]): string[] {
  const links = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(LINK_PATTERN)) {
      links.add(match[0].replace(TRAILING_PUNCTUATION, ""));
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

/**
 * The facts always come first. Posts follow newest first until the next one would go over the
 * budget. Links come from every post, including those cut for space.
 */
export function buildSaseKnowledge(facts: string, posts: readonly KnowledgePost[]): SaseKnowledge {
  const newestFirst = [...posts].sort((a, b) => b.createdAt - a.createdAt);
  const budget = KNOWLEDGE_TOKEN_BUDGET * CHARS_PER_TOKEN;
  const head = [START_MARKER, facts];
  const postLines: string[] = [];
  // Every line costs its length plus a newline; the blank line and heading come with the first.
  let length = [...head, END_MARKER].join("\n").length + `\n\n${POSTS_HEADING}`.length;
  for (const post of newestFirst) {
    const line = formatPost(post);
    if (length + line.length + 1 > budget) break;
    postLines.push(line);
    length += line.length + 1;
  }
  const posted = postLines.length > 0 ? ["", POSTS_HEADING, ...postLines] : [];
  const lines = [...head, ...posted, END_MARKER];
  return {
    block: lines.join("\n"),
    allowedLinks: collectLinks([facts, ...newestFirst.map((post) => post.text)]),
  };
}

function toPost(message: Message, channelName: string, pinned: boolean): KnowledgePost {
  return {
    id: message.id,
    channelName,
    createdAt: message.createdTimestamp,
    text: message.cleanContent,
    pinned,
  };
}

async function readChannelPosts(client: Client, channelId: string): Promise<KnowledgePost[]> {
  const channel = await client.channels.fetch(channelId);
  if (!channel?.isTextBased() || channel.isDMBased()) return [];
  // Only channels every member can read, so a misconfigured staff channel never reaches the model.
  if (!resolveAnswerChannel(channel).everyoneCanView) return [];

  const [latest, pins] = await Promise.all([
    channel.messages.fetch({ limit: LATEST_POSTS_PER_CHANNEL }),
    channel.messages.fetchPins(),
  ]);
  const name = channel.name;
  const pinnedIds = new Set(pins.items.map((pin) => pin.message.id));
  const byId = new Map<string, KnowledgePost>();
  for (const message of [...latest.values(), ...pins.items.map((pin) => pin.message)]) {
    byId.set(message.id, toPost(message, name, pinnedIds.has(message.id)));
  }
  return [...byId.values()].filter((post) => post.text.trim() !== "");
}

// Kept in memory on purpose: it is rebuilt from Discord at every startup, so a restart loses
// nothing. Questions read this copy, so answers never wait on Discord.
export class SaseKnowledgeCache {
  private knowledge: SaseKnowledge;

  constructor(
    private readonly facts: string,
    private readonly client: Client,
    private readonly channelIds: readonly string[],
  ) {
    this.knowledge = buildSaseKnowledge(facts, []);
  }

  current(): SaseKnowledge {
    return this.knowledge;
  }

  // On failure the last good copy stays.
  async refresh(): Promise<void> {
    const perChannel = await Promise.all(
      this.channelIds.map((channelId) => readChannelPosts(this.client, channelId)),
    );
    this.knowledge = buildSaseKnowledge(this.facts, perChannel.flat());
  }
}

// Keyed by its 10-minute slot, so a restart or a repeat scheduling keeps one job per slot.
export function nextKnowledgeRefresh(after: Date): OneOffJob {
  const runAt = new Date((Math.floor(after.getTime() / REFRESH_EVERY_MS) + 1) * REFRESH_EVERY_MS);
  return {
    kind: KNOWLEDGE_REFRESH_JOB,
    key: `${KNOWLEDGE_REFRESH_JOB}:${runAt.toISOString().slice(0, 16)}Z`,
    runAt,
  };
}

export interface SaseKnowledgeSetup {
  readonly knowledge: SaseKnowledgeCache;
  readonly jobs: Readonly<Record<string, JobHandler>>;
}

export async function setUpSaseKnowledge(
  { client, config, db, logger }: BotContext,
  now: Date = new Date(),
): Promise<SaseKnowledgeSetup> {
  const { announcements, bulletin, forms } = config.channels;
  const knowledge = new SaseKnowledgeCache(await loadSaseFacts(), client, [
    announcements,
    bulletin,
    forms,
  ]);
  await schedule(db, nextKnowledgeRefresh(now));

  // So answers have posts before the first slot. Reading channels needs a ready client.
  client.once(Events.ClientReady, () => {
    knowledge.refresh().catch((err: unknown) => {
      logger.warn("Could not load SASE knowledge at startup", { error: errorType(err) });
    });
  });

  return {
    knowledge,
    jobs: {
      [KNOWLEDGE_REFRESH_JOB]: async (job) => {
        // Queued first, so a failed refresh does not end the chain.
        await schedule(db, nextKnowledgeRefresh(job.runAt));
        await knowledge.refresh();
      },
    },
  };
}
