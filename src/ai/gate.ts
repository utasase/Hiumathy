import { ChannelType, type GuildTextBasedChannel, PermissionFlagsBits } from "discord.js";

export const USER_COOLDOWN_MS = 20_000;
export const CHANNEL_COOLDOWN_MS = 5_000;
export const BARE_MENTION_QUESTION = "What do you think of this?";

export interface AnswerChannel {
  readonly channelId: string;
  readonly everyoneCanView: boolean;
}

export interface GateInput extends AnswerChannel {
  readonly botId: string;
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

// A thread counts as its parent channel, except a private thread, which only its members see.
export function resolveAnswerChannel(channel: GuildTextBasedChannel): AnswerChannel {
  const target = channel.isThread() && channel.parent ? channel.parent : channel;
  const everyoneCanView =
    channel.type !== ChannelType.PrivateThread &&
    (target.permissionsFor(channel.guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel) ??
      false);
  return { channelId: target.id, everyoneCanView };
}

function stripBotMention(content: string, botId: string): string {
  return content.replaceAll(`<@${botId}>`, "").replaceAll(`<@!${botId}>`, "").trim();
}

// Cooldowns are kept in memory: they last seconds, so losing them on restart is harmless.
export class ReplyGate {
  private readonly lastQuestionByUser = new Map<string, number>();
  private readonly lastAnswerByChannel = new Map<string, number>();

  constructor(private readonly isChannelOn: IsChannelOn) {}

  async check(input: GateInput): Promise<GateDecision> {
    if (input.authorIsBot || !input.everyoneCanView) {
      return IGNORE;
    }
    if (!(await this.isChannelOn(input.channelId))) {
      return IGNORE;
    }

    const question = stripBotMention(input.content, input.botId);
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
