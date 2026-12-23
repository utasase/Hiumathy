import { ChannelType, type GuildTextBasedChannel, PermissionFlagsBits } from "discord.js";

const USER_COOLDOWN_MS = 20_000;
const CHANNEL_COOLDOWN_MS = 5_000;
const BARE_MENTION_QUESTION = "What do you think of this?";

export interface AnswerChannel {
  readonly channelId: string;
  readonly everyoneCanView: boolean;
}

export interface GateInput extends AnswerChannel {
  readonly botId: string;
  readonly botRoleId: string | undefined;
  readonly authorId: string;
  readonly authorIsBot: boolean;
  readonly isReply: boolean;
  readonly content: string;
  readonly now: number;
}

export type GateDecision =
  | { readonly action: "ignore" }
  | { readonly action: "cooldown" }
  | { readonly action: "answer"; readonly question: string };

export type IsChannelOn = (channelId: string) => Promise<boolean>;

const IGNORE: GateDecision = { action: "ignore" };
const COOLDOWN: GateDecision = { action: "cooldown" };

// A thread counts as its parent channel, so a switch or cooldown on the channel covers its threads.
export function answerChannelId(channel: {
  readonly id: string;
  readonly parentId?: string | null;
  isThread(): boolean;
}): string {
  return channel.isThread() && channel.parentId ? channel.parentId : channel.id;
}

// A private thread is private even in a public channel: only its members see it.
export function resolveAnswerChannel(channel: GuildTextBasedChannel): AnswerChannel {
  // With the parent uncached, the ID still comes from `parentId` but permissions are read from
  // the thread. That is safe: a thread's `permissionsFor` returns null without its parent, so the
  // gate stays closed.
  const target = channel.isThread() && channel.parent ? channel.parent : channel;
  const everyoneCanView =
    channel.type !== ChannelType.PrivateThread &&
    (target.permissionsFor(channel.guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel) ??
      false);
  return { channelId: answerChannelId(channel), everyoneCanView };
}

// People often ping the bot's managed role instead of the bot itself.
function stripBotMentions(content: string, botId: string, botRoleId: string | undefined): string {
  const tags = [`<@${botId}>`, `<@!${botId}>`, ...(botRoleId ? [`<@&${botRoleId}>`] : [])];
  const stripped = tags.reduce((text, tag) => text.replaceAll(tag, " "), content);
  return stripped.replace(/\s+/g, " ").trim();
}

// Cooldowns are kept in memory: they last seconds, so losing them on restart is harmless.
export class ReplyGate {
  private readonly lastQuestionByUser = new Map<string, number>();
  private readonly lastAnswerByChannel = new Map<string, number>();

  constructor(private readonly isChannelOn: IsChannelOn) {}

  // Assumes the caller already confirmed the bot was mentioned (#2). An "answer" reserves both
  // cooldown slots, so call this once per message.
  async check(input: GateInput): Promise<GateDecision> {
    if (input.authorIsBot || !input.everyoneCanView) {
      return IGNORE;
    }
    if (!(await this.isChannelOn(input.channelId))) {
      return IGNORE;
    }

    const question = stripBotMentions(input.content, input.botId, input.botRoleId);
    if (question === "" && !input.isReply) {
      return IGNORE;
    }

    const lastQuestion = this.lastQuestionByUser.get(input.authorId);
    const lastAnswer = this.lastAnswerByChannel.get(input.channelId);
    if (
      (lastQuestion !== undefined && input.now - lastQuestion < USER_COOLDOWN_MS) ||
      (lastAnswer !== undefined && input.now - lastAnswer < CHANNEL_COOLDOWN_MS)
    ) {
      return COOLDOWN;
    }

    this.lastQuestionByUser.set(input.authorId, input.now);
    this.lastAnswerByChannel.set(input.channelId, input.now);
    return { action: "answer", question: question || BARE_MENTION_QUESTION };
  }
}
