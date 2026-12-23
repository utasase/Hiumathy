import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Events } from "discord.js";
import { drizzle } from "drizzle-orm/bun-sql";

import {
  type DiscordClientLike,
  registerEnabledModules,
  type StartBotOptions,
  startBot,
} from "../src/core/bot.ts";
import { loadConfig } from "../src/core/config.ts";
import type { Database, DatabaseHandle } from "../src/core/db.ts";
import type { BotModule, ButtonHandler } from "../src/core/module.ts";
import type { JobHandler } from "../src/core/scheduler.ts";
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

// Stands in for the real scheduler, which needs Postgres; tests/scheduler.test.ts covers that one.
class FakeScheduler {
  readonly starts: { db: Database; kinds: string[] }[] = [];
  readonly actionLogs: { client: FakeDiscordClient; channelId: string }[] = [];
  private readonly events: string[];
  private readonly failStartWith?: Error;
  private readonly startedWhen?: Promise<void>;

  constructor(
    options: { events?: string[]; failStartWith?: Error; startedWhen?: Promise<void> } = {},
  ) {
    this.events = options.events ?? [];
    this.failStartWith = options.failStartWith;
    this.startedWhen = options.startedWhen;
  }

  readonly start: StartBotOptions<FakeDiscordClient>["startScheduler"] = async (
    db,
    handlers,
    _logger,
    actionLog,
  ) => {
    this.starts.push({ db, kinds: [...handlers.keys()] });
    this.actionLogs.push(actionLog);
    this.events.push("scheduler started");
    await this.startedWhen;
    if (this.failStartWith) {
      throw this.failStartWith;
    }
    return { stop: async () => void this.events.push("scheduler stopped") };
  };
}

// Lets the fake shutdown, which only awaits already-settled promises, finish.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// Logs in without Discord saying it's ready; the test emits ClientReady itself.
function clientThatWaitsForReady(events: string[] = []): FakeDiscordClient {
  const client = new FakeDiscordClient();
  client.login = async () => "";
  client.destroy = async () => void events.push("client destroyed");
  return client;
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
    SASE_BULLETIN_CHANNEL_ID: "100000000000000007",
    SASE_FORMS_CHANNEL_ID: "100000000000000008",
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

    const { loadedModules } = await registerEnabledModules({
      config: makeConfig("points,ai"),
      modules,
      client,
      database: new FakeDatabase(),
      logWriter: () => {},
    });

    expect(loadedModules).toEqual(["points", "ai"]);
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

  test("collects every module's job handlers by kind", async () => {
    const postStandings: JobHandler = async () => {};
    const draftBulletin: JobHandler = async () => {};

    const { jobHandlers } = await registerEnabledModules({
      config: makeConfig("points,announcements"),
      modules: [
        {
          name: "points",
          register: () => ({ jobs: { standings: postStandings } }),
        },
        {
          name: "announcements",
          register: () => ({ jobs: { bulletin: draftBulletin } }),
        },
      ],
      client: new FakeDiscordClient(),
      database: new FakeDatabase(),
      logWriter: () => {},
    });

    expect([...jobHandlers.keys()]).toEqual(["standings", "bulletin"]);
    expect(jobHandlers.get("standings")).toBe(postStandings);
    expect(jobHandlers.get("bulletin")).toBe(draftBulletin);
  });

  test("rejects two handlers for the same job kind", async () => {
    await expect(
      registerEnabledModules({
        config: makeConfig("points,announcements"),
        modules: [
          {
            name: "points",
            register: () => ({ jobs: { standings: async () => {} } }),
          },
          {
            name: "announcements",
            register: () => ({ jobs: { standings: async () => {} } }),
          },
        ],
        client: new FakeDiscordClient(),
        database: new FakeDatabase(),
        logWriter: () => {},
      }),
    ).rejects.toThrow('Two handlers for job kind "standings"');
  });

  test("rejects a module handler for one of the bot's own job kinds", async () => {
    await expect(
      registerEnabledModules({
        config: makeConfig("points"),
        modules: [
          {
            name: "points",
            register: () => ({ jobs: { "data-cleanup": async () => {} } }),
          },
        ],
        core: [() => ({ jobs: { "data-cleanup": async () => {} } })],
        client: new FakeDiscordClient(),
        database: new FakeDatabase(),
        logWriter: () => {},
      }),
    ).rejects.toThrow('Two handlers for job kind "data-cleanup"');
  });
});

describe("buttons and menus", () => {
  const button = (customId: string) => ({
    customId,
    isButton: () => true,
    isAnySelectMenu: () => false,
  });
  const menu = (customId: string) => ({
    customId,
    isButton: () => false,
    isAnySelectMenu: () => true,
  });

  test("routes a button or menu to the handler for its customId prefix", async () => {
    const handled: string[] = [];
    const client = new FakeDiscordClient();
    await registerEnabledModules({
      config: makeConfig("points,meetings"),
      modules: [
        {
          name: "points",
          register: () => ({
            buttons: {
              "quota:approve:": async (i) => void handled.push(`approve ${i.customId}`),
              "quota:reject:": async (i) => void handled.push(`reject ${i.customId}`),
            },
          }),
        },
        {
          name: "meetings",
          register: () => ({
            menus: { "poll:vote:": async (i) => void handled.push(`vote ${i.customId}`) },
          }),
        },
      ],
      client,
      database: new FakeDatabase(),
      logWriter: () => {},
    });

    client.emit(Events.InteractionCreate, button("quota:reject:1234"));
    client.emit(Events.InteractionCreate, menu("poll:vote:77"));
    client.emit(Events.InteractionCreate, button("unknown:thing:1"));
    await settle();

    expect(handled).toEqual(["reject quota:reject:1234", "vote poll:vote:77"]);
  });

  test("warns about a button or menu that no module handles, with only its prefix", async () => {
    const lines: string[] = [];
    const client = new FakeDiscordClient();
    await registerEnabledModules({
      config: makeConfig("points"),
      modules: [{ name: "points", register: () => ({}) }],
      client,
      database: new FakeDatabase(),
      logWriter: (level, line) => void lines.push(`${level} ${line}`),
    });

    client.emit(Events.InteractionCreate, button("quota:approve:1234"));
    client.emit(Events.InteractionCreate, menu("poll:vote:77"));
    await settle();

    const warnings = lines.filter((line) => line.includes("No handler for button or menu"));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toStartWith("warn ");
    expect(warnings[0]).toEndWith('No handler for button or menu {"prefix":"quota:approve:"}');
    expect(warnings[1]).toEndWith('No handler for button or menu {"prefix":"poll:vote:"}');
  });

  test("rejects two handlers for the same button prefix", async () => {
    await expect(
      registerEnabledModules({
        config: makeConfig("points,announcements"),
        modules: [
          {
            name: "points",
            register: () => ({ buttons: { "shared:approve:": async () => {} } }),
          },
          {
            name: "announcements",
            register: () => ({ buttons: { "shared:approve:": async () => {} } }),
          },
        ],
        client: new FakeDiscordClient(),
        database: new FakeDatabase(),
        logWriter: () => {},
      }),
    ).rejects.toThrow('Two handlers for button "shared:approve:"');
  });

  const malformedPrefixes = ["quota:approve", "quota:approve:extra:", "quota::"];
  test.each(malformedPrefixes)("rejects the malformed button prefix %p", async (prefix) => {
    await expect(
      registerEnabledModules({
        config: makeConfig("points"),
        modules: [
          {
            name: "points",
            register: () => ({ buttons: { [prefix]: async () => {} } }),
          },
        ],
        client: new FakeDiscordClient(),
        database: new FakeDatabase(),
        logWriter: () => {},
      }),
    ).rejects.toThrow(`Prefix "${prefix}" for a button must look like "feature:action:"`);
  });

  test("rejects a malformed menu prefix", async () => {
    await expect(
      registerEnabledModules({
        config: makeConfig("meetings"),
        modules: [
          {
            name: "meetings",
            register: () => ({ menus: { poll: async () => {} } }),
          },
        ],
        client: new FakeDiscordClient(),
        database: new FakeDatabase(),
        logWriter: () => {},
      }),
    ).rejects.toThrow('Prefix "poll" for a menu must look like "feature:action:"');
  });

  test("logs a handler that throws synchronously without letting it escape", async () => {
    const lines: string[] = [];
    const client = new FakeDiscordClient();
    await registerEnabledModules({
      config: makeConfig("points"),
      modules: [
        {
          name: "points",
          register: () => ({
            buttons: {
              "quota:approve:": (() => {
                throw new RangeError("student@example.edu");
              }) as unknown as ButtonHandler,
            },
          }),
        },
      ],
      client,
      database: new FakeDatabase(),
      logWriter: (_level, line) => void lines.push(line),
    });

    expect(() => client.emit(Events.InteractionCreate, button("quota:approve:1234"))).not.toThrow();
    await settle();

    const failure = lines.find((line) => line.includes("Button or menu handler failed"));
    expect(failure).toContain('{"prefix":"quota:approve:","error":"RangeError"}');
    expect(lines.join("\n")).not.toContain("student@example.edu");
  });

  test("logs a failing handler's error type without its message", async () => {
    const lines: string[] = [];
    const client = new FakeDiscordClient();
    await registerEnabledModules({
      config: makeConfig("points"),
      modules: [
        {
          name: "points",
          register: () => ({
            buttons: {
              "quota:approve:": async () => {
                throw new TypeError("student@example.edu");
              },
            },
          }),
        },
      ],
      client,
      database: new FakeDatabase(),
      logWriter: (_level, line) => void lines.push(line),
    });

    client.emit(Events.InteractionCreate, button("quota:approve:1234"));
    await settle();

    const failure = lines.find((line) => line.includes("Button or menu handler failed"));
    expect(failure).toContain('{"prefix":"quota:approve:","error":"TypeError"}');
    expect(lines.join("\n")).not.toContain("student@example.edu");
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
      startScheduler: new FakeScheduler().start,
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
      startScheduler: new FakeScheduler().start,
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
        startScheduler: new FakeScheduler().start,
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
      startScheduler: new FakeScheduler().start,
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
      startScheduler: new FakeScheduler().start,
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
        startScheduler: new FakeScheduler().start,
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
        startScheduler: new FakeScheduler().start,
        signals,
      }),
    ).rejects.toThrow("ai failed to start");

    expect(database.closeCount).toBe(1);
    expect(client.destroyCount).toBe(1);
    expect(client.loginToken).toBeUndefined();
    expect(signals.listenerCount("SIGINT")).toBe(0);
  });
  test("starts the scheduler with every job handler once Discord is ready", async () => {
    const client = clientThatWaitsForReady();
    const database = new FakeDatabase();
    const scheduler = new FakeScheduler();

    await startBot({
      config: makeConfig("points"),
      modules: [
        {
          name: "points",
          register: () => ({ jobs: { standings: async () => {} } }),
        },
      ],
      client,
      database,
      logWriter: () => {},
      startScheduler: scheduler.start,
    });
    expect(scheduler.starts).toHaveLength(0);

    client.emit(Events.ClientReady, client);

    expect(scheduler.starts).toEqual([{ db: database.db, kinds: ["standings"] }]);
  });

  test("gives the scheduler the client and the configured action-log channel", async () => {
    const client = clientThatWaitsForReady();
    const scheduler = new FakeScheduler();

    await startBot({
      config: makeConfig("points"),
      modules: [{ name: "points", register: () => {} }],
      client,
      database: new FakeDatabase(),
      logWriter: () => {},
      startScheduler: scheduler.start,
    });
    client.emit(Events.ClientReady, client);

    expect(scheduler.actionLogs).toHaveLength(1);
    expect(scheduler.actionLogs[0]?.client).toBe(client);
    expect(scheduler.actionLogs[0]?.channelId).toBe("100000000000000003");
  });

  test("gives the bot's own setup the shared database and starts its jobs", async () => {
    const client = clientThatWaitsForReady();
    const database = new FakeDatabase();
    const scheduler = new FakeScheduler();
    const coreDatabases: Database[] = [];

    await startBot({
      config: makeConfig("points"),
      modules: [{ name: "points", register: () => {} }],
      core: [
        ({ db }) => {
          coreDatabases.push(db);
          return { jobs: { "data-cleanup": async () => {} } };
        },
      ],
      client,
      database,
      logWriter: () => {},
      startScheduler: scheduler.start,
    });
    client.emit(Events.ClientReady, client);

    expect(coreDatabases).toEqual([database.db]);
    expect(scheduler.starts).toEqual([{ db: database.db, kinds: ["data-cleanup"] }]);
  });

  test("closes the database and destroys the client if the bot's own setup fails", async () => {
    const client = new FakeDiscordClient();
    const database = new FakeDatabase();

    await expect(
      startBot({
        config: makeConfig("points"),
        modules: [{ name: "points", register: () => {} }],
        core: [
          async () => {
            throw new Error("database unreachable");
          },
        ],
        client,
        database,
        logWriter: () => {},
        startScheduler: new FakeScheduler().start,
      }),
    ).rejects.toThrow("database unreachable");

    expect(database.closeCount).toBe(1);
    expect(client.destroyCount).toBe(1);
  });

  test("stops the scheduler before the Discord client and the database", async () => {
    const events: string[] = [];
    const client = new FakeDiscordClient();
    client.destroy = async () => void events.push("client destroyed");

    const handle = await startBot({
      config: makeConfig("ai"),
      modules: [{ name: "ai", register: () => {} }],
      client,
      database: new FakeDatabase(events),
      logWriter: () => {},
      startScheduler: new FakeScheduler({ events }).start,
    });
    await handle.stop();

    expect(events).toEqual([
      "scheduler started",
      "scheduler stopped",
      "client destroyed",
      "database closed",
    ]);
  });

  test("waits for a scheduler that is still starting before closing the database", async () => {
    const events: string[] = [];
    const client = clientThatWaitsForReady(events);
    let finishStarting = () => {};
    const startedWhen = new Promise<void>((resolve) => {
      finishStarting = resolve;
    });

    const handle = await startBot({
      config: makeConfig("ai"),
      modules: [{ name: "ai", register: () => {} }],
      client,
      database: new FakeDatabase(events),
      logWriter: () => {},
      startScheduler: new FakeScheduler({ events, startedWhen }).start,
    });
    client.emit(Events.ClientReady, client);
    const stopped = handle.stop();
    finishStarting();
    await stopped;

    expect(events).toEqual([
      "scheduler started",
      "scheduler stopped",
      "client destroyed",
      "database closed",
    ]);
  });

  test("does not start the scheduler if Discord becomes ready after shutdown began", async () => {
    const events: string[] = [];
    const client = clientThatWaitsForReady(events);
    const scheduler = new FakeScheduler({ events });

    const handle = await startBot({
      config: makeConfig("ai"),
      modules: [{ name: "ai", register: () => {} }],
      client,
      database: new FakeDatabase(events),
      logWriter: () => {},
      startScheduler: scheduler.start,
    });
    const stopped = handle.stop();
    client.emit(Events.ClientReady, client);
    await stopped;

    expect(scheduler.starts).toEqual([]);
    expect(events).toEqual(["client destroyed", "database closed"]);
  });

  test("shuts the bot down and exits with an error if the scheduler fails to start", async () => {
    const events: string[] = [];
    const logs: string[] = [];
    const client = clientThatWaitsForReady(events);

    await startBot({
      config: makeConfig("ai"),
      modules: [{ name: "ai", register: () => {} }],
      client,
      database: new FakeDatabase(events),
      logWriter: (_level, line) => logs.push(line),
      startScheduler: new FakeScheduler({ failStartWith: new TypeError("connection refused") })
        .start,
    });
    const exitCodeBefore = process.exitCode;
    try {
      client.emit(Events.ClientReady, client);
      await settle();

      expect(process.exitCode).toBe(1);
    } finally {
      // Bun ignores `undefined` here, so reset to 0 or the whole test run exits 1.
      process.exitCode = exitCodeBefore ?? 0;
    }
    expect(events).toEqual(["client destroyed", "database closed"]);
    expect(logs.some((line) => line.includes('"reason":"scheduler-failed"'))).toBe(true);
    const failure = logs.find((line) => line.includes("Scheduler failed to start"));
    expect(failure).toContain('"error":"TypeError"');
    expect(failure).not.toContain("connection refused");
  });

  test("logs a shutdown that fails after the scheduler failed to start", async () => {
    const logs: string[] = [];
    const client = clientThatWaitsForReady();
    const database = new FakeDatabase();
    database.close = async () => {
      throw new RangeError("pool already closed for student@mavs.uta.edu");
    };

    await startBot({
      config: makeConfig("ai"),
      modules: [{ name: "ai", register: () => {} }],
      client,
      database,
      logWriter: (_level, line) => logs.push(line),
      startScheduler: new FakeScheduler({ failStartWith: new TypeError("connection refused") })
        .start,
    });
    const exitCodeBefore = process.exitCode;
    try {
      client.emit(Events.ClientReady, client);
      await settle();
    } finally {
      // Bun ignores `undefined` here, so reset to 0 or the whole test run exits 1.
      process.exitCode = exitCodeBefore ?? 0;
    }

    const failure = logs.find((line) => line.includes("Bot shutdown failed"));
    expect(failure).toContain('"error":"RangeError"');
    expect(failure).not.toContain("student@mavs.uta.edu");
  });
});
