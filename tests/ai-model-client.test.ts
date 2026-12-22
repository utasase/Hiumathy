import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import { createLogger } from "../src/core/logger.ts";

import { createModelClient } from "../src/ai/model-client.ts";

type Handler = (request: Request) => Response | Promise<Response>;

interface FakeServer {
  readonly baseUrl: string;
  readonly requests: Array<{ path: string; headers: Headers; body: unknown }>;
  setHandler(handler: Handler): void;
}

let server: ReturnType<typeof Bun.serve> | undefined;

afterEach(() => {
  setSystemTime();
  server?.stop(true);
  server = undefined;
});

function startFakeServer(): FakeServer {
  const requests: FakeServer["requests"] = [];
  let handler: Handler = () => new Response("not set", { status: 500 });
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      requests.push({
        path: new URL(request.url).pathname,
        headers: request.headers,
        body: await request.clone().json(),
      });
      return handler(request);
    },
  });
  return {
    baseUrl: `http://localhost:${server.port}/v1`,
    requests,
    setHandler(next) {
      handler = next;
    },
  };
}

function completion(content: string): Response {
  return Response.json({
    choices: [{ message: { role: "assistant", content } }],
    usage: { prompt_tokens: 42, completion_tokens: 7 },
  });
}

const request = {
  channelId: "123456789012345678",
  system: "You are Hiumathy.",
  context: "Sam: the meeting is at 6",
  asker: "Alex",
  question: "is this right?",
};

function setup(options: { apiKey?: string; timeoutMs?: number } = {}) {
  const fake = startFakeServer();
  const lines: string[] = [];
  const client = createModelClient({
    llm: {
      baseUrl: fake.baseUrl,
      model: "test-model",
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    },
    logger: createLogger("ai", (_level, line) => lines.push(line)),
    timeoutMs: options.timeoutMs ?? 1_000,
  });
  return { fake, lines, client };
}

describe("createModelClient", () => {
  test("success: posts an OpenAI-compatible request and returns the answer", async () => {
    const { fake, client } = setup({ apiKey: "test-key" });
    fake.setHandler(() => completion("  Yes, it starts at 6.  "));

    const result = await client.ask(request);

    expect(result).toEqual({ kind: "reply", text: "Yes, it starts at 6." });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.path).toBe("/v1/chat/completions");
    expect(fake.requests[0]?.headers.get("authorization")).toBe("Bearer test-key");
    expect(fake.requests[0]?.body).toEqual({
      model: "test-model",
      max_tokens: 200,
      messages: [
        { role: "system", content: "You are Hiumathy." },
        { role: "user", content: "Sam: the meeting is at 6\n\nAlex asks: is this right?" },
      ],
    });
  });

  test("sends no Authorization header when no API key is set", async () => {
    const { fake, client } = setup();
    fake.setHandler(() => completion("Hi"));

    await client.ask(request);

    expect(fake.requests[0]?.headers.get("authorization")).toBeNull();
  });

  test("logs metadata only, never message text", async () => {
    const { fake, lines, client } = setup({ apiKey: "test-key" });
    fake.setHandler(() => completion("Yes, it starts at 6."));

    await client.ask(request);

    expect(lines).toHaveLength(1);
    const line = lines[0] ?? "";
    expect(line).toContain('"channelId":"123456789012345678"');
    expect(line).toContain('"outcome":"success"');
    expect(line).toContain('"promptTokens":42');
    expect(line).toContain('"completionTokens":7');
    expect(line).toMatch(/"latencyMs":\d+/);
    const privateText = ["You are", "meeting", "Alex", "is this right", "starts at 6", "test-key"];
    for (const secret of privateText) {
      expect(line).not.toContain(secret);
    }
  });

  test("timeout: replies with the offline message", async () => {
    const { fake, lines, client } = setup({ timeoutMs: 50 });
    fake.setHandler(async () => {
      await Bun.sleep(300);
      return completion("too late");
    });

    const result = await client.ask(request);

    expect(result).toEqual({
      kind: "offline",
      text: "My brain's offline right now, try again in a bit 💤",
    });
    expect(lines[0]).toContain('"outcome":"timeout"');
  });

  test("stalled body: replies with the offline message once the timeout passes", async () => {
    const { fake, client } = setup({ timeoutMs: 200 });
    fake.setHandler(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"choices":['));
            },
          }),
          { headers: { "Content-Type": "application/json" } },
        ),
    );

    const result = await client.ask(request);

    expect(result).toEqual({
      kind: "offline",
      text: "My brain's offline right now, try again in a bit 💤",
    });
  });

  test("HTTP error: replies with the offline message and logs the status", async () => {
    const { fake, lines, client } = setup();
    fake.setHandler(() => new Response("upstream says: Alex asked something", { status: 503 }));

    const result = await client.ask(request);

    expect(result).toEqual({
      kind: "offline",
      text: "My brain's offline right now, try again in a bit 💤",
    });
    expect(lines[0]).toContain('"outcome":"http_error"');
    expect(lines[0]).toContain('"status":503');
    expect(lines[0]).not.toContain("Alex");
  });

  test("malformed response: replies with the offline message", async () => {
    const { fake, client } = setup();
    fake.setHandler(() => Response.json({ choices: [] }));

    const result = await client.ask(request);

    expect(result).toEqual({
      kind: "offline",
      text: "My brain's offline right now, try again in a bit 💤",
    });
  });

  test("empty answer: replies that it has nothing", async () => {
    const { fake, client } = setup();
    fake.setHandler(() => completion("   "));

    const result = await client.ask(request);

    expect(result).toEqual({ kind: "reply", text: "I've got nothing on that one." });
  });

  test("back-off: after 3 failures in a row it pauses without calling the model", async () => {
    const { fake, client } = setup();
    fake.setHandler(() => new Response("down", { status: 500 }));

    const offline = {
      kind: "offline",
      text: "My brain's offline right now, try again in a bit 💤",
    } as const;
    expect(await client.ask(request)).toEqual(offline);
    expect(await client.ask(request)).toEqual(offline);
    expect(await client.ask(request)).toEqual(offline);
    expect(await client.ask(request)).toEqual({ kind: "paused" });
    expect(fake.requests).toHaveLength(3);
  });

  test("back-off: a success resets the failure count", async () => {
    const { fake, client } = setup();
    fake.setHandler(() => new Response("down", { status: 500 }));
    await client.ask(request);
    await client.ask(request);
    fake.setHandler(() => completion("Back"));
    await client.ask(request);
    fake.setHandler(() => new Response("down", { status: 500 }));
    await client.ask(request);

    const result = await client.ask(request);

    expect(result).toEqual({
      kind: "offline",
      text: "My brain's offline right now, try again in a bit 💤",
    });
    expect(fake.requests).toHaveLength(5);
  });

  test("back-off: ends after the pause and calls the model again", async () => {
    const { fake, client } = setup();
    fake.setHandler(() => new Response("down", { status: 500 }));
    await client.ask(request);
    await client.ask(request);
    await client.ask(request);
    expect(await client.ask(request)).toEqual({ kind: "paused" });
    const pausedAt = Date.now();

    setSystemTime(new Date(pausedAt + 2 * 60_000 - 1_000));
    expect(await client.ask(request)).toEqual({ kind: "paused" });

    setSystemTime(new Date(pausedAt + 2 * 60_000 + 1_000));
    fake.setHandler(() => completion("I'm back."));

    expect(await client.ask(request)).toEqual({ kind: "reply", text: "I'm back." });
    expect(fake.requests).toHaveLength(4);
  });

  test("back-off: in-flight failures do not shorten the next pause", async () => {
    const { fake, client } = setup();
    fake.setHandler(async () => {
      await Bun.sleep(50);
      return new Response("down", { status: 503 });
    });
    await Promise.all([1, 2, 3, 4, 5].map(() => client.ask(request)));
    expect(await client.ask(request)).toEqual({ kind: "paused" });

    setSystemTime(new Date(Date.now() + 2 * 60_000 + 1_000));
    await client.ask(request);

    expect(await client.ask(request)).not.toEqual({ kind: "paused" });
    expect(fake.requests).toHaveLength(7);
  });
});
