import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelClient, ModelRequest, ModelResult } from "../src/ai/model-client.ts";
import {
  displayNames,
  type ExportChannel,
  parseExportChannel,
  pickMoments,
  readExportFolder,
  replay,
} from "../src/ai/replay.ts";

const ALEX = { id: "300000000000000001", name: "alex.w", nickname: "Alex" };
const SAM = { id: "300000000000000002", name: "sam_k" };

function exportMessage(
  id: number,
  author: { id: string; name: string; nickname?: string },
  content: string,
  replyTo?: number,
): Record<string, unknown> {
  return {
    id: String(id),
    type: replyTo === undefined ? "Default" : "Reply",
    timestamp: new Date(Date.UTC(2026, 8, 1, 12, 0, id)).toISOString(),
    content,
    author,
    ...(replyTo === undefined ? {} : { reference: { messageId: String(replyTo) } }),
  };
}

const GENERAL_EXPORT = {
  guild: { id: "100000000000000001", name: "Test Guild" },
  channel: { id: "200000000000000001", name: "general" },
  messages: [
    exportMessage(1, ALEX, "anyone going to the boba social?"),
    exportMessage(2, SAM, "yeah, it's at 6 in the union", 1),
    exportMessage(3, ALEX, ""),
    exportMessage(4, SAM, "ping <@300000000000000001> when you get there"),
    exportMessage(5, ALEX, "when is the next general meeting?", 2),
  ],
};

let folder: string | undefined;

afterEach(async () => {
  if (folder !== undefined) await rm(folder, { recursive: true, force: true });
  folder = undefined;
});

async function exportFolder(files: Record<string, unknown>): Promise<string> {
  folder = await mkdtemp(join(tmpdir(), "hiumathy-replay-"));
  for (const [name, body] of Object.entries(files)) {
    await writeFile(join(folder, name), JSON.stringify(body));
  }
  return folder;
}

class FakeModel implements ModelClient {
  readonly requests: ModelRequest[] = [];

  constructor(private readonly results: ModelResult[]) {}

  async ask(request: ModelRequest): Promise<ModelResult> {
    this.requests.push(request);
    return this.results.shift() ?? { kind: "reply", text: "no more answers" };
  }
}

function steppingClock(stepMs: number): () => number {
  let now = 0;
  return () => {
    const current = now;
    now += stepMs;
    return current;
  };
}

describe("parseExportChannel", () => {
  test("reads messages, author nicknames and reply links", () => {
    const channel = parseExportChannel(GENERAL_EXPORT);

    expect(channel.id).toBe("200000000000000001");
    expect(channel.name).toBe("general");
    expect(channel.messages).toHaveLength(5);
    expect(channel.messages[0]).toEqual({
      id: "1",
      channelId: "200000000000000001",
      createdAt: Date.UTC(2026, 8, 1, 12, 0, 1),
      authorName: "Alex",
      text: "anyone going to the boba social?",
      attachments: [],
      replyToId: null,
    });
    expect(channel.messages[1]?.authorName).toBe("sam_k");
    expect(channel.messages[1]?.replyToId).toBe("1");
    expect(displayNames([channel]).users.get("300000000000000001")).toBe("Alex");
    expect(displayNames([channel]).channels.get("200000000000000001")).toBe("general");
  });

  test("refuses a file that is not a channel export", () => {
    expect(() => parseExportChannel({ hello: "world" })).toThrow(
      "Not a DiscordChatExporter channel export",
    );
    expect(() =>
      parseExportChannel({ channel: { id: "1", name: "x" }, messages: [{ id: "1" }] }),
    ).toThrow("Not a DiscordChatExporter channel export");
  });
});

describe("readExportFolder", () => {
  test("reads every JSON file in the folder and skips other files", async () => {
    const path = await exportFolder({
      "general.json": GENERAL_EXPORT,
      "notes.txt": "not an export",
    });

    const channels = await readExportFolder(path);

    expect(channels.map((channel) => channel.name)).toEqual(["general"]);
  });
});

describe("pickMoments", () => {
  function channelWith(texts: string[]): ExportChannel {
    return parseExportChannel({
      channel: { id: "200000000000000009", name: "chat" },
      messages: texts.map((text, index) => exportMessage(index + 1, SAM, text)),
    });
  }

  test("prefers questions, never picks the first or an empty message, and keeps time order", () => {
    const moments = pickMoments([parseExportChannel(GENERAL_EXPORT)], 2);

    expect(moments.map((moment) => moment.question.id)).toEqual(["2", "5"]);
  });

  test("questions come first; other messages only fill up to the limit", () => {
    const channel = channelWith(["hi", "what time?", "ok", "cool", "where?"]);

    expect(pickMoments([channel], 2).map((moment) => moment.question.text)).toEqual([
      "what time?",
      "where?",
    ]);
    expect(pickMoments([channel], 3).map((moment) => moment.question.text)).toEqual([
      "what time?",
      "ok",
      "where?",
    ]);
  });

  test("spreads about 20 picks evenly across a long export", () => {
    const channel = channelWith(Array.from({ length: 100 }, (_, index) => `q${index + 1}?`));

    const picked = pickMoments([channel]).map((moment) => moment.question.text);

    expect(picked).toHaveLength(20);
    expect(picked[0]).toBe("q2?");
    expect(picked[1]).toBe("q6?");
    expect(picked.at(-1)).toBe("q96?");
  });

  test("recent chat is the messages before the question in the same channel", () => {
    const [moment] = pickMoments([parseExportChannel(GENERAL_EXPORT)], 1);

    expect(moment?.question.id).toBe("5");
    expect(moment?.recent.map((message) => message.id)).toEqual(["1", "2", "3", "4"]);
  });
});

describe("replay", () => {
  test("prints question, answer and time, and sends the bot's context to the model", async () => {
    const channels = [parseExportChannel(GENERAL_EXPORT)];
    const moments = pickMoments(channels, 2);
    const model = new FakeModel([
      { kind: "reply", text: "It's at 6 in the union." },
      { kind: "offline", text: "My brain's offline right now, try again in a bit 💤" },
    ]);
    const lines: string[] = [];

    await replay({
      moments,
      names: displayNames(channels),
      system: "You are Hiumathy.",
      model,
      write: (line) => lines.push(line),
      now: steppingClock(250),
    });

    expect(lines).toEqual([
      "[1/2] #general sam_k: yeah, it's at 6 in the union",
      "Answer: It's at 6 in the union.",
      "Time: 250 ms",
      "",
      "[2/2] #general Alex: when is the next general meeting?",
      "Answer (offline): My brain's offline right now, try again in a bit 💤",
      "Time: 250 ms",
      "",
    ]);
    expect(model.requests[0]).toEqual({
      channelId: "200000000000000001",
      system: "You are Hiumathy.",
      context: [
        "<<<CHAT LOG START>>>",
        "Message being asked about:",
        "Alex: anyone going to the boba social?",
        "<<<CHAT LOG END>>>",
      ].join("\n"),
      asker: "sam_k",
      question: "yeah, it's at 6 in the union",
    });
    expect(model.requests[1]?.context).toBe(
      [
        "<<<CHAT LOG START>>>",
        "Recent chat:",
        "Alex:",
        "sam_k: ping @Alex when you get there",
        "Reply chain:",
        "Alex: anyone going to the boba social?",
        "Message being asked about:",
        "sam_k: yeah, it's at 6 in the union",
        "<<<CHAT LOG END>>>",
      ].join("\n"),
    );
  });

  test("a paused model prints that it was paused", async () => {
    const channels = [parseExportChannel(GENERAL_EXPORT)];
    const lines: string[] = [];

    await replay({
      moments: pickMoments(channels, 1),
      names: displayNames(channels),
      system: "",
      model: new FakeModel([{ kind: "paused" }]),
      write: (line) => lines.push(line),
      now: steppingClock(0),
    });

    expect(lines[1]).toBe("Answer (paused): the model is backing off after failures");
  });
});
