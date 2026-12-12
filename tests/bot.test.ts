import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Events } from "discord.js";

import { type DiscordClientLike, registerEnabledModules, startBot } from "../src/core/bot.ts";
import { loadConfig } from "../src/core/config.ts";
import type { BotModule } from "../src/core/module.ts";

class FakeDiscordClient extends EventEmitter implements DiscordClientLike {
  user: { tag: string } | null = null;
  loginToken: string | undefined;
  destroyCount = 0;
  failLoginWith: Error | null = null;

  async login(token?: string): Promise<string> {
    if (this.failLoginWith) {
      throw this.failLoginWith;
    }
    this.loginToken = token;
    this.user = { tag: "Hiumathy#0001" };
    this.emit(Events.ClientReady, this);
    return token ?? "";
  }

  async destroy(): Promise<void> {
    this.destroyCount += 1;
  }
}

function makeConfig(enabledModules: string) {
  return loadConfig({
    HIUMATHY_TOKEN: "fake-token",
    DATABASE_URL: "postgres://postgres:postgres@localhost:5432/hiumathy",
    LLM_BASE_URL: "https://api.example.com/v1",
    LLM_MODEL: "test-model",
    OFFICERS_ROLE_ID: "100000000000000001",
    MEMBERS_ROLE_ID: "100000000000000002",
    ACTION_LOG_CHANNEL_ID: "100000000000000003",
    HOUSE_ROLE_IDS: "pokemon:100000000000000010",
    ENABLED_MODULES: enabledModules,
  });
}

describe("registerEnabledModules", () => {
  test("registers only enabled modules in config order", async () => {
    const registered: string[] = [];
    const client = new FakeDiscordClient();
    const modules: BotModule<FakeDiscordClient>[] = [
      {
        name: "ai",
        register: () => {
          registered.push("ai");
        },
      },
      {
        name: "registry",
        register: () => {
          registered.push("registry");
        },
      },
      {
        name: "points",
        register: () => {
          registered.push("points");
        },
      },
    ];

    const loaded = await registerEnabledModules({
      config: makeConfig("points,ai"),
      modules,
      client,
      logWriter: () => {},
    });

    expect(loaded).toEqual(["points", "ai"]);
    expect(registered).toEqual(["points", "ai"]);
  });

  test("rejects duplicate or missing module registrations", async () => {
    const client = new FakeDiscordClient();
    const aiStub: BotModule<FakeDiscordClient> = { name: "ai", register: () => {} };

    await expect(
      registerEnabledModules({
        config: makeConfig("ai"),
        modules: [aiStub, aiStub],
        client,
        logWriter: () => {},
      }),
    ).rejects.toThrow("Duplicate module registration: ai");

    await expect(
      registerEnabledModules({
        config: makeConfig("ai,points"),
        modules: [aiStub],
        client,
        logWriter: () => {},
      }),
    ).rejects.toThrow('Enabled module "points" is not provided');
  });
});

describe("startBot", () => {
  test("logs in, reports online, and destroys the client once on stop", async () => {
    const logs: string[] = [];
    const client = new FakeDiscordClient();

    const handle = await startBot({
      config: makeConfig("ai"),
      modules: [{ name: "ai", register: () => {} }],
      client,
      logWriter: (_level, line) => logs.push(line),
    });

    expect(handle.loadedModules).toEqual(["ai"]);
    expect(client.loginToken).toBe("fake-token");
    expect(
      logs.some((line) => line.includes("Bot is online") && line.includes("Hiumathy#0001")),
    ).toBe(true);

    await handle.stop();
    await handle.stop();

    expect(client.destroyCount).toBe(1);
  });

  test("destroys the client and detaches listeners on SIGINT", async () => {
    const client = new FakeDiscordClient();
    const signals = new EventEmitter();

    const handle = await startBot({
      config: makeConfig("ai"),
      modules: [{ name: "ai", register: () => {} }],
      client,
      logWriter: () => {},
      signals,
    });

    expect(signals.listenerCount("SIGINT")).toBe(1);
    expect(signals.listenerCount("SIGTERM")).toBe(1);

    signals.emit("SIGINT");
    await handle.stop();

    expect(client.destroyCount).toBe(1);
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });

  test("destroys the client and detaches signals if login fails", async () => {
    const client = new FakeDiscordClient();
    client.failLoginWith = new Error("invalid token");
    const signals = new EventEmitter();

    await expect(
      startBot({
        config: makeConfig("ai"),
        modules: [{ name: "ai", register: () => {} }],
        client,
        logWriter: () => {},
        signals,
      }),
    ).rejects.toThrow("invalid token");

    expect(client.destroyCount).toBe(1);
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });
});
