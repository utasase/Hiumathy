import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Events } from "discord.js";
import { drizzle } from "drizzle-orm/bun-sql";

import { type DiscordClientLike, registerEnabledModules, startBot } from "../src/core/bot.ts";
import { loadConfig } from "../src/core/config.ts";
import type { Database, DatabaseHandle } from "../src/core/db.ts";
import type { BotModule } from "../src/core/module.ts";
import * as schema from "../src/core/schema.ts";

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

// A Drizzle database that never connects, plus a record of what happened to it.
class FakeDatabase implements DatabaseHandle {
  readonly db: Database = drizzle.mock({ schema });
  closeCount = 0;
  constructor(private readonly events: string[] = []) {}

  async close(): Promise<void> {
    this.closeCount += 1;
    this.events.push("database closed");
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
    ANNOUNCEMENTS_CHANNEL_ID: "100000000000000004",
    ANNOUNCEMENT_SCREENING_CHANNEL_ID: "100000000000000005",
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
      database: new FakeDatabase(),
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
        database: new FakeDatabase(),
        logWriter: () => {},
      }),
    ).rejects.toThrow("Duplicate module registration: ai");

    await expect(
      registerEnabledModules({
        config: makeConfig("ai,points"),
        modules: [aiStub],
        client,
        database: new FakeDatabase(),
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
      database: new FakeDatabase(),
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
      database: new FakeDatabase(),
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
        database: new FakeDatabase(),
        logWriter: () => {},
        signals,
      }),
    ).rejects.toThrow("invalid token");

    expect(client.destroyCount).toBe(1);
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });

  test("gives every module the shared database", async () => {
    const database = new FakeDatabase();
    const received: Database[] = [];

    await startBot({
      config: makeConfig("ai,points"),
      modules: [
        { name: "ai", register: ({ db }) => void received.push(db) },
        { name: "points", register: ({ db }) => void received.push(db) },
      ],
      client: new FakeDiscordClient(),
      database,
      logWriter: () => {},
    });

    expect(received).toEqual([database.db, database.db]);
  });

  test("closes the database once, after the Discord client, on stop", async () => {
    const events: string[] = [];
    const client = new FakeDiscordClient();
    client.destroy = async () => void events.push("client destroyed");
    const database = new FakeDatabase(events);

    const handle = await startBot({
      config: makeConfig("ai"),
      modules: [{ name: "ai", register: () => {} }],
      client,
      database,
      logWriter: () => {},
    });
    await handle.stop();
    await handle.stop();

    expect(events).toEqual(["client destroyed", "database closed"]);
  });

  test("closes the database if login fails", async () => {
    const client = new FakeDiscordClient();
    client.failLoginWith = new Error("invalid token");
    const database = new FakeDatabase();

    await expect(
      startBot({
        config: makeConfig("ai"),
        modules: [{ name: "ai", register: () => {} }],
        client,
        database,
        logWriter: () => {},
      }),
    ).rejects.toThrow("invalid token");

    expect(database.closeCount).toBe(1);
  });

  test("closes the database and destroys the client if a module fails to register", async () => {
    const client = new FakeDiscordClient();
    const database = new FakeDatabase();
    const signals = new EventEmitter();

    await expect(
      startBot({
        config: makeConfig("ai"),
        modules: [
          {
            name: "ai",
            register: () => {
              throw new Error("ai failed to start");
            },
          },
        ],
        client,
        database,
        logWriter: () => {},
        signals,
      }),
    ).rejects.toThrow("ai failed to start");

    expect(database.closeCount).toBe(1);
    expect(client.destroyCount).toBe(1);
    expect(client.loginToken).toBeUndefined();
    expect(signals.listenerCount("SIGINT")).toBe(0);
  });
});
