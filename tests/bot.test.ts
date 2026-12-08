import { describe, expect, test } from "bun:test";
import { Events } from "discord.js";
import {
  type DiscordClientLike,
  type ProcessSignals,
  type ShutdownSignal,
  startBot,
} from "../src/core/bot.ts";
import { loadConfig } from "../src/core/config.ts";
import { createLogger } from "../src/core/logger.ts";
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

class FakeSignals implements ProcessSignals {
  private listeners = new Map<ShutdownSignal, Set<() => void>>();

  on(signal: ShutdownSignal, listener: () => void): void {
    const set = this.listeners.get(signal) ?? new Set<() => void>();
    set.add(listener);
    this.listeners.set(signal, set);
  }

  off(signal: ShutdownSignal, listener: () => void): void {
    this.listeners.get(signal)?.delete(listener);
  }

  emit(signal: ShutdownSignal): void {
    for (const listener of [...(this.listeners.get(signal) ?? [])]) {
      listener();
    }
  }

  listenerCount(signal: ShutdownSignal): number {
    return this.listeners.get(signal)?.size ?? 0;
  }
}

function makeConfig(enabledModules?: string) {
  return loadConfig({
    HIUMATHY_TOKEN: "fake-token",
    DATABASE_URL: "postgres://postgres:postgres@localhost:5432/hiumathy",
    LLM_BASE_URL: "https://api.example.com/v1",
    LLM_MODEL: "test-model",
    OFFICERS_ROLE_ID: "100000000000000001",
    MEMBERS_ROLE_ID: "100000000000000002",
    ACTION_LOG_CHANNEL_ID: "100000000000000003",
    HOUSE_ROLE_IDS: "pokemon:100000000000000010",
    ...(enabledModules !== undefined ? { ENABLED_MODULES: enabledModules } : {}),
  });
}

describe("startBot", () => {
  test("loads only enabled modules, logs in, reports online, and exits cleanly on SIGINT", async () => {
    const events: string[] = [];
    const logs: string[] = [];
    const logger = createLogger("test", (_level, line) => logs.push(line));
    const client = new FakeDiscordClient();
    const signals = new FakeSignals();

    const modules: BotModule<FakeDiscordClient>[] = [
      {
        name: "ai",
        register() {
          events.push("register:ai");
        },
        teardown() {
          events.push("teardown:ai");
        },
      },
      {
        name: "registry",
        register() {
          events.push("register:registry");
        },
        teardown() {
          events.push("teardown:registry");
        },
      },
      {
        name: "points",
        register() {
          events.push("register:points");
        },
        teardown() {
          events.push("teardown:points");
        },
      },
    ];

    const handle = await startBot({
      config: makeConfig("ai,points"),
      modules,
      client,
      logger,
      createModuleLogger: () => logger,
      signals,
    });

    expect(handle.loadedModules).toEqual(["ai", "points"]);
    expect(client.loginToken).toBe("fake-token");
    expect(events).toEqual(["register:ai", "register:points"]);
    expect(
      logs.some((line) => line.includes("Bot is online") && line.includes("Hiumathy#0001")),
    ).toBe(true);
    expect(signals.listenerCount("SIGINT")).toBe(1);
    expect(signals.listenerCount("SIGTERM")).toBe(1);

    signals.emit("SIGINT");
    await handle.stop("duplicate");

    expect(events).toEqual(["register:ai", "register:points", "teardown:points", "teardown:ai"]);
    expect(client.destroyCount).toBe(1);
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });

  test("cleans up loaded modules and destroys the client if login fails", async () => {
    const events: string[] = [];
    const logger = createLogger("test", () => {});
    const client = new FakeDiscordClient();
    client.failLoginWith = new Error("invalid token");
    const signals = new FakeSignals();

    const modules: BotModule<FakeDiscordClient>[] = [
      {
        name: "ai",
        register() {
          events.push("register:ai");
        },
        teardown() {
          events.push("teardown:ai");
        },
      },
    ];

    await expect(
      startBot({
        config: makeConfig("ai"),
        modules,
        client,
        logger,
        createModuleLogger: () => logger,
        signals,
      }),
    ).rejects.toThrow("invalid token");

    expect(events).toEqual(["register:ai", "teardown:ai"]);
    expect(client.destroyCount).toBe(1);
    expect(signals.listenerCount("SIGINT")).toBe(0);
  });
});
