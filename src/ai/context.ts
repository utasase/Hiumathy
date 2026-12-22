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

/**
 * Walks the reply chain back from the message being asked about. Messages already in
 * `alreadyFetched` are reused so a chain inside the recent batch costs no extra API calls.
 */
export async function collectReplyChain(
  askedAbout: ChatMessage,
  alreadyFetched: readonly ChatMessage[],
  fetchMessage: (id: string) => Promise<ChatMessage | null>,
): Promise<ChatMessage[]> {
  const known = new Map(alreadyFetched.map((message) => [message.id, message]));
  const chain = [askedAbout];
  let current = askedAbout;
  while (chain.length < REPLY_CHAIN_LIMIT && current.replyToId !== null) {
    const parent = known.get(current.replyToId) ?? (await fetchMessage(current.replyToId));
    if (parent === null || parent.channelId !== askedAbout.channelId) break;
    chain.unshift(parent);
    current = parent;
  }
  return chain;
}

/**
 * Formats the chat for the model inside start/end markers so it reads as quoted material.
 * When over budget, the oldest recent chat goes first, then the oldest of the reply chain;
 * the message being asked about and the question always stay.
 */
export function buildConversationContext(input: ConversationInput): string {
  const { question, names } = input;
  const askedAbout = input.replyChain.at(-1);
  const ancestors = input.replyChain.slice(0, -1).map((message) => formatLine(message, names));
  const chainIds = new Set(input.replyChain.map((message) => message.id));
  const recent = input.recent
    .filter(
      (message) =>
        message.channelId === question.channelId &&
        message.createdAt < question.createdAt &&
        message.id !== question.id,
    )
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
    lines.push("Question:", formatLine(question, names), END_MARKER);
    return lines.join("\n");
  };

  let context = render();
  while (estimateTokens(context) > CONTEXT_TOKEN_BUDGET) {
    if (recent.length > 0) recent.shift();
    else if (ancestors.length > 0) ancestors.shift();
    else break;
    context = render();
  }
  return context;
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
  return `${message.authorName}: ${body}`;
}

function readableText(text: string, names: DisplayNames): string {
  return (
    text
      .replace(/<@!?(\d+)>/g, (_, id: string) => `@${names.users.get(id) ?? "unknown-user"}`)
      .replace(/<@&(\d+)>/g, (_, id: string) => `@${names.roles.get(id) ?? "unknown-role"}`)
      .replace(/<#(\d+)>/g, (_, id: string) => `#${names.channels.get(id) ?? "unknown-channel"}`)
      .replace(/<a?:(\w+):\d+>/g, ":$1:")
      .replaceAll(START_MARKER, "")
      .replaceAll(END_MARKER, "")
      // One line per message, so chat cannot fake another speaker's line.
      .replace(/\s+/g, " ")
      .trim()
  );
}
