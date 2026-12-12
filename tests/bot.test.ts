import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Events } from "discord.js";
import { type DiscordClientLike, startBot } from "../src/core/bot.ts";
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

describe("startBot", () => {
  test("loads only enabled modules, logs in, reports online, and stops idempotently", async () => {
    const registered: string[] = [];
    const logs: string[] = [];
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

    const handle = await startBot({
      config: makeConfig("ai,points"),
      modules,
      client,
      logWriter: (_level, line) => logs.push(line),
    });

    expect(handle.loadedModules).toEqual(["ai", "points"]);
    expect(client.loginToken).toBe("fake-token");
    expect(registered).toEqual(["ai", "points"]);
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
