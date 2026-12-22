import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import type { Client } from "discord.js";

import { logAction } from "../src/core/action_logger.ts";
import { runMigrations } from "../src/core/db.ts";
import { actionLog } from "../src/core/schema.ts";

import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

const LOG_CHANNEL = "100000000000000003";
const OFFICER = "100000000000000040";

describe.skipIf(!hasTestDatabase)("logAction (real Postgres)", () => {
  let testDb: TestDatabase;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await runMigrations(testDb.db);
  });

  afterAll(async () => {
    await testDb?.drop();
  });

  function fakeClient(channel: object | null) {
    return { channels: { fetch: mock(async (_id: string) => channel) } };
  }

  test("stores who did what and posts it to the log channel without pings", async () => {
    const channel = { id: LOG_CHANNEL, isSendable: () => true, send: mock(async () => ({})) };
    const client = fakeClient(channel);

    await logAction(
      testDb.db,
      client as unknown as Client,
      LOG_CHANNEL,
      { actorId: OFFICER, action: "announcement.approve", targetId: "7" },
      { content: `<@${OFFICER}> approved announcement 7` },
    );

    const rows = await testDb.db.select().from(actionLog);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: OFFICER,
      action: "announcement.approve",
      targetId: "7",
    });
    expect(rows[0]?.createdAt).toBeInstanceOf(Date);
    expect(client.channels.fetch).toHaveBeenCalledWith(LOG_CHANNEL);
    expect(channel.send).toHaveBeenCalledWith({
      content: `<@${OFFICER}> approved announcement 7`,
      allowedMentions: { parse: [] },
    });
  });

  test("keeps the database entry when the log channel is unavailable", async () => {
    const client = fakeClient(null);

    await expect(
      logAction(
        testDb.db,
        client as unknown as Client,
        LOG_CHANNEL,
        { actorId: OFFICER, action: "announcement.approve", targetId: "8" },
        { content: "unused" },
      ),
    ).rejects.toThrow("Configured action-log channel is unavailable or not text-based");

    const rows = await testDb.db.select().from(actionLog);
    expect(rows.map((row) => row.targetId)).toEqual(["7", "8"]);
  });
});
