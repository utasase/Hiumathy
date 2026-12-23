import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import type {
  ButtonInteraction,
  ChatInputCommandInteraction,
  Client,
  ModalSubmitInteraction,
} from "discord.js";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";

import { registerEnabledModules } from "../src/core/bot.ts";
import { loadConfig } from "../src/core/config.ts";
import { runMigrations } from "../src/core/db.ts";
import { createLogger } from "../src/core/logger.ts";
import { formatChicago, type HandlersByKind, runDueJobs, schedule } from "../src/core/scheduler.ts";
import * as schema from "../src/core/schema.ts";

import { handleConfirmAnnouncement } from "../src/announcements/approval.ts";
import { announcementsModule } from "../src/announcements/index.ts";
import {
  handleScheduledCommand,
  handleScheduleSubmit,
  recoverStuckPosts,
} from "../src/announcements/scheduled.ts";
import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

const OFFICER_ROLE = "100000000000000001";
const MEMBER_ROLE = "100000000000000002";
const LOG_CHANNEL = "100000000000000003";
const SCREENING_CHANNEL = "100000000000000005";
const BULLETIN_CHANNEL = "100000000000000007";
const GUILD = "100000000000000009";
const AUTHOR = "100000000000000020";
const APPROVER = "100000000000000040";
const BOT_REPLY = "100000000000000012";
const OTHER_CHANNEL = "100000000000000011";
const BOT = { id: "100000000000000099", username: "Hiumathy" };
const MINUTE = 60_000;
const GUILD_ROLES = [
  { id: MEMBER_ROLE, name: "members" },
  { id: OFFICER_ROLE, name: "officers" },
];
const logger = createLogger("announcements-scheduled.test", () => {});

const config = loadConfig({
  HIUMATHY_TOKEN: "fake-token",
  DATABASE_URL: "postgres://postgres:postgres@localhost:5432/hiumathy",
  LLM_BASE_URL: "https://api.example.com/v1",
  LLM_MODEL: "test-model",
  OFFICERS_ROLE_ID: OFFICER_ROLE,
  MEMBERS_ROLE_ID: MEMBER_ROLE,
  ACTION_LOG_CHANNEL_ID: LOG_CHANNEL,
  ANNOUNCEMENTS_CHANNEL_ID: "100000000000000004",
  ANNOUNCEMENT_SCREENING_CHANNEL_ID: SCREENING_CHANNEL,
  SASE_BULLETIN_CHANNEL_ID: BULLETIN_CHANNEL,
  SASE_FORMS_CHANNEL_ID: "100000000000000008",
  HOUSE_ROLE_IDS: "pokemon:100000000000000010",
  ENABLED_MODULES: "announcements",
});

// A whole minute in Chicago, `minutes` to `minutes + 1` ahead of now, as an officer types it.
function minutesAhead(minutes: number): { text: string; runAt: Date } {
  const runAt = new Date(Math.floor((Date.now() + (minutes + 1) * MINUTE) / MINUTE) * MINUTE);
  return { text: formatChicago(runAt), runAt };
}

const draftMessageOf = (id: string) => ({
  id,
  content: "Meeting today",
  editedTimestamp: null,
  attachments: new Map(),
  guild: { roles: { cache: new Map() } },
});

// What a ready client looks like to the command registration, which then logs and skips.
const notInAGuild = { guilds: { cache: { first: () => undefined } } };

const notAButton = {
  isMessageContextMenuCommand: () => false,
  isModalSubmit: () => false,
  isChatInputCommand: () => false,
  isButton: () => false,
  isAnySelectMenu: () => false,
};

describe("scheduling without the database", () => {
  const db = drizzle.mock({ schema }); // these paths must return before touching the database

  function submit(when: string, roles = [OFFICER_ROLE]) {
    const interaction = {
      customId: `announcement:schedule-at:100000000000000010:${BOT_REPLY}`,
      guildId: GUILD,
      member: { roles },
      user: { id: APPROVER },
      fields: { getTextInputValue: () => when },
      reply: mock(async (_options: unknown) => {}),
    };
    const done = handleScheduleSubmit(interaction as unknown as ModalSubmitInteraction, {
      officerRoleId: OFFICER_ROLE,
      bulletinChannelId: BULLETIN_CHANNEL,
      actionLogChannelId: LOG_CHANNEL,
      db,
      logger,
    });
    return { interaction, done };
  }

  test("a non-officer cannot schedule a post", async () => {
    const { interaction, done } = submit(minutesAhead(5).text, [MEMBER_ROLE]);
    await done;
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: "You do not have permission to approve announcements." }),
    );
  });

  test("a time in the past is refused", async () => {
    const { interaction, done } = submit(minutesAhead(-10).text);
    await done;
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: "Pick a time in the future." }),
    );
  });

  test("a time skipped by daylight saving is refused with its reason", async () => {
    const { interaction, done } = submit("2027-03-14 02:30");
    await done;
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "That time doesn't exist in Central time because of the daylight-saving change.",
      }),
    );
  });

  test("a time more than 6 months ahead is refused", async () => {
    const { interaction, done } = submit(minutesAhead(184 * 24 * 60).text);
    await done;
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: "Pick a time within the next 6 months." }),
    );
  });

  test("text that is not a date and time is refused", async () => {
    const { interaction, done } = submit("next friday 6pm");
    await done;
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "Type the time as YYYY-MM-DD HH:MM in Central time, like 2027-01-15 18:00.",
      }),
    );
  });
});

describe("/scheduled without the database", () => {
  const db = drizzle.mock({ schema }); // these paths must return before touching the database

  test.each(["list", "cancel"])("a non-officer cannot use /scheduled %s", async (subcommand) => {
    const interaction = {
      commandName: "scheduled",
      guildId: GUILD,
      member: { roles: [MEMBER_ROLE] },
      user: { id: APPROVER },
      options: { getSubcommand: () => subcommand, getInteger: () => 1 },
      deferReply: mock(async (_options: unknown) => {}),
      editReply: mock(async (_options: unknown) => {}),
    };
    await handleScheduledCommand(interaction as unknown as ChatInputCommandInteraction, {
      officerRoleId: OFFICER_ROLE,
      actionLogChannelId: LOG_CHANNEL,
      db,
      logger,
    });
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: 64 });
    expect(interaction.editReply).toHaveBeenCalledWith({
      content: "Only officers can see or cancel scheduled posts.",
    });
  });
});

describe.skipIf(!hasTestDatabase)("scheduled posts (real Postgres)", () => {
  let database: TestDatabase;
  let nextId = 300000000000000000n;

  beforeAll(async () => {
    database = await createTestDatabase();
    await runMigrations(database.db);
  });

  afterAll(async () => {
    await database?.drop();
  });

  beforeEach(async () => {
    await database.db.delete(schema.scheduledJobs);
    await database.db.delete(schema.draftedAnnouncements);
    await database.db.delete(schema.actionLog);
  });

  /** A pending draft, a fake Discord around it, and a way to start the bot on it. */
  async function setup() {
    const draftId = String(nextId++);
    await database.db.insert(schema.draftedAnnouncements).values({
      draftMessageId: draftId,
      authorId: AUTHOR,
      sourceChannelId: SCREENING_CHANNEL,
      botMessageId: BOT_REPLY,
    });

    const draft = {
      id: draftId,
      content: "@Hiumathy @-members Meeting today",
      editedTimestamp: null as number | null,
      attachments: new Map(),
      guild: { roles: { cache: new Map(GUILD_ROLES.map((r) => [r.id, r])) } },
    };
    const botReply = { embeds: [], edit: mock(async (_options: unknown) => botReply) };
    const screening = {
      id: SCREENING_CHANNEL,
      isSendable: () => true,
      messages: {
        fetch: async ({ message }: { message: string }) => (message === draftId ? draft : botReply),
      },
    };
    const announcement = {
      id: "100000000000000030",
      url: `https://discord.com/channels/${GUILD}/${BULLETIN_CHANNEL}/100000000000000030`,
    };
    const bulletin = {
      id: BULLETIN_CHANNEL,
      isSendable: () => true,
      send: mock(async (_options: unknown) => announcement),
    };
    const logChannel = {
      id: LOG_CHANNEL,
      isSendable: () => true,
      send: mock(async (_options: unknown) => ({})),
    };
    const earlierPost = {
      id: "100000000000000031",
      url: `https://discord.com/channels/${GUILD}/${OTHER_CHANNEL}/100000000000000031`,
      edit: mock(async (_options: unknown) => earlierPost),
    };
    const other = {
      id: OTHER_CHANNEL,
      isSendable: () => true,
      send: mock(async (_options: unknown) => earlierPost),
      messages: { fetch: async () => earlierPost },
    };
    const channels: Record<string, unknown> = {
      [SCREENING_CHANNEL]: screening,
      [BULLETIN_CHANNEL]: bulletin,
      [LOG_CHANNEL]: logChannel,
      [OTHER_CHANNEL]: other,
    };
    const fetchChannel = async (id: string) => channels[id] ?? null;

    /** Registers announcements the way the bot does at startup, on a fresh client. */
    async function startBot() {
      const client = Object.assign(new EventEmitter(), {
        user: BOT,
        channels: { fetch: fetchChannel },
      });
      const { jobHandlers } = await registerEnabledModules({
        config,
        modules: [announcementsModule],
        client: client as unknown as Client,
        database: { db: database.db, close: async () => {} },
      });
      return { client, jobHandlers };
    }

    function modalSubmit(when: string, userId = APPROVER) {
      const replied = Promise.withResolvers<string>();
      const interaction = {
        ...notAButton,
        isModalSubmit: () => true,
        customId: `announcement:schedule-at:${draftId}:${BOT_REPLY}`,
        guildId: GUILD,
        member: { roles: [OFFICER_ROLE] },
        user: { id: userId },
        message: { createdTimestamp: Date.now() },
        channel: screening,
        client: { user: BOT, channels: { fetch: fetchChannel } },
        fields: { getTextInputValue: (id: string) => (id === "when" ? when : "") },
        reply: async (options: { content: string }) => replied.resolve(options.content),
        deferUpdate: mock(async () => {}),
        editReply: async (options: { content: string }) => replied.resolve(options.content),
      };
      return { interaction, replied: replied.promise };
    }

    async function slash(subcommand: "list" | "cancel", id?: number, userId = APPROVER) {
      const { client } = await startBot();
      const replied = Promise.withResolvers<string>();
      client.emit("interactionCreate", {
        ...notAButton,
        isModalSubmit: () => false,
        isChatInputCommand: () => true,
        commandName: "scheduled",
        guildId: GUILD,
        member: { roles: [OFFICER_ROLE] },
        user: { id: userId },
        client: { user: BOT, channels: { fetch: fetchChannel } },
        options: { getSubcommand: () => subcommand, getInteger: () => id ?? null },
        deferReply: async () => {},
        editReply: async (options: { content: string }) => replied.resolve(options.content),
      });
      return replied.promise;
    }

    async function schedulePost(when: string, userId = APPROVER) {
      const { client } = await startBot();
      const { interaction, replied } = modalSubmit(when, userId);
      client.emit("interactionCreate", interaction);
      return replied;
    }

    const row = async () => {
      const [found] = await database.db
        .select()
        .from(schema.draftedAnnouncements)
        .where(eq(schema.draftedAnnouncements.draftMessageId, draftId));
      return found;
    };

    const approvals = async () => {
      const draftRow = await row();
      return database.db
        .select({ actorId: schema.actionLog.actorId, action: schema.actionLog.action })
        .from(schema.actionLog)
        .where(eq(schema.actionLog.targetId, String(draftRow?.id)))
        .orderBy(schema.actionLog.id);
    };

    const jobs = () =>
      database.db
        .select({
          kind: schema.scheduledJobs.kind,
          runAt: schema.scheduledJobs.runAt,
          status: schema.scheduledJobs.status,
        })
        .from(schema.scheduledJobs);

    const run = (handlers: HandlersByKind, now: Date) =>
      runDueJobs(database.db, handlers, now, logger, {
        client: { user: BOT, channels: { fetch: fetchChannel } } as unknown as Client,
        channelId: LOG_CHANNEL,
      });

    // Resolves with what is first sent through `fake` once the bot is ready.
    function nextCall(fake: {
      mockImplementationOnce(fn: (options: unknown) => unknown): unknown;
    }) {
      const called = Promise.withResolvers<unknown>();
      fake.mockImplementationOnce(async (options: unknown) => {
        called.resolve(options);
        return botReply;
      });
      return called.promise;
    }

    return {
      draftId,
      draft,
      bulletin,
      other,
      earlierPost,
      nextCall,
      logChannel,
      botReply,
      startBot,
      modalSubmit,
      slash,
      schedulePost,
      row,
      approvals,
      jobs,
      run,
    };
  }

  test("a post scheduled 5 minutes ahead goes out on time, even across a restart", async () => {
    const { bulletin, startBot, schedulePost, row, approvals, run } = await setup();
    const { text, runAt } = minutesAhead(5);

    expect(await schedulePost(text)).toBe(
      `Announcement scheduled for ${text} Central time in <#${BULLETIN_CHANNEL}>.`,
    );

    // The bot restarts before the post is due.
    const { jobHandlers } = await startBot();
    await run(jobHandlers, new Date(runAt.getTime() - MINUTE));
    expect(bulletin.send).not.toHaveBeenCalled();

    await run(jobHandlers, runAt);
    await run(jobHandlers, new Date(runAt.getTime() + MINUTE));

    expect(bulletin.send).toHaveBeenCalledTimes(1);
    expect(bulletin.send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: `<@&${MEMBER_ROLE}> Meeting today`,
        allowedMentions: { parse: [], roles: [MEMBER_ROLE] },
      }),
    );
    expect(await row()).toMatchObject({
      status: "published",
      targetChannelId: BULLETIN_CHANNEL,
      announcementMessageId: "100000000000000030",
    });
    expect(await approvals()).toEqual([{ actorId: APPROVER, action: "announcement.approve" }]);
  });

  test("scheduling is logged as the approval, posted to the action log and shown on the prompt", async () => {
    const { logChannel, botReply, schedulePost, row, approvals, jobs } = await setup();
    const { text, runAt } = minutesAhead(5);

    await schedulePost(text);

    expect((await row())?.status).toBe("scheduled");
    expect(await approvals()).toEqual([{ actorId: APPROVER, action: "announcement.approve" }]);
    expect(await jobs()).toEqual([{ kind: "announcement.post", runAt, status: "pending" }]);
    expect(logChannel.send).toHaveBeenCalledTimes(1);
    const [[edited]] = botReply.edit.mock.calls as unknown as [
      [{ embeds: { toJSON(): unknown }[]; components: unknown[] }],
    ];
    expect(edited.embeds[0]?.toJSON()).toMatchObject({
      title: "🕒 Announcement Scheduled",
      fields: expect.arrayContaining([
        { name: "Posts At", value: `${text} Central time`, inline: true },
      ]),
    });
    expect(edited.components).toEqual([]);
  });

  test("two officers scheduling at once make one job and one approval", async () => {
    const { schedulePost, approvals, jobs } = await setup();
    const { text } = minutesAhead(5);

    const replies = await Promise.all([schedulePost(text), schedulePost(text)]);

    expect(replies.filter((r) => r.startsWith("Announcement scheduled"))).toHaveLength(1);
    expect(await jobs()).toHaveLength(1);
    expect(await approvals()).toHaveLength(1);
  });

  test("the draft's author cannot schedule it and nothing changes", async () => {
    const { schedulePost, row, approvals, jobs } = await setup();

    expect(await schedulePost(minutesAhead(5).text, AUTHOR)).toBe(
      "You can't approve a draft you wrote.",
    );

    expect((await row())?.status).toBe("pending");
    expect(await approvals()).toEqual([]);
    expect(await jobs()).toEqual([]);
  });

  test("a scheduled draft cannot also be scheduled again", async () => {
    const { schedulePost, jobs } = await setup();

    await schedulePost(minutesAhead(5).text);
    expect(await schedulePost(minutesAhead(20).text, "100000000000000041")).toBe(
      `Already handled by <@${APPROVER}>`,
    );
    expect(await jobs()).toHaveLength(1);
  });

  test("a draft edited after it was scheduled is not posted", async () => {
    const { draft, bulletin, startBot, schedulePost, row, run } = await setup();
    const { text, runAt } = minutesAhead(5);
    await schedulePost(text);

    draft.editedTimestamp = Date.now() + 1;
    const { jobHandlers } = await startBot();
    await run(jobHandlers, runAt);

    expect(bulletin.send).not.toHaveBeenCalled();
    expect((await row())?.status).toBe("pending");
  });

  test("a draft edited while it is being scheduled is not posted", async () => {
    const { draftId, draft, bulletin, startBot, modalSubmit, row, run } = await setup();
    const { text, runAt } = minutesAhead(5);
    const { client } = await startBot();
    const { interaction, replied } = modalSubmit(text);
    interaction.message = { createdTimestamp: Date.now() - MINUTE };
    const { fetch } = interaction.channel.messages;
    // The edit lands just after the review read the draft.
    interaction.channel = {
      ...interaction.channel,
      messages: {
        fetch: async (options: { message: string }) => {
          const found = { ...(await fetch(options)) };
          if (options.message === draftId) draft.editedTimestamp = Date.now();
          return found as Awaited<ReturnType<typeof fetch>>;
        },
      },
    };
    client.emit("interactionCreate", interaction);
    expect(await replied).toStartWith("Announcement scheduled");

    const { jobHandlers } = await startBot();
    await run(jobHandlers, runAt);

    expect(bulletin.send).not.toHaveBeenCalled();
    expect((await row())?.status).toBe("pending");
  });

  test("a draft published earlier and then edited can be scheduled, and updates its post", async () => {
    const { draftId, bulletin, other, earlierPost, startBot, schedulePost, row, run } =
      await setup();
    await database.db
      .update(schema.draftedAnnouncements)
      .set({ announcementMessageId: earlierPost.id, targetChannelId: OTHER_CHANNEL })
      .where(eq(schema.draftedAnnouncements.draftMessageId, draftId));
    const { text, runAt } = minutesAhead(5);

    expect(await schedulePost(text)).toBe(
      `Announcement scheduled for ${text} Central time in <#${OTHER_CHANNEL}>.`,
    );
    const { jobHandlers } = await startBot();
    await run(jobHandlers, runAt);

    expect(earlierPost.edit).toHaveBeenCalledWith(
      expect.objectContaining({ content: `<@&${MEMBER_ROLE}> Meeting today` }),
    );
    expect(other.send).not.toHaveBeenCalled();
    expect(bulletin.send).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({ status: "published", targetChannelId: OTHER_CHANNEL });
  });

  const approveButtonOf = (options: unknown): string => {
    const [actionRow] = (options as { components: { toJSON(): unknown }[] }).components;
    const json = actionRow?.toJSON() as { components: { custom_id: string }[] };
    return json.components[0]?.custom_id ?? "";
  };

  // Moves the scheduled post back in time, as if the bot had been off since before it was due.
  async function dueMinutesAgo(minutes: number, status?: "missed") {
    await database.db
      .update(schema.scheduledJobs)
      .set({ runAt: new Date(Date.now() - minutes * MINUTE), ...(status ? { status } : {}) });
  }

  test.each([
    ["is still waiting, 20 minutes late", undefined],
    ["was already marked missed", "missed" as const],
  ])(
    "a post missed while the bot was offline needs approving again (job %s)",
    async (_label, status) => {
      const {
        draftId,
        bulletin,
        logChannel,
        botReply,
        nextCall,
        startBot,
        schedulePost,
        row,
        jobs,
        run,
      } = await setup();
      await schedulePost(minutesAhead(5).text);
      const id = (await row())?.id;
      await dueMinutesAgo(20, status);

      const { client, jobHandlers } = await startBot();
      const prompt = nextCall(botReply.edit);
      const logged = nextCall(logChannel.send);
      client.emit("clientReady", notInAGuild);

      expect(approveButtonOf(await prompt)).toBe(`announcement:approve:${draftId}`);
      expect(await logged).toEqual({
        content: `Scheduled post #${id} was missed while the bot was offline; it needs approving again.`,
        allowedMentions: { parse: [] },
      });
      expect((await row())?.status).toBe("pending");
      expect((await jobs()).filter((job) => job.status === "pending")).toEqual([]);
      await run(jobHandlers, new Date());
      expect(bulletin.send).not.toHaveBeenCalled();
    },
  );

  test("a post due a few minutes ago at startup still goes out", async () => {
    const { bulletin, startBot, schedulePost, row, run } = await setup();
    await schedulePost(minutesAhead(5).text);
    await dueMinutesAgo(5);

    const { client, jobHandlers } = await startBot();
    client.emit("clientReady", notInAGuild);
    await run(jobHandlers, new Date());

    expect(bulletin.send).toHaveBeenCalledTimes(1);
    expect((await row())?.status).toBe("published");
  });

  test("a post that would be missed moments after startup counts as missed", async () => {
    const { draftId, logChannel, botReply, nextCall, startBot, schedulePost, row } = await setup();
    await schedulePost(minutesAhead(5).text);
    // Still inside the 15-minute window, but too close to its end to count on the scheduler.
    await dueMinutesAgo(12);

    const { client } = await startBot();
    const prompt = nextCall(botReply.edit);
    const logged = nextCall(logChannel.send);
    client.emit("clientReady", notInAGuild);

    expect(approveButtonOf(await prompt)).toBe(`announcement:approve:${draftId}`);
    expect(await logged).toMatchObject({ content: expect.stringContaining("was missed") });
    expect((await row())?.status).toBe("pending");
  });

  test("a scheduled post that went out but could not be saved is reported at once, and at startup", async () => {
    const { bulletin, logChannel, botReply, nextCall, startBot, schedulePost, row, run } =
      await setup();
    const { text, runAt } = minutesAhead(5);
    await schedulePost(text);
    const id = (await row())?.id;
    await database.db.execute(
      sql.raw(`
        CREATE FUNCTION fail_publish() RETURNS trigger AS $$
        BEGIN
          IF NEW.status = 'published' THEN RAISE EXCEPTION 'save failed'; END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`),
    );
    await database.db.execute(
      sql.raw(`CREATE TRIGGER fail_publish BEFORE UPDATE ON drafted_announcements
        FOR EACH ROW EXECUTE FUNCTION fail_publish()`),
    );
    try {
      const { jobHandlers } = await startBot();
      logChannel.send.mockClear();
      await run(jobHandlers, runAt);
    } finally {
      await database.db.execute(sql.raw("DROP TRIGGER fail_publish ON drafted_announcements"));
      await database.db.execute(sql.raw("DROP FUNCTION fail_publish()"));
    }

    expect(bulletin.send).toHaveBeenCalledTimes(1);
    expect(logChannel.send).toHaveBeenCalledWith({
      content: `Scheduled post #${id} went out but couldn't be saved; check it before approving it again.`,
      allowedMentions: { parse: [] },
    });
    expect((await row())?.status).toBe("publishing");

    const { client } = await startBot();
    const prompt = nextCall(botReply.edit);
    const logged = nextCall(logChannel.send);
    client.emit("clientReady", notInAGuild);

    await prompt;
    expect(await logged).toEqual({
      content: `Scheduled post #${id} went out but couldn't be saved; check it before approving it again.`,
      allowedMentions: { parse: [] },
    });
    expect((await row())?.status).toBe("pending");
  });

  test("a post with no recorded approver names nobody as its approver", async () => {
    const { logChannel, botReply, startBot, schedulePost, run } = await setup();
    const { text, runAt } = minutesAhead(5);
    await schedulePost(text);
    await database.db.delete(schema.actionLog);
    logChannel.send.mockClear();
    botReply.edit.mockClear();

    const { jobHandlers } = await startBot();
    await run(jobHandlers, runAt);

    const [[logged]] = logChannel.send.mock.calls as unknown as [
      [{ embeds: { toJSON(): unknown }[] }],
    ];
    expect(logged.embeds[0]?.toJSON()).toMatchObject({
      description: `<@${AUTHOR}>’s message was published.`,
    });
    const [[edited]] = botReply.edit.mock.calls as unknown as [
      [{ embeds: { toJSON(): unknown }[] }],
    ];
    const embed = edited.embeds[0]?.toJSON() as { fields: { name: string }[] } | undefined;
    expect(embed?.fields.map((field) => field.name)).toEqual([
      "Announcement",
      "Submitted By",
      "Posted To",
    ]);
    expect(JSON.stringify(embed)).not.toContain("unknown");
  });

  test("a scheduled post interrupted while posting gets its Approve button back", async () => {
    const { draftId, logChannel, botReply, nextCall, startBot, row } = await setup();
    const [draftRow] = await database.db
      .update(schema.draftedAnnouncements)
      .set({ status: "publishing" })
      .where(eq(schema.draftedAnnouncements.draftMessageId, draftId))
      .returning();
    await schedule(database.db, {
      kind: "announcement.post",
      key: `announcement:${draftRow?.id}`,
      runAt: new Date(Date.now() - MINUTE),
    });
    await database.db.update(schema.scheduledJobs).set({ status: "running" });

    const { client } = await startBot();
    const prompt = nextCall(botReply.edit);
    const logged = nextCall(logChannel.send);
    client.emit("clientReady", notInAGuild);

    expect(approveButtonOf(await prompt)).toBe(`announcement:approve:${draftId}`);
    expect(await logged).toEqual({
      content:
        `Scheduled post #${draftRow?.id} was interrupted while posting; ` +
        "check whether it went out before approving it again.",
      allowedMentions: { parse: [] },
    });
    expect((await row())?.status).toBe("pending");
  });

  test("a Confirm cut off by a restart is not taken for an earlier scheduled post", async () => {
    const { draftId, bulletin, row } = await setup();
    const [draftRow] = await database.db
      .select()
      .from(schema.draftedAnnouncements)
      .where(eq(schema.draftedAnnouncements.draftMessageId, draftId));
    // An earlier scheduled post of this draft failed before it went out, leaving its job record.
    await schedule(database.db, {
      kind: "announcement.post",
      key: `announcement:${draftRow?.id}`,
      runAt: new Date(Date.now() - MINUTE),
    });
    await database.db.update(schema.scheduledJobs).set({ status: "failed" });

    const sending = Promise.withResolvers<void>();
    bulletin.send.mockImplementationOnce(() => {
      sending.resolve();
      return new Promise(() => {}); // the restart cuts it off here
    });
    const fetchChannel = async (id: string) => (id === BULLETIN_CHANNEL ? bulletin : null);
    void handleConfirmAnnouncement(
      {
        customId: `announcement:confirm:${draftId}:${BULLETIN_CHANNEL}:${BOT_REPLY}`,
        guildId: GUILD,
        member: { roles: [OFFICER_ROLE] },
        user: { id: APPROVER },
        message: { createdTimestamp: Date.now() },
        channel: { messages: { fetch: async () => draftMessageOf(draftId) } },
        client: { user: BOT, channels: { fetch: fetchChannel } },
        deferUpdate: async () => {},
        editReply: async () => {},
      } as unknown as ButtonInteraction,
      OFFICER_ROLE,
      database.db,
      logger,
      LOG_CHANNEL,
    );
    await sending.promise;
    expect((await row())?.status).toBe("publishing");

    expect(await recoverStuckPosts(database.db, new Date())).toEqual([]);
  });

  test("/scheduled list shows each pending post with its Central time, soonest first", async () => {
    const later = await setup();
    const sooner = await setup();
    const at20 = minutesAhead(20);
    const at5 = minutesAhead(5);
    await later.schedulePost(at20.text);
    await sooner.schedulePost(at5.text);
    const laterId = (await later.row())?.id;
    const soonerId = (await sooner.row())?.id;

    expect(await sooner.slash("list")).toBe(
      [
        "Scheduled posts (Central time):",
        `#${soonerId} · ${at5.text} · https://discord.com/channels/${GUILD}/${SCREENING_CHANNEL}/${sooner.draftId}`,
        `#${laterId} · ${at20.text} · https://discord.com/channels/${GUILD}/${SCREENING_CHANNEL}/${later.draftId}`,
      ].join("\n"),
    );
  });

  test("/scheduled list shows a scheduled post whose job will not run as missed", async () => {
    const missed = await setup();
    const waiting = await setup();
    await missed.schedulePost(minutesAhead(5).text);
    const at20 = minutesAhead(20);
    await waiting.schedulePost(at20.text);
    const missedId = (await missed.row())?.id;
    await database.db
      .update(schema.scheduledJobs)
      .set({ status: "missed" })
      .where(eq(schema.scheduledJobs.key, `announcement:${missedId}`));

    // Marked missed while the bot runs, so no restart has put it back yet: ask without restarting.
    const replied = Promise.withResolvers<string>();
    await handleScheduledCommand(
      {
        commandName: "scheduled",
        guildId: GUILD,
        member: { roles: [OFFICER_ROLE] },
        options: { getSubcommand: () => "list" },
        deferReply: async () => {},
        editReply: async (options: { content: string }) => replied.resolve(options.content),
      } as unknown as ChatInputCommandInteraction,
      { officerRoleId: OFFICER_ROLE, actionLogChannelId: LOG_CHANNEL, db: database.db, logger },
    );
    expect(await replied.promise).toBe(
      [
        "Scheduled posts (Central time):",
        `#${(await waiting.row())?.id} · ${at20.text} · https://discord.com/channels/${GUILD}/${SCREENING_CHANNEL}/${waiting.draftId}`,
        `#${missedId} · missed – cancel it to approve again · https://discord.com/channels/${GUILD}/${SCREENING_CHANNEL}/${missed.draftId}`,
      ].join("\n"),
    );
  });

  test("/scheduled list says so when nothing is scheduled", async () => {
    const { slash } = await setup();
    expect(await slash("list")).toBe("No posts are scheduled.");
  });

  test("/scheduled cancel takes the post off the schedule, logs it, and it never goes out", async () => {
    const {
      bulletin,
      logChannel,
      botReply,
      startBot,
      schedulePost,
      slash,
      row,
      approvals,
      jobs,
      run,
    } = await setup();
    const { text, runAt } = minutesAhead(5);
    await schedulePost(text);
    const id = (await row())?.id;
    logChannel.send.mockClear();
    botReply.edit.mockClear();

    expect(await slash("cancel", id)).toBe(`Cancelled scheduled post #${id}.`);

    expect((await row())?.status).toBe("pending");
    expect(await jobs()).toEqual([]);
    expect(await approvals()).toEqual([
      { actorId: APPROVER, action: "announcement.approve" },
      { actorId: APPROVER, action: "announcement.cancel" },
    ]);
    expect(logChannel.send).toHaveBeenCalledTimes(1);
    const [[logged]] = logChannel.send.mock.calls as unknown as [
      [{ embeds: { toJSON(): unknown }[] }],
    ];
    expect(logged.embeds[0]?.toJSON()).toMatchObject({
      title: "🚫 Scheduled Announcement Cancelled",
      description: `<@${APPROVER}> cancelled scheduled post #${id} by <@${AUTHOR}>.`,
    });
    expect(botReply.edit).toHaveBeenCalledTimes(1);

    const { jobHandlers } = await startBot();
    await run(jobHandlers, runAt);
    expect(bulletin.send).not.toHaveBeenCalled();
  });

  test("/scheduled cancel with an unknown ID changes nothing", async () => {
    const { logChannel, slash } = await setup();
    expect(await slash("cancel", 999999)).toBe("No scheduled post has ID #999999.");
    expect(logChannel.send).not.toHaveBeenCalled();
  });

  test("a cancelled draft can be scheduled again", async () => {
    const { schedulePost, slash, row, jobs } = await setup();
    await schedulePost(minutesAhead(5).text);
    await slash("cancel", (await row())?.id);

    const { text, runAt } = minutesAhead(30);
    expect(await schedulePost(text)).toStartWith("Announcement scheduled");
    expect(await jobs()).toEqual([{ kind: "announcement.post", runAt, status: "pending" }]);
  });

  test("/scheduled list stays under Discord's 2,000-character limit", async () => {
    const first = await setup();
    const { text } = minutesAhead(5);
    for (let i = 0; i < 39; i++) {
      await (await setup()).schedulePost(text);
    }
    await first.schedulePost(text);

    const reply = await first.slash("list");

    expect(reply.length).toBeLessThanOrEqual(2000);
    expect(reply.split("\n")[0]).toBe("Scheduled posts (Central time):");
    expect(reply).toMatch(/\n…and \d+ more\.$/);
    const shown = reply.split("\n").filter((line) => line.startsWith("#")).length;
    expect(reply).toEndWith(`…and ${40 - shown} more.`);
  });
});
