import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { SQL } from "bun";
import { EventEmitter } from "node:events";
import type { ButtonInteraction, Client, MessageContextMenuCommandInteraction } from "discord.js";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";

import { registerEnabledModules } from "../src/core/bot.ts";
import { loadConfig } from "../src/core/config.ts";
import { type DatabaseHandle, openDatabase, runMigrations } from "../src/core/db.ts";
import { createLogger, type LogWriter } from "../src/core/logger.ts";
import { schedule } from "../src/core/scheduler.ts";
import * as schema from "../src/core/schema.ts";

import {
  handleApprovalButton,
  handleConfirmAnnouncement,
  handleSubmitDraftCommand,
} from "../src/announcements/approval.ts";
import { SUBMIT_DRAFT_COMMAND_NAME } from "../src/announcements/command.ts";
import { prepareAnnouncement } from "../src/announcements/drafts.ts";
import { announcementsModule } from "../src/announcements/index.ts";

const OFFICER_ROLE = "100000000000000001";
const LOG_CHANNEL = "100000000000000003";
const AUTHOR = "100000000000000020";
const APPROVER = "100000000000000040";
const MEMBER_ROLE = "100000000000000002";
const BOT = { id: "100000000000000099", username: "Hiumathy" };
const logger = createLogger("announcements.test", () => {});
const GUILD_ROLES = [
  { id: MEMBER_ROLE, name: "members" },
  { id: OFFICER_ROLE, name: "officers" },
];

describe("prepareAnnouncement", () => {
  test.each([`<@${BOT.id}>`, `<@!${BOT.id}>`, "@Hiumathy", "@hiumathy"])("removes %s", (tag) => {
    expect(prepareAnnouncement(`${tag} Meeting today`, BOT, GUILD_ROLES).content).toBe(
      "Meeting today",
    );
  });

  test("turns @-members into a real role mention", () => {
    expect(prepareAnnouncement("Hi @-Members", BOT, GUILD_ROLES)).toEqual({
      content: `Hi <@&${MEMBER_ROLE}>`,
      roles: [MEMBER_ROLE],
    });
  });

  test("leaves the rest of the text unchanged", () => {
    const rest = "**Meeting** at 5pm!\n\n- Room 101\n- email a@b.com  https://example.com/@-x 🎉";
    const result = prepareAnnouncement(`@Hiumathy @-members ${rest}`, BOT, GUILD_ROLES);
    expect(result.content).toBe(`<@&${MEMBER_ROLE}> ${rest}`);
  });

  test("does not ping blocked, unknown or partially matching tags", () => {
    const text = "@-officers @-nobody @-membership @everyone";
    expect(prepareAnnouncement(text, BOT, GUILD_ROLES)).toEqual({ content: text, roles: [] });
  });
});

describe("non-officers", () => {
  const db = drizzle.mock({ schema }); // these paths must return before touching the database
  const denied = expect.objectContaining({
    content: "You do not have permission to approve announcements.",
  });
  const asMember = (extra: object) => ({
    guildId: "100000000000000003",
    member: { roles: [MEMBER_ROLE] },
    reply: mock(async () => {}),
    ...extra,
  });

  test("cannot submit a draft", async () => {
    const interaction = asMember({ commandName: SUBMIT_DRAFT_COMMAND_NAME });
    await handleSubmitDraftCommand(
      interaction as unknown as MessageContextMenuCommandInteraction,
      OFFICER_ROLE,
      db,
    );
    expect(interaction.reply).toHaveBeenCalledWith(denied);
  });

  test("cannot press Approve", async () => {
    const interaction = asMember({ customId: "announcement:approve:100000000000000010" });
    await handleApprovalButton(interaction as unknown as ButtonInteraction, OFFICER_ROLE, db);
    expect(interaction.reply).toHaveBeenCalledWith(denied);
  });

  test("cannot press Confirm", async () => {
    const interaction = asMember({
      customId: "announcement:confirm:100000000000000010:100000000000000011:100000000000000012",
    });
    await handleConfirmAnnouncement(
      interaction as unknown as ButtonInteraction,
      OFFICER_ROLE,
      db,
      logger,
      LOG_CHANNEL,
    );
    expect(interaction.reply).toHaveBeenCalledWith(denied);
  });
});

const adminUrl = process.env.TEST_DATABASE_URL?.trim();

if (!adminUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL must be set in CI so database tests run");
}

describe.skipIf(!adminUrl)("approvals (real Postgres)", () => {
  const dbName = `hiumathy_test_${crypto.randomUUID().replaceAll("-", "")}`;
  let admin: SQL;
  let handle: DatabaseHandle;
  let nextId = 200000000000000000n;

  beforeAll(async () => {
    admin = new SQL(adminUrl as string);
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl as string);
    url.pathname = `/${dbName}`;
    handle = openDatabase(url.toString());
    await runMigrations(handle.db);
  });

  afterAll(async () => {
    await handle?.close();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.close();
  });

  /** A pending draft in the database, plus fake Discord objects around it. */
  async function setup() {
    const draftId = String(nextId++);
    const channelId = "100000000000000011";
    const botReplyId = "100000000000000012";
    await handle.db.insert(schema.draftedAnnouncements).values({
      draftMessageId: draftId,
      authorId: AUTHOR,
      sourceChannelId: "100000000000000021",
    });

    const draft = {
      content: "@Hiumathy @-members Meeting today",
      editedTimestamp: null as number | null,
      attachments: new Map(),
      guild: { roles: { cache: new Map(GUILD_ROLES.map((r) => [r.id, r])) } },
    };
    const botReply = { edit: mock(async () => {}) };
    const announcement = {
      id: "100000000000000030",
      url: "https://discord.com/channels/100000000000000003/100000000000000011/100000000000000030",
      edit: mock(async (_options: unknown) => announcement),
    };
    const channel = {
      isSendable: () => true,
      send: mock(async (_options: unknown) => announcement),
      messages: { fetch: async () => announcement },
    };
    const logChannel = { id: LOG_CHANNEL, isSendable: () => true, send: mock(async () => ({})) };
    const fetchChannel = async (id: string) => (id === LOG_CHANNEL ? logChannel : channel);

    const sentReplies: { content: string; allowedMentions?: unknown }[] = [];

    function confirmInteraction(userId = APPROVER) {
      const replied = Promise.withResolvers<string>();
      const interaction = {
        customId: `announcement:confirm:${draftId}:${channelId}:${botReplyId}`,
        guildId: "100000000000000003",
        member: { roles: [OFFICER_ROLE] },
        user: { id: userId },
        message: { createdTimestamp: Date.now() },
        channel: {
          messages: {
            fetch: async ({ message }: { message: string }) =>
              message === draftId ? draft : botReply,
          },
        },
        client: { user: BOT, channels: { fetch: fetchChannel } },
        reply: mock(async () => {}),
        deferUpdate: mock(async () => {}),
        editReply: async (options: { content: string; allowedMentions?: unknown }) => {
          sentReplies.push(options);
          replied.resolve(options.content);
        },
      };
      return { interaction, replied: replied.promise };
    }

    async function confirm(userId = APPROVER) {
      const { interaction, replied } = confirmInteraction(userId);
      await handleConfirmAnnouncement(
        interaction as unknown as ButtonInteraction,
        OFFICER_ROLE,
        handle.db,
        logger,
        LOG_CHANNEL,
      );
      return replied;
    }

    const row = async () => {
      const [found] = await handle.db
        .select()
        .from(schema.draftedAnnouncements)
        .where(eq(schema.draftedAnnouncements.draftMessageId, draftId));
      return found;
    };

    const logEntries = async () => {
      const draftRow = await row();
      return handle.db
        .select()
        .from(schema.actionLog)
        .where(eq(schema.actionLog.targetId, String(draftRow?.id)));
    };

    return {
      draftId,
      draft,
      channel,
      logChannel,
      announcement,
      sentReplies,
      confirmInteraction,
      confirm,
      row,
      logEntries,
    };
  }

  test("two approvals at once post only one announcement", async () => {
    const { channel, confirm, row, logEntries } = await setup();

    const replies = await Promise.all([confirm(), confirm()]);

    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(replies.filter((r) => r?.includes("successfully"))).toHaveLength(1);
    // The loser's reply depends on whether the winner has logged yet.
    expect(
      replies.filter(
        (r) =>
          r === "This draft is already published or being published." ||
          r === `Already handled by <@${APPROVER}>`,
      ),
    ).toHaveLength(1);
    expect((await row())?.status).toBe("published");
    expect(await logEntries()).toHaveLength(1);
  });

  test("the draft's author cannot approve it and nothing changes", async () => {
    const { channel, confirm, row, logEntries } = await setup();

    expect(await confirm(AUTHOR)).toBe("You can't approve a draft you wrote.");

    expect(channel.send).not.toHaveBeenCalled();
    expect((await row())?.status).toBe("pending");
    expect(await logEntries()).toEqual([]);
  });

  test("confirming a draft that is not in the database is refused", async () => {
    const { confirmInteraction } = await setup();
    const { interaction, replied } = confirmInteraction();
    interaction.customId =
      "announcement:confirm:100000000000000777:100000000000000011:100000000000000012";

    await handleConfirmAnnouncement(
      interaction as unknown as ButtonInteraction,
      OFFICER_ROLE,
      handle.db,
      logger,
      LOG_CHANNEL,
    );

    expect(await replied).toBe("This announcement action is invalid or has expired.");
  });

  test("a failed action-log insert also undoes the published status", async () => {
    const { confirm, row, logEntries } = await setup();
    const draftRowId = String((await row())?.id);
    await handle.db.execute(
      sql.raw(`
        CREATE FUNCTION fail_action_log() RETURNS trigger AS $$
        BEGIN
          IF NEW.target_id = '${draftRowId}' THEN RAISE EXCEPTION 'log insert failed'; END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`),
    );
    await handle.db.execute(
      sql.raw(`CREATE TRIGGER fail_action_log BEFORE INSERT ON action_log
        FOR EACH ROW EXECUTE FUNCTION fail_action_log()`),
    );

    try {
      expect(await confirm()).toBe(
        "Posted, but saving the status failed. Don't retry; check the database.",
      );
      expect((await row())?.status).toBe("publishing");
      expect(await logEntries()).toEqual([]);
    } finally {
      await handle.db.execute(sql.raw("DROP TRIGGER fail_action_log ON action_log"));
      await handle.db.execute(sql.raw("DROP FUNCTION fail_action_log()"));
    }
  });

  test("every approval appears in the action log", async () => {
    const { logChannel, confirm, row, logEntries } = await setup();
    await confirm();

    const [entry] = await logEntries();
    expect(entry).toMatchObject({
      actorId: APPROVER,
      action: "announcement.approve",
      targetId: String((await row())?.id),
    });
    expect(logChannel.send).toHaveBeenCalledTimes(1);
  });

  test("resets drafts left publishing during module registration", async () => {
    const { draftId, row } = await setup();
    await handle.db
      .update(schema.draftedAnnouncements)
      .set({ status: "publishing" })
      .where(eq(schema.draftedAnnouncements.draftMessageId, draftId));

    await announcementsModule.register({
      client: new EventEmitter() as unknown as Client,
      config: loadConfig({
        HIUMATHY_TOKEN: "fake-token",
        DATABASE_URL: "postgres://postgres:postgres@localhost:5432/hiumathy",
        LLM_BASE_URL: "https://api.example.com/v1",
        LLM_MODEL: "test-model",
        OFFICERS_ROLE_ID: OFFICER_ROLE,
        MEMBERS_ROLE_ID: MEMBER_ROLE,
        ACTION_LOG_CHANNEL_ID: "100000000000000003",
        ANNOUNCEMENTS_CHANNEL_ID: "100000000000000004",
        ANNOUNCEMENT_SCREENING_CHANNEL_ID: "100000000000000005",
        SASE_BULLETIN_CHANNEL_ID: "100000000000000007",
        SASE_FORMS_CHANNEL_ID: "100000000000000008",
        HOUSE_ROLE_IDS: "pokemon:100000000000000010",
      }),
      db: handle.db,
      logger,
    });

    expect((await row())?.status).toBe("pending");
  });

  /** Registers announcements the way the bot does at startup, on a fresh client. */
  async function startAnnouncements(logWriter: LogWriter = () => {}) {
    const client = new EventEmitter();
    await registerEnabledModules({
      config: loadConfig({
        HIUMATHY_TOKEN: "fake-token",
        DATABASE_URL: "postgres://postgres:postgres@localhost:5432/hiumathy",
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
        ENABLED_MODULES: "announcements",
      }),
      modules: [announcementsModule],
      client: client as unknown as Client,
      database: handle,
      logWriter,
    });
    return client;
  }

  const asButton = (interaction: object) => ({
    ...interaction,
    isMessageContextMenuCommand: () => false,
    isModalSubmit: () => false,
    isChatInputCommand: () => false,
    isButton: () => true,
    isAnySelectMenu: () => false,
    isChannelSelectMenu: () => false,
  });

  const customIdOf = (options: unknown): string => {
    const [row] = (options as { components: { toJSON(): unknown }[] }).components;
    const json = row?.toJSON() as { components: { custom_id: string }[] };
    return json.components[0]?.custom_id ?? "";
  };

  test("a button created before a restart still works after it", async () => {
    const { draftId, logChannel, confirmInteraction, row } = await setup();

    // Instance A posts the real Approve button under a draft in the screening channel.
    const beforeRestart = await startAnnouncements();
    const prompted = Promise.withResolvers<unknown>();
    beforeRestart.emit("messageCreate", {
      id: draftId,
      author: { id: AUTHOR, bot: false },
      channelId: "100000000000000005",
      content: "Meeting today ".repeat(20),
      mentions: { everyone: false, has: () => false },
      reply: async (options: unknown) => {
        prompted.resolve(options);
        return { id: "100000000000000012" };
      },
    });
    const approveId = customIdOf(await prompted.promise);
    expect(approveId).toBe(`announcement:approve:${draftId}`);

    // Instance B, on the same database, handles the whole flow from that button.
    const afterRestart = await startAnnouncements();
    const approved = Promise.withResolvers<unknown>();
    afterRestart.emit(
      "interactionCreate",
      asButton({
        customId: approveId,
        guildId: "100000000000000003",
        member: { roles: [OFFICER_ROLE] },
        message: { id: "100000000000000012", embeds: [] },
        reply: async (options: unknown) => approved.resolve(options),
      }),
    );
    const selectId = customIdOf(await approved.promise);

    const selected = Promise.withResolvers<unknown>();
    afterRestart.emit("interactionCreate", {
      customId: selectId,
      guildId: "100000000000000003",
      member: { roles: [OFFICER_ROLE] },
      values: ["100000000000000011"],
      update: async (options: unknown) => selected.resolve(options),
      isMessageContextMenuCommand: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      isButton: () => false,
      isAnySelectMenu: () => true,
      isChannelSelectMenu: () => true,
    });
    const confirmId = customIdOf(await selected.promise);

    const { interaction, replied } = confirmInteraction();
    afterRestart.emit("interactionCreate", asButton({ ...interaction, customId: confirmId }));

    expect(await replied).toBe("Announcement successfully published to <#100000000000000011>!");
    expect((await row())?.status).toBe("published");
    expect(logChannel.send).toHaveBeenCalledTimes(1);
  });

  test("Approve offers a set time, and that button opens a form for the time", async () => {
    const bot = await startAnnouncements();
    const draftId = "100000000000000010";
    const promptId = "100000000000000012";

    const approved = Promise.withResolvers<{ components: { toJSON(): unknown }[] }>();
    bot.emit(
      "interactionCreate",
      asButton({
        customId: `announcement:approve:${draftId}`,
        guildId: "100000000000000003",
        member: { roles: [OFFICER_ROLE] },
        message: { id: promptId, embeds: [] },
        reply: async (options: { components: { toJSON(): unknown }[] }) =>
          approved.resolve(options),
      }),
    );
    const [, scheduleRow] = (await approved.promise).components;
    const scheduleButton = (scheduleRow?.toJSON() as { components: { custom_id: string }[] })
      ?.components[0];
    expect(scheduleButton).toMatchObject({
      custom_id: `announcement:schedule:${draftId}:${promptId}`,
      label: "Post at a set time",
    });

    const shown = Promise.withResolvers<{ toJSON(): unknown }>();
    bot.emit(
      "interactionCreate",
      asButton({
        customId: scheduleButton?.custom_id,
        guildId: "100000000000000003",
        member: { roles: [OFFICER_ROLE] },
        showModal: async (modal: { toJSON(): unknown }) => shown.resolve(modal),
      }),
    );
    expect((await shown.promise).toJSON()).toMatchObject({
      custom_id: `announcement:schedule-at:${draftId}:${promptId}`,
      components: [
        {
          components: [
            expect.objectContaining({ custom_id: "when", placeholder: "2027-01-15 18:00" }),
          ],
        },
      ],
    });
  });

  test("Cancel clears the confirmation prompt", async () => {
    const bot = await startAnnouncements();

    const updated = Promise.withResolvers<unknown>();
    bot.emit(
      "interactionCreate",
      asButton({
        customId: "announcement:cancel:",
        update: async (options: unknown) => updated.resolve(options),
      }),
    );

    expect(await updated.promise).toEqual({
      content: "Announcement posting canceled.",
      components: [],
    });
  });

  test("a menu of another type under the channel menu's prefix is logged", async () => {
    const logged = Promise.withResolvers<string>();
    const bot = await startAnnouncements((_level, line) => {
      if (line.includes("Button or menu handler failed")) logged.resolve(line);
    });

    bot.emit("interactionCreate", {
      customId: "announcement:select-channel:100000000000000010:100000000000000012",
      isMessageContextMenuCommand: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      isButton: () => false,
      isAnySelectMenu: () => true,
      isChannelSelectMenu: () => false,
    });

    expect(await logged.promise).toEndWith(
      'Button or menu handler failed {"prefix":"announcement:select-channel:","error":"Error"}',
    );
  });

  test("after a restart, a button for an already-published draft changes nothing", async () => {
    const { channel, confirm, confirmInteraction, row, logEntries } = await setup();
    await confirm();
    const before = await row();
    const afterRestart = await startAnnouncements();

    const { interaction, replied } = confirmInteraction("100000000000000041");
    afterRestart.emit("interactionCreate", asButton(interaction));

    expect(await replied).toBe(`Already handled by <@${APPROVER}>`);
    expect(await row()).toEqual(before);
    expect(await logEntries()).toHaveLength(1);
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  test("a later second approval changes nothing", async () => {
    const { channel, confirm, row, sentReplies } = await setup();
    await confirm();
    const before = await row();

    expect(await confirm("100000000000000041")).toBe(`Already handled by <@${APPROVER}>`);
    expect(sentReplies.at(-1)?.allowedMentions).toEqual({ parse: [] });
    expect(await row()).toEqual(before);
    expect(channel.send).toHaveBeenCalledTimes(1);
  });

  test("sends the cleaned text and pings only the tagged role", async () => {
    const { channel, confirm } = await setup();
    await confirm();

    expect(channel.send).toHaveBeenCalledWith(
      expect.objectContaining({
        content: `<@&${MEMBER_ROLE}> Meeting today`,
        allowedMentions: { parse: [], roles: [MEMBER_ROLE] },
      }),
    );
  });

  test("a failed send can be retried", async () => {
    const { channel, confirm, row } = await setup();
    channel.send.mockImplementationOnce(async () => {
      throw new Error("Missing Permissions");
    });
    expect(await confirm()).toContain("Failed to publish");
    expect((await row())?.status).toBe("pending");
    expect(await confirm()).toContain("successfully");
  });

  test("reapproving an edited draft edits the old announcement", async () => {
    const { draftId, draft, channel, announcement, confirm } = await setup();
    await confirm();

    // What handleDraftEdited does to the row.
    await handle.db
      .update(schema.draftedAnnouncements)
      .set({ status: "pending" })
      .where(eq(schema.draftedAnnouncements.draftMessageId, draftId));
    draft.content = "Meeting moved";
    await confirm();

    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(announcement.edit).toHaveBeenCalledWith(
      expect.objectContaining({ content: "Meeting moved" }),
    );
  });

  test("editing a scheduled draft takes its post off the schedule", async () => {
    const { draftId, row } = await setup();
    const [draftRow] = await handle.db
      .update(schema.draftedAnnouncements)
      .set({ status: "scheduled", botMessageId: "100000000000000012" })
      .where(eq(schema.draftedAnnouncements.draftMessageId, draftId))
      .returning();
    await schedule(handle.db, {
      kind: "announcement.post",
      key: `announcement:${draftRow?.id}`,
      runAt: new Date(Date.now() + 60 * 60_000),
    });
    const client = await startAnnouncements();

    const edited = Promise.withResolvers<unknown>();
    const prompt = {
      createdTimestamp: Date.now() - 60_000,
      editedTimestamp: null,
      edit: async (options: unknown) => edited.resolve(options),
    };
    client.emit("messageUpdate", null, {
      id: draftId,
      partial: false,
      channelId: "100000000000000005",
      editedTimestamp: Date.now(),
      author: { id: AUTHOR, bot: false },
      channel: { messages: { fetch: async () => prompt } },
    });

    expect(customIdOf(await edited.promise)).toBe(`announcement:approve:${draftId}`);
    expect((await row())?.status).toBe("pending");
    expect(await handle.db.select().from(schema.scheduledJobs)).toEqual([]);
  });
});
