import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { SQL } from "bun";
import { EventEmitter } from "node:events";
import type { ButtonInteraction, Client, MessageContextMenuCommandInteraction } from "discord.js";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";

import { loadConfig } from "../src/core/config.ts";
import { type DatabaseHandle, openDatabase, runMigrations } from "../src/core/db.ts";
import { createLogger } from "../src/core/logger.ts";
import * as schema from "../src/core/schema.ts";

import {
  handleApprovalButton,
  handleConfirmAnnouncement,
  handleSubmitDraftCommand,
  prepareAnnouncement,
} from "../src/announcements/approval.ts";
import { SUBMIT_DRAFT_COMMAND_NAME } from "../src/announcements/command.ts";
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

    async function confirm(userId = APPROVER) {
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
        editReply: mock(async (_options: { content: string }) => {}),
      };
      await handleConfirmAnnouncement(
        interaction as unknown as ButtonInteraction,
        OFFICER_ROLE,
        handle.db,
        logger,
        LOG_CHANNEL,
      );
      return interaction.editReply.mock.calls[0]?.[0].content;
    }

    async function pressApprove(userId: string) {
      const interaction = {
        customId: `announcement:approve:${draftId}`,
        guildId: "100000000000000003",
        member: { roles: [OFFICER_ROLE] },
        user: { id: userId },
        message: { id: botReplyId, embeds: [] },
        reply: mock(async (_options: { content: string }) => {}),
      };
      await handleApprovalButton(
        interaction as unknown as ButtonInteraction,
        OFFICER_ROLE,
        handle.db,
      );
      return interaction.reply.mock.calls[0]?.[0].content;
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
      confirm,
      pressApprove,
      row,
      logEntries,
    };
  }

  test("two approvals at once post only one announcement", async () => {
    const { channel, confirm, row, logEntries } = await setup();

    const replies = await Promise.all([confirm(), confirm()]);

    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(replies.filter((r) => r?.includes("successfully"))).toHaveLength(1);
    expect(replies.filter((r) => r?.includes("already published"))).toHaveLength(1);
    expect((await row())?.status).toBe("published");
    expect(await logEntries()).toHaveLength(1);
  });

  test("the draft's author cannot approve it and nothing changes", async () => {
    const { channel, confirm, pressApprove, row, logEntries } = await setup();

    expect(await pressApprove(AUTHOR)).toBe("You can't approve a draft you wrote.");
    expect(await confirm(AUTHOR)).toBe("You can't approve a draft you wrote.");

    expect(channel.send).not.toHaveBeenCalled();
    expect((await row())?.status).toBe("pending");
    expect(await logEntries()).toEqual([]);
  });

  test("another officer can press Approve", async () => {
    const { pressApprove } = await setup();
    expect(await pressApprove(APPROVER)).toBe("Select a channel to publish this draft to.");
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
        HOUSE_ROLE_IDS: "pokemon:100000000000000010",
        HOUSE_LEADER_ROLE_IDS: "pokemon:100000000000000020",
      }),
      db: handle.db,
      logger,
    });

    expect((await row())?.status).toBe("pending");
  });

  test("the registered module refuses a non-officer's Confirm click", async () => {
    const client = new EventEmitter();
    await announcementsModule.register({
      client: client as unknown as Client,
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
        HOUSE_ROLE_IDS: "pokemon:100000000000000010",
        HOUSE_LEADER_ROLE_IDS: "pokemon:100000000000000020",
      }),
      db: handle.db,
      logger,
    });

    const reply = Promise.withResolvers<{ content: string }>();
    client.emit("interactionCreate", {
      isMessageContextMenuCommand: () => false,
      isButton: () => true,
      customId: "announcement:confirm:100000000000000010:100000000000000011:100000000000000012",
      guildId: "100000000000000003",
      member: { roles: [MEMBER_ROLE] },
      reply: async (options: { content: string }) => reply.resolve(options),
    });

    expect((await reply.promise).content).toBe(
      "You do not have permission to approve announcements.",
    );
  });

  test("a later second approval changes nothing", async () => {
    const { channel, confirm, row } = await setup();
    await confirm();
    const before = await row();

    expect(await confirm()).toContain("already published");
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
});
