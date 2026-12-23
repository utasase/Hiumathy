import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { type ChatInputCommandInteraction, type Client, Events, MessageFlags } from "discord.js";

import { loadConfig } from "../src/core/config.ts";
import { type Database, openDatabase, runMigrations } from "../src/core/db.ts";
import { createLogger } from "../src/core/logger.ts";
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
    deferReply: mock(async (_options: unknown) => {}),
    editReply: mock(async (_options: unknown) => {}),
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
    SASE_BULLETIN_CHANNEL_ID: "100000000000000007",
    SASE_FORMS_CHANNEL_ID: "100000000000000008",
    HOUSE_ROLE_IDS: "pokemon:100000000000000010",
  });
}

// Stands in for the database when a test needs no rows, or a database that fails.
// `insert` lets the registered module queue its SASE knowledge jobs.
function fakeDatabase(transaction: () => Promise<void>): Database {
  const insert = () => ({
    values: () => ({ onConflictDoNothing: () => ({ returning: async () => [] }) }),
  });
  return { transaction, insert } as unknown as Database;
}

function capturingLogger() {
  const errors: string[] = [];
  const logged = Promise.withResolvers<void>();
  const errorLogger = createLogger("ai", (level, line) => {
    if (level !== "error") return;
    errors.push(line);
    logged.resolve();
  });
  return { errors, logged: logged.promise, errorLogger };
}

async function runWith(
  interaction: ReturnType<typeof command>["interaction"],
  db: Database,
  commandLogger = logger,
) {
  await handleHiumathyCommand(interaction as unknown as ChatInputCommandInteraction, {
    officerRoleId: OFFICER_ROLE,
    actionLogChannelId: LOG_CHANNEL,
    db,
    logger: commandLogger,
  });
}

describe("/hiumathy without the database", () => {
  test("leaves other commands to other handlers", async () => {
    const { interaction } = command({ subcommand: "off", commandName: "register" });
    await runWith(
      interaction,
      fakeDatabase(async () => {
        throw new Error("must not touch the database");
      }),
    );
    expect(interaction.deferReply).not.toHaveBeenCalled();
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  test("defers the reply before saving, so a slow database can't expire it", async () => {
    const { interaction } = command({ subcommand: "off" });
    const steps: string[] = [];
    interaction.deferReply.mockImplementation(async () => {
      steps.push("defer");
    });

    await runWith(
      interaction,
      // Fails after recording the step, so the test needs no fake rows.
      fakeDatabase(async () => {
        steps.push("save");
        throw new Error("stop after saving");
      }),
    );

    expect(steps).toEqual(["defer", "save"]);
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  });

  test("a failed save says nothing changed, logs only the error type and posts nothing", async () => {
    const { interaction, logChannel } = command({ subcommand: "off" });
    const { errors, errorLogger } = capturingLogger();

    await runWith(
      interaction,
      fakeDatabase(async () => {
        throw new TypeError("connection to 10.0.0.5 refused");
      }),
      errorLogger,
    );

    expect(interaction.editReply).toHaveBeenCalledWith({
      content: "Couldn't save that change, so nothing was changed. Try again.",
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("TypeError");
    expect(errors[0]).not.toContain("10.0.0.5");
    expect(logChannel.send).not.toHaveBeenCalled();
  });

  test("the registered module logs an error when handling the command fails", async () => {
    const client = new EventEmitter();
    const { errors, logged, errorLogger } = capturingLogger();
    await aiModule.register({
      client: client as unknown as Client,
      config: testConfig("postgres://postgres:postgres@localhost:5432/hiumathy"),
      db: fakeDatabase(async () => {}),
      logger: errorLogger,
    });
    const { interaction } = command({ subcommand: "off" });
    interaction.deferReply.mockImplementation(async () => {
      throw new Error("Discord is down");
    });

    client.emit(Events.InteractionCreate, { ...interaction, isChatInputCommand: () => true });

    await logged;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Failed to handle /hiumathy");
    expect(errors[0]).toContain("Error");
    expect(errors[0]).not.toContain("Discord is down");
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
    const { errors, errorLogger } = capturingLogger();
    await runWith(interaction, testDb.db, errorLogger);
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(errors).toEqual([]);
    return { reply: interaction.editReply.mock.calls.at(-1)?.[0], logChannel };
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
    });
    expect(await isOn(GENERAL)).toBe(false);
  });

  test("a failed reply edit still posts to the action log", async () => {
    await reset();
    const { interaction, logChannel } = command({ subcommand: "off" });
    interaction.editReply.mockImplementation(async () => {
      throw new Error("Unknown interaction");
    });
    const { errors, errorLogger } = capturingLogger();

    await runWith(interaction, testDb.db, errorLogger);

    expect(logChannel.send).toHaveBeenCalledWith({
      content: `<@${OFFICER}> turned Hiumathy off in <#${GENERAL}>.`,
      allowedMentions: { parse: [] },
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Switched the AI, but a follow-up step failed");
    expect(errors[0]).toContain("Error");
    expect(errors[0]).not.toContain("Unknown interaction");
  });

  test("a switch that changes nothing says so and logs nothing", async () => {
    await reset();

    const alreadyOn = await run({ subcommand: "on" });
    expect(alreadyOn.reply).toEqual({ content: `Hiumathy is already on in <#${GENERAL}>.` });
    expect(alreadyOn.logChannel.send).not.toHaveBeenCalled();

    const alreadyOnAll = await run({ subcommand: "on", all: true });
    expect(alreadyOnAll.reply).toEqual({ content: "Hiumathy is already on everywhere." });
    expect(alreadyOnAll.logChannel.send).not.toHaveBeenCalled();
    expect(await testDb.db.select().from(actionLog)).toEqual([]);

    await run({ subcommand: "off" });
    await run({ subcommand: "off", all: true });
    const alreadyOff = await run({ subcommand: "off" });
    expect(alreadyOff.reply).toEqual({ content: `Hiumathy is already off in <#${GENERAL}>.` });
    expect(alreadyOff.logChannel.send).not.toHaveBeenCalled();

    const alreadyOffAll = await run({ subcommand: "off", all: true });
    expect(alreadyOffAll.reply).toEqual({ content: "Hiumathy is already off everywhere." });
    expect(alreadyOffAll.logChannel.send).not.toHaveBeenCalled();
    expect(await testDb.db.select().from(actionLog)).toHaveLength(2);
  });

  test("off all turns the AI off everywhere, and on all keeps per-channel offs", async () => {
    await reset();
    await run({ subcommand: "off", channel: RANDOM_CHANNEL });
    await run({ subcommand: "off" });

    const offAll = await run({ subcommand: "off", all: true });
    expect(offAll.reply).toEqual({
      content: "Hiumathy is now off everywhere.",
    });
    expect(await isOn(GENERAL)).toBe(false);
    expect(await isOn(RANDOM)).toBe(false);

    const onInChannel = await run({ subcommand: "on" });
    expect(onInChannel.reply).toEqual({
      content:
        `Hiumathy is now on in <#${GENERAL}>, but it is still off everywhere. ` +
        "Use `/hiumathy on all: True` to turn it back on.",
    });
    expect(await isOn(GENERAL)).toBe(false);

    const onAgain = await run({ subcommand: "on" });
    expect(onAgain.reply).toEqual({
      content:
        `Hiumathy is already on in <#${GENERAL}>, but it is still off everywhere. ` +
        "Use `/hiumathy on all: True` to turn it back on.",
    });
    expect(onAgain.logChannel.send).not.toHaveBeenCalled();

    const onAll = await run({ subcommand: "on", all: true });
    expect(onAll.reply).toEqual({
      content: "Hiumathy is back on everywhere, except channels turned off one by one.",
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
    interaction.editReply.mockImplementation(async (options: unknown) => {
      replied.resolve(options);
    });
    client.emit("interactionCreate", { ...interaction, isChatInputCommand: () => true });

    expect(await replied.promise).toEqual({
      content: `Hiumathy is now off in <#${GENERAL}>.`,
    });
    expect(await isOn(GENERAL)).toBe(false);
  });
});
