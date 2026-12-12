import { describe, expect, test } from "bun:test";
import { GatewayIntentBits } from "discord.js";

import { createDiscordClient } from "../src/core/client.ts";

describe("createDiscordClient", () => {
  test("defaults allowedMentions to notify nobody", () => {
    const client = createDiscordClient();
    try {
      expect(client.options.allowedMentions).toEqual({
        parse: [],
        repliedUser: false,
      });
    } finally {
      void client.destroy();
    }
  });

  test("requests only the intents required by Hiumathy", () => {
    const client = createDiscordClient();
    try {
      const intents = client.options.intents;
      expect(intents.has(GatewayIntentBits.Guilds)).toBe(true);
      expect(intents.has(GatewayIntentBits.GuildMembers)).toBe(true);
      expect(intents.has(GatewayIntentBits.GuildMessages)).toBe(true);
      expect(intents.has(GatewayIntentBits.GuildVoiceStates)).toBe(true);
      expect(intents.has(GatewayIntentBits.MessageContent)).toBe(true);

      const expectedBitfield =
        GatewayIntentBits.Guilds |
        GatewayIntentBits.GuildMembers |
        GatewayIntentBits.GuildMessages |
        GatewayIntentBits.GuildVoiceStates |
        GatewayIntentBits.MessageContent;
      expect(intents.bitfield).toBe(expectedBitfield);
    } finally {
      void client.destroy();
    }
  });
});
