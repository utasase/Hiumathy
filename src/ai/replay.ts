// Local persona tuning (#11): reads past conversations from an export folder and picks the
// moments to replay through the model. It never connects to Discord and never writes files.

import { readdir } from "node:fs/promises";
import { join } from "node:path";

import {
  type ChatAttachment,
  type ChatMessage,
  type DisplayNames,
  type MessageFetcher,
  RECENT_MESSAGE_LIMIT,
} from "./context.ts";
import { isRecord } from "./model-client.ts";

const MOMENT_COUNT = 20;

const CHAT_MESSAGE_TYPES = new Set(["Default", "Reply"]);
const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;

export interface ExportChannel {
  readonly id: string;
  readonly name: string;
  // The channel's category, when the export has one: tells a staff "general" from a public one.
  readonly category?: string;
  // Oldest first.
  readonly messages: readonly ChatMessage[];
  readonly authorNames: ReadonlyMap<string, string>;
  // Bots' messages stay in the context but are never picked as questions.
  readonly botMessageIds: ReadonlySet<string>;
}

interface Moment {
  readonly channelName: string;
  readonly question: ChatMessage;
  // The last messages before the question in its channel, oldest first, as the bot fetches them.
  readonly recent: readonly ChatMessage[];
  // Looks up any message in the question's channel, standing in for fetching from Discord.
  readonly fetchMessage: MessageFetcher;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

// Names only the file: its contents are member messages.
class ExportFormatError extends Error {
  constructor(fileName: string) {
    super(`${fileName}: not a DiscordChatExporter channel export`);
    this.name = "ExportFormatError";
  }
}

// The only place that knows the export format (DiscordChatExporter JSON, one file per channel).
export function parseExportChannel(body: unknown, fileName: string): ExportChannel {
  const fail = (): never => {
    throw new ExportFormatError(fileName);
  };
  if (!isRecord(body) || !isRecord(body.channel) || !Array.isArray(body.messages)) return fail();
  const rawMessages: unknown[] = body.messages;
  const { id: channelId, name, category } = body.channel;
  if (!isString(channelId) || !isString(name)) return fail();

  const authorNames = new Map<string, string>();
  const botMessageIds = new Set<string>();
  const messages: ChatMessage[] = [];
  for (const raw of rawMessages) {
    if (!isRecord(raw) || !isRecord(raw.author)) return fail();
    const { id, type, content, timestamp, author, reference, attachments } = raw;
    if (!isString(type)) return fail();
    // Joins, pins and other system messages are not chat.
    if (!CHAT_MESSAGE_TYPES.has(type)) continue;
    const authorName = isString(author.nickname) ? author.nickname : author.name;
    if (!isString(id) || !isString(content) || !isString(timestamp)) return fail();
    if (!isString(author.id) || !isString(authorName)) return fail();
    const createdAt = Date.parse(timestamp);
    if (Number.isNaN(createdAt)) return fail();
    const files = Array.isArray(attachments) ? attachments : [];
    const parsedAttachments = files.map((file: unknown): ChatAttachment => {
      if (!isRecord(file) || !isString(file.fileName)) return fail();
      return { name: file.fileName, kind: IMAGE_FILE.test(file.fileName) ? "image" : "file" };
    });
    authorNames.set(author.id, authorName);
    if (author.isBot === true) botMessageIds.add(id);
    const replyToId =
      isRecord(reference) && isString(reference.messageId) ? reference.messageId : null;
    messages.push({
      id,
      channelId,
      createdAt,
      authorName,
      text: content,
      attachments: parsedAttachments,
      replyToId,
    });
  }
  messages.sort((a, b) => a.createdAt - b.createdAt);
  return {
    id: channelId,
    name,
    ...(isString(category) ? { category } : {}),
    messages,
    authorNames,
    botMessageIds,
  };
}

async function readExportFile(folder: string, fileName: string): Promise<ExportChannel> {
  // Read errors are real I/O problems and propagate as they are; only bad JSON is a bad export.
  const text = await Bun.file(join(folder, fileName)).text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ExportFormatError(fileName);
  }
  return parseExportChannel(body, fileName);
}

export async function readExportFolder(folder: string): Promise<ExportChannel[]> {
  const files = (await readdir(folder)).filter((file) => file.endsWith(".json")).sort();
  return Promise.all(files.map((file) => readExportFile(folder, file)));
}

// Only the channels being sent are named: a mention of any other channel could be private.
export function displayNames(
  everyChannel: readonly ExportChannel[],
  sent: readonly ExportChannel[],
): DisplayNames {
  return {
    users: new Map(everyChannel.flatMap((channel) => [...channel.authorNames])),
    roles: new Map(),
    channels: new Map(sent.map((channel) => [channel.id, channel.name])),
  };
}

function evenlySpaced<T>(items: readonly T[], count: number): T[] {
  if (items.length <= count) return [...items];
  return Array.from({ length: count }, (_, index) => {
    // count < items.length, so the index is always in range.
    return items[Math.floor((index * items.length) / count)] as T;
  });
}

interface Candidate {
  readonly channel: ExportChannel;
  readonly index: number;
  readonly message: ChatMessage;
  readonly fetchMessage: MessageFetcher;
}

/**
 * Picks moments spread across the export. Questions (text with a "?") come first; other
 * messages only fill up to `limit`. A channel's first message has no context, so it is skipped.
 */
export function pickMoments(channels: readonly ExportChannel[], limit = MOMENT_COUNT): Moment[] {
  const questions: Candidate[] = [];
  const others: Candidate[] = [];
  for (const channel of channels) {
    // One lookup per channel, shared by its moments.
    const byId = new Map(channel.messages.map((message) => [message.id, message]));
    const fetchMessage: MessageFetcher = async (id) => byId.get(id) ?? null;
    channel.messages.forEach((message, index) => {
      if (index === 0 || message.text.trim() === "" || channel.botMessageIds.has(message.id)) {
        return;
      }
      const candidate = { channel, index, message, fetchMessage };
      (message.text.includes("?") ? questions : others).push(candidate);
    });
  }
  const pickedQuestions = evenlySpaced(questions, limit);
  const picked = [...pickedQuestions, ...evenlySpaced(others, limit - pickedQuestions.length)];

  return picked
    .map(
      ({ channel, index, message, fetchMessage }): Moment => ({
        channelName: channel.name,
        question: message,
        recent: channel.messages.slice(Math.max(0, index - RECENT_MESSAGE_LIMIT), index),
        fetchMessage,
      }),
    )
    .sort((a, b) => a.question.createdAt - b.question.createdAt);
}
