import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Client, ModalSubmitInteraction } from "discord.js";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";

import { registerEnabledModules } from "../src/core/bot.ts";
import { loadConfig } from "../src/core/config.ts";
import { runMigrations } from "../src/core/db.ts";
import { createLogger } from "../src/core/logger.ts";
import { formatChicago } from "../src/core/scheduler.ts";
import * as schema from "../src/core/schema.ts";

import { announcementsModule } from "../src/announcements/index.ts";
import { handleScheduleSubmit } from "../src/announcements/scheduled.ts";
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
    const logChannel = {
      id: LOG_CHANNEL,
      isSendable: () => true,
      send: mock(async (_options: unknown) => ({})),
    };
    const channels: Record<string, unknown> = {
      [SCREENING_CHANNEL]: screening,
      [LOG_CHANNEL]: logChannel,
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
        .where(eq(schema.actionLog.targetId, String(draftRow?.id)));
    };

    const jobs = () =>
      database.db
        .select({
          kind: schema.scheduledJobs.kind,
          runAt: schema.scheduledJobs.runAt,
          status: schema.scheduledJobs.status,
        })
        .from(schema.scheduledJobs);

    return {
      logChannel,
      botReply,
      schedulePost,
      row,
      approvals,
      jobs,
    };
  }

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
});
