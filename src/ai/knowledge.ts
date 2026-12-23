import { fileURLToPath } from "node:url";

import { chicagoDate } from "../core/scheduler.ts";

import { sanitizeChatText } from "./context.ts";

const KNOWLEDGE_CHAR_BUDGET = 6000;
const MAX_POST_CHARS = 1000;
const START_MARKER = "<<<SASE KNOWLEDGE START>>>";
const END_MARKER = "<<<SASE KNOWLEDGE END>>>";
const POSTS_HEADING = "Recent posts, newest first:";
const FACTS_PATH = fileURLToPath(new URL("./sase-facts.md", import.meta.url));

const LINK_PATTERN = /https?:\/\/[^\s<>"'`]+/g;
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
  return (await Bun.file(FACTS_PATH).text()).trim();
}

function count(text: string, char: string): number {
  return text.split(char).length - 1;
}

// A `)` the URL itself opened, as in `wiki/A_(b)`, is part of it.
function hasUnmatchedCloseParen(link: string): boolean {
  return link.endsWith(")") && count(link, ")") > count(link, "(");
}

// Strips markdown and punctuation that end a sentence.
function trimLink(link: string): string {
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
