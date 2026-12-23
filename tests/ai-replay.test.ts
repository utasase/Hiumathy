import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  displayNames,
  type ExportChannel,
  parseExportChannel,
  pickMoments,
  readExportFolder,
} from "../src/ai/replay.ts";

const ALEX = { id: "300000000000000001", name: "alex.w", nickname: "Alex" };
const SAM = { id: "300000000000000002", name: "sam_k" };

function exportMessage(
  id: number,
  author: { id: string; name: string; nickname?: string },
  content: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: String(id),
    type: "Default",
    timestamp: new Date(Date.UTC(2026, 8, 1, 12, 0, 0, id)).toISOString(),
    content,
    author,
    attachments: [],
    ...extra,
  };
}

function reply(to: number): Record<string, unknown> {
  return { type: "Reply", reference: { messageId: String(to) } };
}

const GENERAL_EXPORT = {
  guild: { id: "100000000000000001", name: "Test Guild" },
  channel: { id: "200000000000000001", name: "general", category: "Chat" },
  messages: [
    exportMessage(1, ALEX, "anyone going to the boba social?"),
    exportMessage(2, SAM, "yeah, it's at 6 in the union", reply(1)),
    exportMessage(3, ALEX, "", { attachments: [{ fileName: "flyer.png" }] }),
    exportMessage(4, SAM, "ping <@300000000000000001> when you get there"),
    exportMessage(5, ALEX, "Pinned a message.", { type: "ChannelPinnedMessage" }),
    exportMessage(6, ALEX, "when is the next general meeting?", reply(2)),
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
    await writeFile(join(folder, name), typeof body === "string" ? body : JSON.stringify(body));
  }
  return folder;
}

describe("parseExportChannel", () => {
  test("reads chat messages with nicknames, attachments and reply links", () => {
    const channel = parseExportChannel(GENERAL_EXPORT, "general.json");

    expect(channel.id).toBe("200000000000000001");
    expect(channel.name).toBe("general");
    expect(channel.messages.map((message) => message.id)).toEqual(["1", "2", "3", "4", "6"]);
    expect(channel.messages[0]).toEqual({
      id: "1",
      channelId: "200000000000000001",
      createdAt: Date.UTC(2026, 8, 1, 12, 0, 0, 1),
      authorName: "Alex",
      text: "anyone going to the boba social?",
      attachments: [],
      replyToId: null,
    });
    expect(channel.messages[1]?.authorName).toBe("sam_k");
    expect(channel.messages[1]?.replyToId).toBe("1");
    expect(channel.messages[2]?.attachments).toEqual([{ name: "flyer.png", kind: "image" }]);
    expect(displayNames([channel], [channel]).users.get("300000000000000001")).toBe("Alex");
    expect(displayNames([channel], [channel]).channels.get("200000000000000001")).toBe("general");
  });

  test("an error names the file but never repeats its contents", () => {
    expect(() => parseExportChannel({ secret: "member text" }, "general.json")).toThrow(
      "general.json: not a DiscordChatExporter channel export",
    );
    let message = "";
    try {
      parseExportChannel(
        { channel: { id: "1", name: "x" }, messages: [{ id: "1", content: "member text" }] },
        "x.json",
      );
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe("x.json: not a DiscordChatExporter channel export");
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

  test("a read error is reported as itself, not as a bad export", async () => {
    const path = await exportFolder({});
    await mkdir(join(path, "folder.json"));

    const error = await readExportFolder(path).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain("not a DiscordChatExporter channel export");
  });

  test("a file that is not JSON gives an error naming only the file", async () => {
    const path = await exportFolder({ "broken.json": "{ member text" });

    await expect(readExportFolder(path)).rejects.toThrow(
      /^broken\.json: not a DiscordChatExporter channel export$/,
    );
  });
});

describe("pickMoments", () => {
  function channelWith(texts: string[]): ExportChannel {
    return parseExportChannel(
      {
        channel: { id: "200000000000000009", name: "chat" },
        messages: texts.map((text, index) => exportMessage(index + 1, SAM, text)),
      },
      "chat.json",
    );
  }

  test("prefers questions, never picks the first or an empty message, and keeps time order", () => {
    const moments = pickMoments([parseExportChannel(GENERAL_EXPORT, "general.json")], 2);

    expect(moments.map((moment) => moment.question.id)).toEqual(["2", "6"]);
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
    const [moment] = pickMoments([parseExportChannel(GENERAL_EXPORT, "general.json")], 1);

    expect(moment?.question.id).toBe("6");
    expect(moment?.recent.map((message) => message.id)).toEqual(["1", "2", "3", "4"]);
  });

  test("never picks a bot's message as a question, but keeps it in the context", () => {
    const bot = { id: "300000000000000009", name: "OtherBot", isBot: true };
    const channel = parseExportChannel(
      {
        channel: { id: "200000000000000009", name: "chat" },
        messages: [
          exportMessage(1, SAM, "hi"),
          exportMessage(2, bot, "need help? type /help"),
          exportMessage(3, SAM, "ok"),
        ],
      },
      "chat.json",
    );

    const moments = pickMoments([channel]);

    expect(moments.map((moment) => moment.question.text)).toEqual(["ok"]);
    expect(moments[0]?.recent.map((message) => message.text)).toEqual([
      "hi",
      "need help? type /help",
    ]);
  });

  test("a 50,000-message channel is picked from quickly", async () => {
    const messages = Array.from({ length: 50_000 }, (_, index) => ({
      id: String(index + 1),
      channelId: "200000000000000009",
      createdAt: index,
      authorName: "Sam",
      text: index % 7 === 0 ? `q${index}?` : `m${index}`,
      attachments: [],
      replyToId: index > 0 ? String(index) : null,
    }));
    const channel: ExportChannel = {
      id: "200000000000000009",
      name: "chat",
      messages,
      authorNames: new Map(),
      botMessageIds: new Set(),
    };

    const startedAt = performance.now();
    const moments = pickMoments([channel]);
    const elapsedMs = performance.now() - startedAt;

    expect(moments).toHaveLength(20);
    expect(moments.at(-1)?.recent).toHaveLength(20);
    expect(await moments[19]?.fetchMessage("1")).toBe(messages[0] ?? null);
    // Generous so a slow CI runner passes; the old quadratic version took minutes and gigabytes.
    expect(elapsedMs).toBeLessThan(5000);
  });
});
