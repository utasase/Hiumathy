import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { openDatabase, runMigrations } from "../src/core/db.ts";
import { actionLog, aiOff } from "../src/core/schema.ts";

import { isChannelOnInDatabase, setSwitch } from "../src/ai/switch.ts";
import { createTestDatabase, hasTestDatabase, type TestDatabase } from "./helpers/test-database.ts";

const OFFICER = "100000000000000040";
const GENERAL = "200000000000000001";
const RANDOM = "200000000000000002";

describe.skipIf(!hasTestDatabase)("the AI switch store (real Postgres)", () => {
  let testDb: TestDatabase;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await runMigrations(testDb.db);
  });

  afterAll(async () => {
    await testDb?.drop();
  });

  async function reset() {
    await testDb.db.delete(aiOff);
    await testDb.db.delete(actionLog);
  }

  const isOn = (channelId: string) => isChannelOnInDatabase(testDb.db)(channelId);

  async function logEntries() {
    const rows = await testDb.db.select().from(actionLog).orderBy(actionLog.id);
    return rows.map(({ actorId, action, targetId }) => ({ actorId, action, targetId }));
  }

  test("turning one channel off and on records who did it", async () => {
    await reset();

    expect(await setSwitch(testDb.db, OFFICER, GENERAL, false)).toEqual({
      changed: true,
      offEverywhere: false,
    });
    expect(await isOn(GENERAL)).toBe(false);
    expect(await isOn(RANDOM)).toBe(true);

    expect(await setSwitch(testDb.db, OFFICER, GENERAL, true)).toEqual({
      changed: true,
      offEverywhere: false,
    });
    expect(await isOn(GENERAL)).toBe(true);

    expect(await logEntries()).toEqual([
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
    ]);
  });

  test("a switch that changes nothing writes no log row", async () => {
    await reset();

    expect(await setSwitch(testDb.db, OFFICER, GENERAL, true)).toEqual({
      changed: false,
      offEverywhere: false,
    });
    await setSwitch(testDb.db, OFFICER, GENERAL, false);
    expect(await setSwitch(testDb.db, OFFICER, GENERAL, false)).toEqual({
      changed: false,
      offEverywhere: false,
    });

    expect(await logEntries()).toHaveLength(1);
  });

  test("off everywhere covers every channel, and lifting it keeps per-channel offs", async () => {
    await reset();
    await setSwitch(testDb.db, OFFICER, GENERAL, false);

    expect(await setSwitch(testDb.db, OFFICER, "all", false)).toEqual({
      changed: true,
      offEverywhere: true,
    });
    expect(await isOn(RANDOM)).toBe(false);

    expect(await setSwitch(testDb.db, OFFICER, "all", true)).toEqual({
      changed: true,
      offEverywhere: false,
    });
    expect(await isOn(RANDOM)).toBe(true);
    expect(await isOn(GENERAL)).toBe(false);
  });

  test("the switch survives a restart", async () => {
    await reset();
    await setSwitch(testDb.db, OFFICER, GENERAL, false);

    const restarted = openDatabase(testDb.url);
    try {
      expect(await isChannelOnInDatabase(restarted.db)(GENERAL)).toBe(false);
      expect(await isChannelOnInDatabase(restarted.db)(RANDOM)).toBe(true);
    } finally {
      await restarted.close();
    }
  });
});
