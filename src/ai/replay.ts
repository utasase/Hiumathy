// Local persona tuning (#11): replays past conversations from an export folder through the
// model and prints the answers. It never connects to Discord and never writes files.
//
//   bun run src/ai/replay.ts <export folder> --channels <name or id>[,...]

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { loadLlmConfig } from "../core/config.ts";
import { createLogger } from "../core/logger.ts";

import {
  buildModelRequest,
  type ChatAttachment,
  type ChatMessage,
  type DisplayNames,
  type MessageFetcher,
  RECENT_MESSAGE_LIMIT,
  sanitizeChatText,
} from "./context.ts";
import { buildSaseKnowledge, loadSaseFacts } from "./knowledge.ts";
import { createModelClient, type ModelClient, type ModelResult } from "./model-client.ts";
import { loadPersona } from "./persona.ts";

export const MOMENT_COUNT = 20;

const CHAT_MESSAGE_TYPES = new Set(["Default", "Reply"]);
const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;
const USAGE = "Usage: bun run src/ai/replay.ts <export folder> --channels <name or id>[,...]";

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

export interface Moment {
  readonly channelName: string;
  readonly question: ChatMessage;
  // The last messages before the question in its channel, oldest first, as the bot fetches them.
  readonly recent: readonly ChatMessage[];
  // Looks up any message in the question's channel, standing in for fetching from Discord.
  readonly fetchMessage: MessageFetcher;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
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

interface Candidate {
  readonly channel: ExportChannel;
  readonly index: number;
}

/**
 * Picks moments spread across the export. Questions (text with a "?") come first; other
 * messages only fill up to `limit`. A channel's first message has no context, so it is skipped.
 */
export function pickMoments(channels: readonly ExportChannel[], limit = MOMENT_COUNT): Moment[] {
  const questions: Candidate[] = [];
  const others: Candidate[] = [];
  for (const channel of channels) {
    channel.messages.forEach((message, index) => {
      if (index === 0 || message.text.trim() === "" || channel.botMessageIds.has(message.id)) {
        return;
      }
      (message.text.includes("?") ? questions : others).push({ channel, index });
    });
  }
  const pickedQuestions = evenlySpaced(questions, limit);
  const picked = [...pickedQuestions, ...evenlySpaced(others, limit - pickedQuestions.length)];

  // One lookup per channel, shared by its moments.
  const fetchers = new Map(
    channels.map((channel): [ExportChannel, MessageFetcher] => {
      const byId = new Map(channel.messages.map((message) => [message.id, message]));
      return [channel, async (id) => byId.get(id) ?? null];
    }),
  );
  return picked
    .map(({ channel, index }): Moment => {
      const question = channel.messages[index] as ChatMessage;
      return {
        channelName: channel.name,
        question,
        recent: channel.messages.slice(Math.max(0, index - RECENT_MESSAGE_LIMIT), index),
        fetchMessage: fetchers.get(channel) as MessageFetcher,
      };
    })
    .sort((a, b) => a.question.createdAt - b.question.createdAt);
}

export interface ReplayOptions {
  readonly moments: readonly Moment[];
  readonly names: DisplayNames;
  readonly system: string;
  readonly model: ModelClient;
  readonly write: (line: string) => void;
  readonly now?: () => number;
}

function describeAnswer(result: Exclude<ModelResult, { kind: "paused" }>): string {
  return result.kind === "reply" ? `Answer: ${result.text}` : `Answer (offline): ${result.text}`;
}

export async function replay(options: ReplayOptions): Promise<void> {
  const { moments, names, system, model, write } = options;
  const now = options.now ?? (() => performance.now());
  for (const [index, { channelName, question, recent, fetchMessage }] of moments.entries()) {
    const request = await buildModelRequest({ question, recent, fetchMessage, names, system });
    write(
      `[${index + 1}/${moments.length}] #${channelName} ${question.authorName}: ${sanitizeChatText(question.text)}`,
    );
    const startedAt = now();
    const result = await model.ask(request);
    if (result.kind === "paused") {
      write(
        "Stopped: the model is backing off after repeated failures. Try again in a few minutes.",
      );
      return;
    }
    write(describeAnswer(result));
    write(`Time: ${Math.round(now() - startedAt)} ms`);
    write("");
  }
}

export interface ReplayDependencies {
  readonly write: (line: string) => void;
  readonly createModel: () => ModelClient;
  readonly loadSystemPrompt: () => Promise<string>;
}

function readArgs(args: readonly string[]): { folder?: string; channels?: string[] } | null {
  let parsed: { positionals: string[]; values: { channels?: string } };
  try {
    parsed = parseArgs({
      args: [...args],
      options: { channels: { type: "string" } },
      allowPositionals: true,
    });
  } catch {
    return null;
  }
  const { positionals, values } = parsed;
  if (positionals.length > 1) return null;
  const channels = values.channels
    ?.split(",")
    .map((name) => name.trim().replace(/^#/, ""))
    .filter((name) => name !== "");
  return { folder: positionals[0], channels };
}

function describeChannel(channel: ExportChannel): string {
  const category = channel.category === undefined ? "" : ` in ${channel.category}`;
  return `#${channel.name}${category} (${channel.id})`;
}

function isMissingFile(err: unknown): boolean {
  return isRecord(err) && err.code === "ENOENT";
}

/**
 * The private-channel rule (AGENTS.md) cannot be checked from an export, so the person running
 * the replay names the public channels to send; nothing is sent until they do.
 */
export async function runReplay(
  args: readonly string[],
  deps: ReplayDependencies,
): Promise<number> {
  const { write } = deps;
  const parsed = readArgs(args);
  if (parsed === null || parsed.folder === undefined) {
    write(USAGE);
    return 1;
  }
  const { folder, channels: wanted } = parsed;
  let channels: ExportChannel[];
  try {
    channels = await readExportFolder(folder);
  } catch (err) {
    if (!isMissingFile(err)) throw err;
    write(USAGE);
    write(`Export folder not found: ${folder}`);
    return 1;
  }
  if (wanted === undefined || wanted.length === 0) {
    const found = channels.map(describeChannel).join(", ");
    write(`Channels in this export: ${found}`);
    write(
      "Name the public channels to send with --channels <name or id>[,...]. Never send private or staff channels.",
    );
    return 1;
  }
  const selected: ExportChannel[] = [];
  for (const name of wanted) {
    const byId = channels.find((candidate) => candidate.id === name);
    // Names are not unique: a staff category can hold its own "general".
    const matches = byId === undefined ? channels.filter((c) => c.name === name) : [byId];
    const [channel] = matches;
    if (channel === undefined) {
      write(`No channel named ${name} in this export.`);
      return 1;
    }
    if (matches.length > 1) {
      write(`More than one channel is named ${name}. Pick one by ID with --channels:`);
      for (const match of matches) write(`  ${describeChannel(match)}`);
      return 1;
    }
    if (!selected.includes(channel)) selected.push(channel);
  }

  const model = deps.createModel();
  const system = await deps.loadSystemPrompt();
  write(`Sending these channels to the model: ${selected.map(describeChannel).join(", ")}`);
  write("");
  await replay({
    moments: pickMoments(selected),
    names: displayNames(channels),
    system,
    model,
    write,
  });
  return 0;
}

// The bot's system prompt before any announcements are read; no posts are fetched here.
async function loadSystemPrompt(): Promise<string> {
  const knowledge = buildSaseKnowledge(await loadSaseFacts(), []);
  return [await loadPersona(), knowledge.block].join("\n\n");
}

if (import.meta.main) {
  const exitCode = await runReplay(process.argv.slice(2), {
    write: (line) => console.log(line),
    createModel: () =>
      createModelClient({ llm: loadLlmConfig(process.env), logger: createLogger("replay") }),
    loadSystemPrompt,
  });
  process.exit(exitCode);
}
