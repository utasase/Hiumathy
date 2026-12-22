import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import type { Client } from "discord.js";
import { eq } from "drizzle-orm";

import { postAction, recordAction } from "../src/core/action_logger.ts";
import { runMigrations } from "../src/core/db.ts";
import { actionLog } from "../src/core/schema.ts";

import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

const LOG_CHANNEL = "100000000000000003";
const OFFICER = "100000000000000040";

describe.skipIf(!hasTestDatabase)("recordAction (real Postgres)", () => {
  let testDb: TestDatabase;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await runMigrations(testDb.db);
  });

  afterAll(async () => {
    await testDb?.drop();
  });

  test("records who did what to which row, and when", async () => {
    await recordAction(testDb.db, {
      actorId: OFFICER,
      action: "announcement.approve",
      targetId: "7",
    });

    const rows = await testDb.db.select().from(actionLog).where(eq(actionLog.targetId, "7"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: OFFICER,
      action: "announcement.approve",
      targetId: "7",
    });
    expect(rows[0]?.createdAt).toBeInstanceOf(Date);
  });

  test("records nothing when the surrounding transaction rolls back", async () => {
    await expect(
      testDb.db.transaction(async (tx) => {
        await recordAction(tx, { actorId: OFFICER, action: "announcement.approve", targetId: "8" });
        throw new Error("later step failed");
      }),
    ).rejects.toThrow("later step failed");

    expect(await testDb.db.select().from(actionLog).where(eq(actionLog.targetId, "8"))).toEqual([]);
  });
});

describe("postAction", () => {
  function fakeClient(channel: object | null) {
    return { channels: { fetch: mock(async (_id: string) => channel) } };
  }

  test("posts to the log channel without pings", async () => {
    const channel = { id: LOG_CHANNEL, isSendable: () => true, send: mock(async () => ({})) };
    const client = fakeClient(channel);

    await postAction(client as unknown as Client, LOG_CHANNEL, {
      content: `<@${OFFICER}> approved announcement 7`,
    });

    expect(client.channels.fetch).toHaveBeenCalledWith(LOG_CHANNEL);
    expect(channel.send).toHaveBeenCalledWith({
      content: `<@${OFFICER}> approved announcement 7`,
      allowedMentions: { parse: [] },
    });
  });

  test("fails clearly when the log channel is unavailable", async () => {
    await expect(
      postAction(fakeClient(null) as unknown as Client, LOG_CHANNEL, { content: "unused" }),
    ).rejects.toThrow("Configured action-log channel is unavailable or not text-based");
  });
});
