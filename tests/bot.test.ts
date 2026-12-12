import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Events } from "discord.js";
import { type DiscordClientLike, startBot } from "../src/core/bot.ts";
import { loadConfig } from "../src/core/config.ts";
import type { BotModule } from "../src/core/module.ts";

class FakeDiscordClient implements DiscordClientLike {
  user: { tag: string } | null = null;
  loginToken: string | undefined;
  destroyCount = 0;
  failLoginWith: Error | null = null;
  private onceListeners = new Map<string, Array<(...args: unknown[]) => void>>();

  once(event: string, listener: (...args: unknown[]) => void): this {
    const existing = this.onceListeners.get(event) ?? [];
    existing.push(listener);
    this.onceListeners.set(event, existing);
    return this;
  }

  async login(token?: string): Promise<string> {
    if (this.failLoginWith) {
      throw this.failLoginWith;
    }
    this.loginToken = token;
    this.user = { tag: "Hiumathy#0001" };
    const listeners = this.onceListeners.get(Events.ClientReady) ?? [];
    this.onceListeners.delete(Events.ClientReady);
    for (const listener of listeners) {
      listener(this);
    }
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
  test("loads only enabled modules, logs in, reports online, and exits cleanly on SIGINT", async () => {
    const registered: string[] = [];
    const logs: string[] = [];
    const client = new FakeDiscordClient();
    const signals = new EventEmitter();

    const modules: BotModule<FakeDiscordClient>[] = [
      { name: "ai", register: () => void registered.push("ai") },
      { name: "registry", register: () => void registered.push("registry") },
      { name: "points", register: () => void registered.push("points") },
    ];

    const handle = await startBot({
      config: makeConfig("ai,points"),
      modules,
      client,
      logWriter: (_level, line) => logs.push(line),
      signals,
    });

    expect(handle.loadedModules).toEqual(["ai", "points"]);
    expect(client.loginToken).toBe("fake-token");
    expect(registered).toEqual(["ai", "points"]);
    expect(
      logs.some((line) => line.includes("Bot is online") && line.includes("Hiumathy#0001")),
    ).toBe(true);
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
