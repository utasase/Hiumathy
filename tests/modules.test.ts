import { describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { type Client, Events, type Message } from "discord.js";
import { drizzle } from "drizzle-orm/bun-sql";

import { createDiscordClient } from "../src/core/client.ts";
import { ALL_MODULES, loadConfig } from "../src/core/config.ts";
import { createLogger } from "../src/core/logger.ts";
import * as schema from "../src/core/schema.ts";

import { aiModule } from "../src/ai/index.ts";
import { announcementsModule } from "../src/announcements/index.ts";
import { meetingsModule } from "../src/meetings/index.ts";
import { pointsModule } from "../src/points/index.ts";
import { registryModule } from "../src/registry/index.ts";

function makeConfig() {
  return loadConfig({
    HIUMATHY_TOKEN: "fake-token",
    DATABASE_URL: "postgres://postgres:postgres@localhost:5432/hiumathy",
    LLM_BASE_URL: "https://api.example.com/v1",
    LLM_MODEL: "test-model",
    OFFICERS_ROLE_ID: "100000000000000001",
    MEMBERS_ROLE_ID: "100000000000000002",
    ACTION_LOG_CHANNEL_ID: "100000000000000003",
    ANNOUNCEMENTS_CHANNEL_ID: "100000000000000004",
    ANNOUNCEMENT_SCREENING_CHANNEL_ID: "100000000000000005",
    SASE_BULLETIN_CHANNEL_ID: "100000000000000007",
    SASE_FORMS_CHANNEL_ID: "100000000000000008",
    HOUSE_ROLE_IDS: "pokemon:100000000000000010",
  });
}

function mockModuleRegistrationDatabase() {
  const db = drizzle.mock({ schema });
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property === "update") {
        return () => ({ set: () => ({ where: async () => [] }) });
      }
      if (property === "select") {
        return () => ({ from: () => ({ where: async () => [] }) });
      }
      if (property === "insert") {
        return () => ({
          values: () => ({ onConflictDoNothing: () => ({ returning: async () => [] }) }),
        });
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

describe("feature module stubs", () => {
  test("cover all configured module names and register cleanly", async () => {
    const modules = [aiModule, registryModule, pointsModule, announcementsModule, meetingsModule];
    expect(modules.map((mod) => mod.name)).toEqual([...ALL_MODULES]);

    const config = makeConfig();

    const logs: string[] = [];
    const client = createDiscordClient();
    try {
      for (const mod of modules) {
        await mod.register({
          client,
          config,
          db: mockModuleRegistrationDatabase(),
          logger: createLogger(mod.name, (_level, line) => logs.push(line)),
        });
      }
    } finally {
      await client.destroy();
    }

    expect(logs).toHaveLength(6);
    expect(logs[0]).toContain("[ai] AI module registered");
    expect(logs[1]).toContain("[registry] Registry module registered");
    expect(logs[2]).toContain("[registry] Paid-member sync is off");
    expect(logs[3]).toContain("[points] Points module registered");
    expect(logs[4]).toContain("[announcements] Announcements module registered");
    expect(logs[5]).toContain("[meetings] Meetings module registered");
  });

  test("does not fetch partial message updates outside the screening channel", async () => {
    const eventClient = new EventEmitter();
    const client = eventClient as unknown as Client;
    const partialMessage = {
      channelId: "100000000000000006",
      partial: true,
      fetch: mock(async () => ({ channelId: "100000000000000006" })),
    } as unknown as Message;

    await announcementsModule.register({
      client,
      config: makeConfig(),
      db: mockModuleRegistrationDatabase(),
      logger: createLogger("announcements-test", () => {}),
    });

    eventClient.emit(Events.MessageUpdate, partialMessage, partialMessage);
    expect(partialMessage.fetch).not.toHaveBeenCalled();
  });
});
