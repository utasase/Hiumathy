import { Client, GatewayIntentBits, type MessageMentionOptions, Partials } from "discord.js";

export const REQUIRED_INTENTS = [
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMembers,
  GatewayIntentBits.GuildMessages,
  GatewayIntentBits.GuildVoiceStates,
  GatewayIntentBits.MessageContent,
] as const;

export const DEFAULT_ALLOWED_MENTIONS: Readonly<MessageMentionOptions> = {
  parse: [],
  repliedUser: false,
};

export function createDiscordClient(): Client {
  return new Client({
    intents: [...REQUIRED_INTENTS],
    allowedMentions: {
      parse: [...(DEFAULT_ALLOWED_MENTIONS.parse ?? [])],
      repliedUser: DEFAULT_ALLOWED_MENTIONS.repliedUser,
    },
    partials: [Partials.Message, Partials.Channel],
  });
}
