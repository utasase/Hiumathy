import type { ModelRequest } from "./model-client.ts";

export type ChatAttachment = {
  name: string;
  kind: "image" | "file";
};

export type ChatMessage = {
  id: string;
  channelId: string;
  createdAt: number;
  authorName: string;
  text: string;
  attachments: ChatAttachment[];
  replyToId: string | null;
};

export type DisplayNames = {
  users: ReadonlyMap<string, string>;
  roles: ReadonlyMap<string, string>;
  channels: ReadonlyMap<string, string>;
};

export type ConversationInput = {
  question: ChatMessage;
  /** Oldest first, ending with the message being asked about; empty if the question is no reply. */
  replyChain: readonly ChatMessage[];
  recent: readonly ChatMessage[];
  names: DisplayNames;
};

export const REPLY_CHAIN_LIMIT = 5;
export const RECENT_MESSAGE_LIMIT = 20;
export const CONTEXT_TOKEN_BUDGET = 3000;

const CHARS_PER_TOKEN = 4;
const START_MARKER = "<<<CHAT LOG START>>>";
const END_MARKER = "<<<CHAT LOG END>>>";

// One mixed class, so a removed run never leaves brackets on both sides to join into a new one.
const ANGLE_BRACKET_RUN = /[<>‹›«»〈〉《》⟨⟩⟪⟫❮❯⦑⦒\u2329\u232a]{3,}/gu;

/**
 * Walks the reply chain back from the message being asked about. Messages already in
 * `alreadyFetched` are reused so a chain inside the recent batch costs no extra API calls.
 */
export async function collectReplyChain(
  askedAbout: ChatMessage,
  alreadyFetched: readonly ChatMessage[],
  fetchMessage: (id: string) => Promise<ChatMessage | null>,
): Promise<ChatMessage[]> {
  // discord.js rejects for a deleted or unreadable message; that only ends the chain.
  const fetchOrNull = (id: string): Promise<ChatMessage | null> =>
    fetchMessage(id).catch(() => null);
  const known = new Map(alreadyFetched.map((message) => [message.id, message]));
  const chain = [askedAbout];
  let current = askedAbout;
  while (chain.length < REPLY_CHAIN_LIMIT && current.replyToId !== null) {
    const parent = known.get(current.replyToId) ?? (await fetchOrNull(current.replyToId));
    if (parent === null || parent.channelId !== askedAbout.channelId) break;
    chain.unshift(parent);
    current = parent;
  }
  return chain;
}

/**
 * Formats the chat for the model inside start/end markers so it reads as quoted material.
 * The question itself is not rendered (the caller adds it after the context), but it counts
 * toward the budget. When over budget, the oldest recent chat goes first, then the oldest of
 * the reply chain; the message being asked about always stays.
 */
export function buildConversationContext(input: ConversationInput): string {
  const { question, names } = input;
  const isFromThisChannelBefore = (message: ChatMessage): boolean =>
    message.channelId === question.channelId && message.createdAt < question.createdAt;
  const replyChain = trustedChainSuffix(input.replyChain, isFromThisChannelBefore);
  const askedAbout = replyChain.at(-1);
  const ancestors = replyChain.slice(0, -1).map((message) => formatLine(message, names));
  const chainIds = new Set(replyChain.map((message) => message.id));
  const recent = input.recent
    .filter(isFromThisChannelBefore)
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(-RECENT_MESSAGE_LIMIT)
    .filter((message) => !chainIds.has(message.id))
    .map((message) => formatLine(message, names));

  const render = (): string => {
    const lines = [START_MARKER];
    if (recent.length > 0) lines.push("Recent chat:", ...recent);
    if (ancestors.length > 0) lines.push("Reply chain:", ...ancestors);
    if (askedAbout !== undefined) {
      lines.push("Message being asked about:", formatLine(askedAbout, names));
    }
    lines.push(END_MARKER);
    return lines.join("\n");
  };

  const questionTokens = estimateTokens(formatLine(question, names));
  let context = render();
  while (estimateTokens(context) + questionTokens > CONTEXT_TOKEN_BUDGET) {
    if (recent.length > 0) recent.shift();
    else if (ancestors.length > 0) ancestors.shift();
    else break;
    context = render();
  }
  return context;
}

export type MessageFetcher = (id: string) => Promise<ChatMessage | null>;

export interface ModelRequestInput {
  readonly question: ChatMessage;
  // The latest messages before the question in its channel, as fetched for it.
  readonly recent: readonly ChatMessage[];
  readonly fetchMessage: MessageFetcher;
  readonly names: DisplayNames;
  // Persona and SASE knowledge.
  readonly system: string;
}

/** Everything the model is sent for one question: shared by the bot (#2) and the replay (#11). */
export async function buildModelRequest(input: ModelRequestInput): Promise<ModelRequest> {
  const { question, recent, fetchMessage, names, system } = input;
  const { replyToId } = question;
  const askedAbout =
    replyToId === null
      ? null
      : (recent.find((message) => message.id === replyToId) ??
        (await fetchMessage(replyToId).catch(() => null)));
  const replyChain =
    askedAbout === null ? [] : await collectReplyChain(askedAbout, recent, fetchMessage);
  return {
    channelId: question.channelId,
    system,
    context: buildConversationContext({ question, replyChain, recent, names }),
    asker: sanitizeChatText(question.authorName),
    question: sanitizeChatText(readableText(question.text, names)),
  };
}

// Private-channel messages must never reach the model, so the chain stops at the first
// message (from the newest back) that is not from this channel and from before the question.
function trustedChainSuffix(
  chain: readonly ChatMessage[],
  isAllowed: (message: ChatMessage) => boolean,
): ChatMessage[] {
  const firstBlocked = chain.findLastIndex((message) => !isAllowed(message));
  return chain.slice(firstBlocked + 1);
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function formatLine(message: ChatMessage, names: DisplayNames): string {
  const attachments = message.attachments.map(
    (attachment) => `[${attachment.kind}: ${attachment.name}]`,
  );
  const body = [readableText(message.text, names), ...attachments]
    .filter((part) => part !== "")
    .join(" ");
  return sanitizeChatText(`${message.authorName}: ${body}`);
}

function readableText(text: string, names: DisplayNames): string {
  return text
    .replace(/<@!?(\d+)>/g, (_, id: string) => `@${names.users.get(id) ?? "unknown-user"}`)
    .replace(/<@&(\d+)>/g, (_, id: string) => `@${names.roles.get(id) ?? "unknown-role"}`)
    .replace(/<#(\d+)>/g, (_, id: string) => `#${names.channels.get(id) ?? "unknown-channel"}`)
    .replace(/<a?:(\w+):\d+>/g, ":$1:");
}

/**
 * Makes chat text safe to place between the markers: one line (so it cannot fake another
 * speaker's line) with no run of three angle brackets or lookalikes (so it can never form, or
 * look like, a marker).
 */
export function sanitizeChatText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/\s+/g, " ")
    .replace(ANGLE_BRACKET_RUN, "")
    .replace(/\s+/g, " ")
    .trim();
}
