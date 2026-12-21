import { describe, expect, test } from "bun:test";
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

describe("feature module stubs", () => {
  test("cover all configured module names and register cleanly", async () => {
    const modules = [aiModule, registryModule, pointsModule, announcementsModule, meetingsModule];
    expect(modules.map((mod) => mod.name)).toEqual([...ALL_MODULES]);

    const config = loadConfig({
      HIUMATHY_TOKEN: "fake-token",
      DATABASE_URL: "postgres://postgres:postgres@localhost:5432/hiumathy",
      LLM_BASE_URL: "https://api.example.com/v1",
      LLM_MODEL: "test-model",
      OFFICERS_ROLE_ID: "100000000000000001",
      MEMBERS_ROLE_ID: "100000000000000002",
      ACTION_LOG_CHANNEL_ID: "100000000000000003",
      HOUSE_ROLE_IDS: "pokemon:100000000000000010",
    });

    const logs: string[] = [];
    const client = createDiscordClient();
    try {
      for (const mod of modules) {
        await mod.register({
          client,
          config,
          db: drizzle.mock({ schema }),
          logger: createLogger(mod.name, (_level, line) => logs.push(line)),
          handleJobs: () => {},
        });
      }
    } finally {
      await client.destroy();
    }

    expect(logs).toHaveLength(5);
    expect(logs[0]).toContain("[ai] AI module registered");
    expect(logs[1]).toContain("[registry] Registry module registered");
    expect(logs[2]).toContain("[points] Points module registered");
    expect(logs[3]).toContain("[announcements] Announcements module registered");
    expect(logs[4]).toContain("[meetings] Meetings module registered");
  });
});
