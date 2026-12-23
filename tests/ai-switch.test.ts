import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  type ChatInputCommandInteraction,
  type Client,
  Collection,
  Events,
  MessageFlags,
} from "discord.js";
import { drizzle } from "drizzle-orm/bun-sql";

import { loadConfig } from "../src/core/config.ts";
import { openDatabase, runMigrations } from "../src/core/db.ts";
import { createLogger } from "../src/core/logger.ts";
import * as schema from "../src/core/schema.ts";
import { actionLog, aiOff } from "../src/core/schema.ts";

import { ReplyGate } from "../src/ai/gate.ts";
import { aiModule } from "../src/ai/index.ts";
import { handleHiumathyCommand, isChannelOnInDatabase } from "../src/ai/switch.ts";
import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

const OFFICER_ROLE = "100000000000000001";
const MEMBER_ROLE = "100000000000000002";
const LOG_CHANNEL = "100000000000000003";
const OFFICER = "100000000000000040";
const MEMBER = "100000000000000041";
const GENERAL = "200000000000000001";
const RANDOM = "200000000000000002";
const THREAD_IN_GENERAL = "200000000000000003";
const CATEGORY = "200000000000000009";
const GENERAL_CHANNEL = { id: GENERAL, parentId: CATEGORY, thread: false };
const RANDOM_CHANNEL = { id: RANDOM, parentId: CATEGORY, thread: false };
const logger = createLogger("ai-switch.test", () => {});

interface CommandOptions {
  readonly subcommand: "on" | "off";
  readonly all?: boolean;
  readonly userId?: string;
  readonly roles?: string[];
  readonly channel?: { id: string; parentId: string; thread: boolean };
  readonly commandName?: string;
}

function command(options: CommandOptions) {
  const { subcommand, all, userId = OFFICER, roles, commandName = "hiumathy" } = options;
  const where = options.channel ?? GENERAL_CHANNEL;
  const logChannel = { id: LOG_CHANNEL, isSendable: () => true, send: mock(async () => ({})) };
  const interaction = {
    commandName,
    guildId: "100000000000000009",
    user: { id: userId },
    member: { roles: roles ?? [OFFICER_ROLE] },
    channel: { id: where.id, parentId: where.parentId, isThread: () => where.thread },
    options: { getSubcommand: () => subcommand, getBoolean: () => all ?? null },
    client: { channels: { fetch: async () => logChannel } },
    reply: mock(async (_options: unknown) => {}),
  };
  return { interaction, logChannel };
}

function testConfig(databaseUrl: string) {
  return loadConfig({
    HIUMATHY_TOKEN: "fake-token",
    DATABASE_URL: databaseUrl,
    LLM_BASE_URL: "https://api.example.com/v1",
    LLM_MODEL: "test-model",
    OFFICERS_ROLE_ID: OFFICER_ROLE,
    MEMBERS_ROLE_ID: MEMBER_ROLE,
    ACTION_LOG_CHANNEL_ID: LOG_CHANNEL,
    ANNOUNCEMENTS_CHANNEL_ID: "100000000000000004",
    ANNOUNCEMENT_SCREENING_CHANNEL_ID: "100000000000000005",
    HOUSE_ROLE_IDS: "pokemon:100000000000000010",
  });
}

describe("/hiumathy without the database", () => {
  // These paths must finish before touching the database.
  const db = drizzle.mock({ schema });

  async function registerWithLogs() {
    const client = new EventEmitter();
    const errors: string[] = [];
    await aiModule.register({
      client: client as unknown as Client,
      config: testConfig("postgres://postgres:postgres@localhost:5432/hiumathy"),
      db,
      logger: createLogger("ai", (level, line) => {
        if (level === "error") errors.push(line);
      }),
    });
    return { client, errors };
  }

  test("leaves other commands to other handlers", async () => {
    const { interaction } = command({ subcommand: "off", commandName: "register" });
    const handled = await handleHiumathyCommand(
      interaction as unknown as ChatInputCommandInteraction,
      OFFICER_ROLE,
      db,
      logger,
      LOG_CHANNEL,
    );
    expect(handled).toBe(false);
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  test("registers /hiumathy for the bot's server when the bot is ready", async () => {
    const { client, errors } = await registerWithLogs();
    const create = mock(async (_command: { name: string }, _guildId: string) => ({}));

    client.emit(Events.ClientReady, {
      guilds: { cache: new Collection([["100000000000000009", { id: "100000000000000009" }]]) },
      application: { commands: { create } },
    });

    await Promise.resolve();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0].name).toBe("hiumathy");
    expect(create.mock.calls[0]?.[1]).toBe("100000000000000009");
    expect(errors).toEqual([]);
  });

  test("logs an error when the bot is in no server", async () => {
    const { client, errors } = await registerWithLogs();

    client.emit(Events.ClientReady, { guilds: { cache: new Collection() } });

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Failed to register AI commands: bot is not in a guild");
  });

  test("logs an error when handling the command fails", async () => {
    const { client, errors } = await registerWithLogs();
    const { interaction } = command({ subcommand: "off", roles: [MEMBER_ROLE] });
    const failed = Promise.withResolvers<void>();
    interaction.reply.mockImplementation(async () => {
      failed.resolve();
      throw new Error("Discord is down");
    });

    client.emit(Events.InteractionCreate, { ...interaction, isChatInputCommand: () => true });

    await failed.promise;
    await Bun.sleep(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Failed to handle /hiumathy");
  });
});

describe.skipIf(!hasTestDatabase)("/hiumathy on and off (real Postgres)", () => {
  let testDb: TestDatabase;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await runMigrations(testDb.db);
  });

  afterAll(async () => {
    await testDb?.drop();
  });

  async function run(options: CommandOptions) {
    const { interaction, logChannel } = command(options);
    const handled = await handleHiumathyCommand(
      interaction as unknown as ChatInputCommandInteraction,
      OFFICER_ROLE,
      testDb.db,
      logger,
      LOG_CHANNEL,
    );
    expect(handled).toBe(true);
    return { reply: interaction.reply.mock.calls.at(-1)?.[0], logChannel };
  }

  async function reset() {
    await testDb.db.delete(aiOff);
    await testDb.db.delete(actionLog);
  }

  const isOn = (channelId: string) => isChannelOnInDatabase(testDb.db)(channelId);

  test("a non-officer is refused and nothing changes", async () => {
    await reset();

    for (const subcommand of ["off", "on"] as const) {
      for (const all of [false, true]) {
        const { reply, logChannel } = await run({
          subcommand,
          all,
          userId: MEMBER,
          roles: [MEMBER_ROLE],
        });
        expect(reply).toEqual({
          content: "Only officers can turn Hiumathy on or off.",
          flags: MessageFlags.Ephemeral,
        });
        expect(logChannel.send).not.toHaveBeenCalled();
      }
    }

    expect(await testDb.db.select().from(aiOff)).toEqual([]);
    expect(await testDb.db.select().from(actionLog)).toEqual([]);
    expect(await isOn(GENERAL)).toBe(true);
  });

  test("turns the AI off and back on in one channel", async () => {
    await reset();

    const off = await run({ subcommand: "off" });
    expect(off.reply).toEqual({
      content: `Hiumathy is now off in <#${GENERAL}>.`,
      flags: MessageFlags.Ephemeral,
    });
    expect(await isOn(GENERAL)).toBe(false);
    expect(await isOn(RANDOM)).toBe(true);
    expect(off.logChannel.send).toHaveBeenCalledWith({
      content: `<@${OFFICER}> turned Hiumathy off in <#${GENERAL}>.`,
      allowedMentions: { parse: [] },
    });

    const on = await run({ subcommand: "on" });
    expect(on.reply).toEqual({
      content: `Hiumathy is now on in <#${GENERAL}>.`,
      flags: MessageFlags.Ephemeral,
    });
    expect(await isOn(GENERAL)).toBe(true);

    const entries = await testDb.db.select().from(actionLog).orderBy(actionLog.id);
    expect(entries.map(({ actorId, action, targetId }) => ({ actorId, action, targetId }))).toEqual(
      [
        {
          actorId: OFFICER,
          action: "ai.off",
          targetId: GENERAL,
        },
        {
          actorId: OFFICER,
          action: "ai.on",
          targetId: GENERAL,
        },
      ],
    );
  });

  test("a command in a thread switches its parent channel", async () => {
    await reset();

    const { reply } = await run({
      subcommand: "off",
      channel: { id: THREAD_IN_GENERAL, parentId: GENERAL, thread: true },
    });

    expect(reply).toEqual({
      content: `Hiumathy is now off in <#${GENERAL}>.`,
      flags: MessageFlags.Ephemeral,
    });
    expect(await isOn(GENERAL)).toBe(false);
  });

  test("off all turns the AI off everywhere, and on all keeps per-channel offs", async () => {
    await reset();
    await run({ subcommand: "off", channel: RANDOM_CHANNEL });

    const offAll = await run({ subcommand: "off", all: true });
    expect(offAll.reply).toEqual({
      content: "Hiumathy is now off everywhere.",
      flags: MessageFlags.Ephemeral,
    });
    expect(await isOn(GENERAL)).toBe(false);
    expect(await isOn(RANDOM)).toBe(false);

    const onInChannel = await run({ subcommand: "on" });
    expect(onInChannel.reply).toEqual({
      content:
        `Hiumathy is now on in <#${GENERAL}>, but it is still off everywhere. ` +
        "Use `/hiumathy on all: True` to turn it back on.",
      flags: MessageFlags.Ephemeral,
    });
    expect(await isOn(GENERAL)).toBe(false);

    const onAll = await run({ subcommand: "on", all: true });
    expect(onAll.reply).toEqual({
      content: "Hiumathy is back on everywhere, except channels turned off one by one.",
      flags: MessageFlags.Ephemeral,
    });
    expect(await isOn(GENERAL)).toBe(true);
    expect(await isOn(RANDOM)).toBe(false);
    expect(onAll.logChannel.send).toHaveBeenCalledWith({
      content: `<@${OFFICER}> turned Hiumathy on everywhere.`,
      allowedMentions: { parse: [] },
    });
  });

  test("the switch survives a restart", async () => {
    await reset();
    await run({ subcommand: "off" });
    await run({ subcommand: "off", all: true });

    const restarted = openDatabase(testDb.url);
    try {
      const gate = new ReplyGate(isChannelOnInDatabase(restarted.db));
      expect(await isChannelOnInDatabase(restarted.db)(RANDOM)).toBe(false);
      expect(
        await gate.check({
          botId: "100000000000000099",
          botRoleId: undefined,
          authorId: MEMBER,
          authorIsBot: false,
          channelId: GENERAL,
          everyoneCanView: true,
          isReply: false,
          content: "<@100000000000000099> hi",
          now: 1_000_000,
        }),
      ).toEqual({ action: "ignore" });
    } finally {
      await restarted.close();
    }
  });

  test("the registered ai module answers the command", async () => {
    await reset();
    const client = new EventEmitter();
    await aiModule.register({
      client: client as unknown as Client,
      config: testConfig(testDb.url),
      db: testDb.db,
      logger,
    });

    const { interaction } = command({ subcommand: "off" });
    const replied = Promise.withResolvers<unknown>();
    interaction.reply.mockImplementation(async (options: unknown) => {
      replied.resolve(options);
    });
    client.emit("interactionCreate", { ...interaction, isChatInputCommand: () => true });

    expect(await replied.promise).toEqual({
      content: `Hiumathy is now off in <#${GENERAL}>.`,
      flags: MessageFlags.Ephemeral,
    });
    expect(await isOn(GENERAL)).toBe(false);
  });
});
