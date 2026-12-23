// Local persona tuning (#11): replays past conversations from an export folder through the
// model and prints the answers. It never connects to Discord and never writes files.
//
//   bun run src/ai/replay.ts <export folder>

import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { createLogger } from "../core/logger.ts";

import {
  buildConversationContext,
  type ChatMessage,
  collectReplyChain,
  type DisplayNames,
  RECENT_MESSAGE_LIMIT,
  sanitizeChatText,
} from "./context.ts";
import { buildSaseKnowledge, loadSaseFacts } from "./knowledge.ts";
import { createModelClient, type ModelClient, type ModelResult } from "./model-client.ts";

export const MOMENT_COUNT = 20;

export interface ExportChannel {
  readonly id: string;
  readonly name: string;
  // Oldest first.
  readonly messages: readonly ChatMessage[];
  readonly authorNames: ReadonlyMap<string, string>;
}

export interface Moment {
  readonly channelName: string;
  readonly question: ChatMessage;
  // The last messages before the question in its channel, oldest first, as the bot fetches them.
  readonly recent: readonly ChatMessage[];
  // Every message before the question in its channel: where reply chains are looked up.
  readonly earlier: readonly ChatMessage[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

class ExportFormatError extends Error {
  constructor() {
    super("Not a DiscordChatExporter channel export");
    this.name = "ExportFormatError";
  }
}

// The only place that knows the export format (DiscordChatExporter JSON, one file per channel).
export function parseExportChannel(body: unknown): ExportChannel {
  if (!isRecord(body) || !isRecord(body.channel) || !Array.isArray(body.messages)) {
    throw new ExportFormatError();
  }
  const { id: channelId, name } = body.channel;
  if (!isString(channelId) || !isString(name)) throw new ExportFormatError();

  const authorNames = new Map<string, string>();
  const messages = body.messages.map((raw: unknown): ChatMessage => {
    if (!isRecord(raw) || !isRecord(raw.author)) throw new ExportFormatError();
    const { id, content, timestamp, author, reference } = raw;
    const authorName = isString(author.nickname) ? author.nickname : author.name;
    if (!isString(id) || !isString(content) || !isString(timestamp)) throw new ExportFormatError();
    if (!isString(author.id) || !isString(authorName)) throw new ExportFormatError();
    const createdAt = Date.parse(timestamp);
    if (Number.isNaN(createdAt)) throw new ExportFormatError();
    authorNames.set(author.id, authorName);
    const replyToId =
      isRecord(reference) && isString(reference.messageId) ? reference.messageId : null;
    return { id, channelId, createdAt, authorName, text: content, attachments: [], replyToId };
  });
  messages.sort((a, b) => a.createdAt - b.createdAt);
  return { id: channelId, name, messages, authorNames };
}

export async function readExportFolder(folder: string): Promise<ExportChannel[]> {
  const files = (await readdir(folder)).filter((file) => file.endsWith(".json")).sort();
  return Promise.all(
    files.map(async (file) => parseExportChannel(await Bun.file(join(folder, file)).json())),
  );
}

export function displayNames(channels: readonly ExportChannel[]): DisplayNames {
  return {
    users: new Map(channels.flatMap((channel) => [...channel.authorNames])),
    roles: new Map(),
    channels: new Map(channels.map((channel) => [channel.id, channel.name])),
  };
}

function evenlySpaced<T>(items: readonly T[], count: number): T[] {
  if (items.length <= count) return [...items];
  return Array.from({ length: count }, (_, index) => {
    // count < items.length, so the index is always in range.
    return items[Math.floor((index * items.length) / count)] as T;
  });
}

/**
 * Picks moments spread across the export. Questions (text with a "?") come first; other
 * messages only fill up to `limit`. A channel's first message has no context, so it is skipped.
 */
export function pickMoments(channels: readonly ExportChannel[], limit = MOMENT_COUNT): Moment[] {
  const candidates = channels.flatMap((channel) =>
    channel.messages
      .map((question, index) => ({
        channelName: channel.name,
        question,
        recent: channel.messages.slice(Math.max(0, index - RECENT_MESSAGE_LIMIT), index),
        earlier: channel.messages.slice(0, index),
      }))
      .filter((moment) => moment.recent.length > 0 && moment.question.text.trim() !== ""),
  );
  const isQuestion = (moment: Moment): boolean => moment.question.text.includes("?");
  const questions = evenlySpaced(candidates.filter(isQuestion), limit);
  const others = evenlySpaced(
    candidates.filter((moment) => !isQuestion(moment)),
    limit - questions.length,
  );
  return [...questions, ...others].sort((a, b) => a.question.createdAt - b.question.createdAt);
}

export interface ReplayOptions {
  readonly moments: readonly Moment[];
  readonly names: DisplayNames;
  readonly system: string;
  readonly model: ModelClient;
  readonly write: (line: string) => void;
  readonly now?: () => number;
}

function describeAnswer(result: ModelResult): string {
  switch (result.kind) {
    case "reply":
      return `Answer: ${result.text}`;
    case "offline":
      return `Answer (offline): ${result.text}`;
    case "paused":
      return "Answer (paused): the model is backing off after failures";
  }
}

export async function replay(options: ReplayOptions): Promise<void> {
  const { moments, names, system, model, write } = options;
  const now = options.now ?? (() => performance.now());
  for (const [index, { channelName, question, recent, earlier }] of moments.entries()) {
    const byId = new Map(earlier.map((message) => [message.id, message]));
    const askedAbout = question.replyToId === null ? undefined : byId.get(question.replyToId);
    const replyChain =
      askedAbout === undefined
        ? []
        : await collectReplyChain(askedAbout, recent, async (id) => byId.get(id) ?? null);
    const context = buildConversationContext({ question, replyChain, recent, names });
    const questionText = sanitizeChatText(question.text);

    write(
      `[${index + 1}/${moments.length}] #${channelName} ${question.authorName}: ${questionText}`,
    );
    const startedAt = now();
    const result = await model.ask({
      channelId: question.channelId,
      system,
      context,
      asker: question.authorName,
      question: questionText,
    });
    write(describeAnswer(result));
    write(`Time: ${Math.round(now() - startedAt)} ms`);
    write("");
  }
}

function readRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") {
    throw new Error(`${name} is required`);
  }
  return value;
}

async function main(folder: string | undefined): Promise<void> {
  if (folder === undefined) {
    console.error("Usage: bun run src/ai/replay.ts <export folder>");
    process.exit(1);
  }
  const apiKey = process.env.LLM_API_KEY?.trim() || undefined;
  const model = createModelClient({
    llm: {
      baseUrl: readRequiredEnv("LLM_BASE_URL"),
      model: readRequiredEnv("LLM_MODEL"),
      ...(apiKey !== undefined ? { apiKey } : {}),
    },
    logger: createLogger("replay"),
  });
  const channels = await readExportFolder(folder);
  await replay({
    moments: pickMoments(channels),
    names: displayNames(channels),
    // The bot's system prompt before any announcements are read; no posts are fetched here.
    system: buildSaseKnowledge(await loadSaseFacts(), []).block,
    model,
    write: (line) => console.log(line),
  });
}

if (import.meta.main) {
  await main(process.argv[2]);
}
