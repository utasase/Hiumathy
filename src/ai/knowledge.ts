import { fileURLToPath } from "node:url";
import { type Client, Events } from "discord.js";

import { errorType, type Logger } from "../core/logger.ts";
import type { BotContext, ModuleSetup } from "../core/module.ts";
import { chicagoDate, nextChicagoTime, type OneOffJob, schedule } from "../core/scheduler.ts";

import { sanitizeChatText } from "./context.ts";
import { type ChannelRead, readChannel } from "./knowledge-source.ts";
import { readPromptFile } from "./prompt-file.ts";

const REFRESH_JOB = "sase-knowledge";
const RESEED_JOB = "sase-knowledge-reseed";
const RESEED_HOUR = 5;
const KNOWLEDGE_CHAR_BUDGET = 6000;
const MAX_POST_CHARS = 1000;
const REFRESH_EVERY_MS = 10 * 60_000;
const START_MARKER = "<<<SASE KNOWLEDGE START>>>";
const END_MARKER = "<<<SASE KNOWLEDGE END>>>";
const POSTS_HEADING = "Recent posts, newest first:";
const FACTS_PATH = fileURLToPath(new URL("./sase-facts.md", import.meta.url));

export const LINK_PATTERN = /https?:\/\/[^\s<>"'`]+/g;
const TRAILING_MARKUP = /[*_~|.,;:!?]$/;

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
  return readPromptFile(FACTS_PATH);
}

function count(text: string, char: string): number {
  return text.split(char).length - 1;
}

// A `)` the URL itself opened, as in `wiki/A_(b)`, is part of it.
function hasUnmatchedCloseParen(link: string): boolean {
  return link.endsWith(")") && count(link, ")") > count(link, "(");
}

// Strips markdown and punctuation that end a sentence.
export function trimLink(link: string): string {
  let trimmed = link;
  while (TRAILING_MARKUP.test(trimmed) || hasUnmatchedCloseParen(trimmed)) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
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

interface KnowledgeChannel {
  readonly name: string;
  readonly id: string;
}

interface SaseKnowledgeCacheOptions {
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

  // Each channel is read on its own: one that fails keeps its last posts, one that is deleted,
  // hidden or private loses them.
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
        if ("unreachable" in read) {
          this.postsByChannel.delete(channel.name);
          logger.warn("Skipped a SASE knowledge channel", {
            channel: channel.name,
            code: read.unreachable,
          });
        } else if ("skipped" in read) {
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

export async function setUpSaseKnowledge(
  { client, config, db, logger }: BotContext,
  now: Date = new Date(),
): Promise<Required<Pick<ModuleSetup, "jobs">> & { readonly knowledge: SaseKnowledgeCache }> {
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
