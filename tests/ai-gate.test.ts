import { describe, expect, test } from "bun:test";
import { ChannelType, type GuildTextBasedChannel, PermissionFlagsBits } from "discord.js";

import {
  answerChannelId,
  type GateInput,
  ReplyGate,
  resolveAnswerChannel,
} from "../src/ai/gate.ts";

const BOT_ID = "100000000000000099";
const BOT_ROLE_ID = "300000000000000099";
const ALEX = "100000000000000001";
const SAM = "100000000000000002";
const GENERAL = "200000000000000001";
const RANDOM = "200000000000000002";
const OFFICERS_ONLY = "200000000000000003";
const THREAD = "200000000000000004";
const EVERYONE_ROLE = { id: "300000000000000001" };

function gateWithChannelsOff(...offChannelIds: string[]): ReplyGate {
  const off = new Set(offChannelIds);
  return new ReplyGate(async (channelId) => !off.has(channelId));
}

function ask(overrides: Partial<GateInput> = {}): GateInput {
  return {
    botId: BOT_ID,
    botRoleId: BOT_ROLE_ID,
    authorId: ALEX,
    authorIsBot: false,
    channelId: GENERAL,
    everyoneCanView: true,
    isReply: false,
    content: `<@${BOT_ID}> is this right?`,
    now: 1_000_000,
    ...overrides,
  };
}

describe("ReplyGate", () => {
  test("answers a question in a public channel with the mention removed", async () => {
    expect(await gateWithChannelsOff().check(ask())).toEqual({
      action: "answer",
      question: "is this right?",
    });
  });

  test("ignores messages from bots, including itself", async () => {
    const gate = gateWithChannelsOff();
    expect(await gate.check(ask({ authorIsBot: true }))).toEqual({ action: "ignore" });
    expect(await gate.check(ask({ authorId: BOT_ID, authorIsBot: true }))).toEqual({
      action: "ignore",
    });
  });

  test("ignores private channels", async () => {
    const gate = gateWithChannelsOff();
    expect(await gate.check(ask({ channelId: OFFICERS_ONLY, everyoneCanView: false }))).toEqual({
      action: "ignore",
    });
  });

  test("ignores channels turned off by officers", async () => {
    const gate = gateWithChannelsOff(RANDOM);
    expect(await gate.check(ask({ channelId: RANDOM }))).toEqual({ action: "ignore" });
    expect(await gate.check(ask({ channelId: GENERAL }))).toEqual({
      action: "answer",
      question: "is this right?",
    });
  });

  test("allows one question per person every 20 seconds", async () => {
    const gate = gateWithChannelsOff();
    expect((await gate.check(ask({ now: 0 }))).action).toBe("answer");
    expect(await gate.check(ask({ channelId: RANDOM, now: 19_999 }))).toEqual({
      action: "cooldown",
    });
    expect((await gate.check(ask({ channelId: RANDOM, now: 20_000 }))).action).toBe("answer");
  });

  test("allows one answer per channel every 5 seconds", async () => {
    const gate = gateWithChannelsOff();
    expect((await gate.check(ask({ authorId: ALEX, now: 0 }))).action).toBe("answer");
    expect(await gate.check(ask({ authorId: SAM, now: 4_999 }))).toEqual({ action: "cooldown" });
    expect((await gate.check(ask({ authorId: SAM, now: 5_000 }))).action).toBe("answer");
  });

  test("a refused question does not restart the cooldown", async () => {
    const gate = gateWithChannelsOff();
    expect((await gate.check(ask({ now: 0 }))).action).toBe("answer");
    expect((await gate.check(ask({ channelId: RANDOM, now: 15_000 }))).action).toBe("cooldown");
    expect((await gate.check(ask({ channelId: RANDOM, now: 20_000 }))).action).toBe("answer");
  });

  test("treats a bare mention on a reply as 'What do you think of this?'", async () => {
    const gate = gateWithChannelsOff();
    expect(await gate.check(ask({ isReply: true, content: `<@!${BOT_ID}>  ` }))).toEqual({
      action: "answer",
      question: "What do you think of this?",
    });
  });

  test("removes a ping of the bot's role from the question", async () => {
    expect(await gateWithChannelsOff().check(ask({ content: `<@&${BOT_ROLE_ID}> hi` }))).toEqual({
      action: "answer",
      question: "hi",
    });
  });

  test("treats a bare ping of the bot's role on a reply as a bare mention", async () => {
    const gate = gateWithChannelsOff();
    expect(await gate.check(ask({ isReply: true, content: `<@&${BOT_ROLE_ID}>` }))).toEqual({
      action: "answer",
      question: "What do you think of this?",
    });
  });

  test("collapses the space left where a mention was removed", async () => {
    const gate = gateWithChannelsOff();
    expect(await gate.check(ask({ content: `is <@${BOT_ID}> right` }))).toEqual({
      action: "answer",
      question: "is right",
    });
  });

  test("ignores a bare mention that is not a reply", async () => {
    expect(await gateWithChannelsOff().check(ask({ content: `<@${BOT_ID}>` }))).toEqual({
      action: "ignore",
    });
  });
});

interface FakeChannel {
  id: string;
  parent?: FakeChannel;
  // A thread's parent ID when the parent itself is not in the cache.
  parentId?: string;
  everyoneCanView: boolean;
  type?: ChannelType;
}

function fakeChannel(channel: FakeChannel): GuildTextBasedChannel {
  const { id, parent, everyoneCanView, type } = channel;
  const isThread = parent !== undefined || channel.parentId !== undefined;
  return {
    id,
    type: type ?? (isThread ? ChannelType.PublicThread : ChannelType.GuildText),
    guild: { roles: { everyone: EVERYONE_ROLE } },
    parent: parent ? fakeChannel(parent) : null,
    parentId: parent?.id ?? channel.parentId ?? null,
    isThread: () => isThread,
    permissionsFor: (role: unknown) => ({
      has: (flag: bigint) =>
        role === EVERYONE_ROLE && flag === PermissionFlagsBits.ViewChannel && everyoneCanView,
    }),
  } as unknown as GuildTextBasedChannel;
}

describe("resolveAnswerChannel", () => {
  test("a channel @everyone can view is public", () => {
    expect(resolveAnswerChannel(fakeChannel({ id: GENERAL, everyoneCanView: true }))).toEqual({
      channelId: GENERAL,
      everyoneCanView: true,
    });
  });

  test("a channel @everyone cannot view is private", () => {
    const officersOnly = fakeChannel({ id: OFFICERS_ONLY, everyoneCanView: false });
    expect(resolveAnswerChannel(officersOnly)).toEqual({
      channelId: OFFICERS_ONLY,
      everyoneCanView: false,
    });
  });

  test("a thread inside a private channel counts as that private channel", () => {
    const thread = fakeChannel({
      id: THREAD,
      everyoneCanView: true,
      parent: { id: OFFICERS_ONLY, everyoneCanView: false },
    });
    expect(resolveAnswerChannel(thread)).toEqual({
      channelId: OFFICERS_ONLY,
      everyoneCanView: false,
    });
  });

  test("a thread inside a public channel counts as that public channel", () => {
    const thread = fakeChannel({
      id: THREAD,
      everyoneCanView: false,
      parent: { id: GENERAL, everyoneCanView: true },
    });
    expect(resolveAnswerChannel(thread)).toEqual({ channelId: GENERAL, everyoneCanView: true });
  });

  test("a thread whose parent is not cached still counts as its parent channel", () => {
    const thread = fakeChannel({ id: THREAD, everyoneCanView: true, parentId: GENERAL });
    expect(resolveAnswerChannel(thread)).toEqual({ channelId: GENERAL, everyoneCanView: true });
  });

  test("a private thread inside a public channel is private", () => {
    const thread = fakeChannel({
      id: THREAD,
      everyoneCanView: true,
      type: ChannelType.PrivateThread,
      parent: { id: GENERAL, everyoneCanView: true },
    });
    expect(resolveAnswerChannel(thread)).toEqual({ channelId: GENERAL, everyoneCanView: false });
  });

  test("a mention in a thread of a private channel gets no answer", async () => {
    const thread = fakeChannel({
      id: THREAD,
      everyoneCanView: true,
      parent: { id: OFFICERS_ONLY, everyoneCanView: false },
    });
    const gate = gateWithChannelsOff();
    expect(await gate.check(ask(resolveAnswerChannel(thread)))).toEqual({ action: "ignore" });
  });
});

describe("answerChannelId", () => {
  test("is the parent's ID for a thread and the channel's own ID otherwise", () => {
    expect(answerChannelId({ id: THREAD, parentId: GENERAL, isThread: () => true })).toBe(GENERAL);
    expect(answerChannelId({ id: GENERAL, parentId: RANDOM, isThread: () => false })).toBe(GENERAL);
  });
});
