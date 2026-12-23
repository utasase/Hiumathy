import type { BotConfig } from "../core/config.ts";
import { errorType, type Logger } from "../core/logger.ts";

const OFFLINE_REPLY = "My brain's offline right now, try again in a bit 💤";
const EMPTY_REPLY = "I've got nothing on that one.";

const MAX_TOKENS = 200;
const DEFAULT_TIMEOUT_MS = 15_000;
const BACKOFF_MS = 2 * 60_000;
const FAILURES_BEFORE_BACKOFF = 3;

export interface ModelRequest {
  readonly channelId: string;
  // Persona and SASE knowledge.
  readonly system: string;
  readonly context: string;
  readonly asker: string;
  readonly question: string;
}

export interface ModelReply {
  readonly kind: "reply";
  readonly text: string;
}

// The model could not answer; the caller replies with the text once.
export interface ModelOffline {
  readonly kind: "offline";
  readonly text: string;
}

// The model is in back-off; the caller reacts 💤 instead of replying.
export interface ModelPaused {
  readonly kind: "paused";
}

export type ModelResult = ModelReply | ModelOffline | ModelPaused;

export interface ModelClient {
  ask(request: ModelRequest): Promise<ModelResult>;
}

export interface ModelClientOptions {
  readonly llm: BotConfig["llm"];
  readonly logger: Logger;
  readonly timeoutMs?: number;
}

interface Completion {
  readonly content: string;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`HTTP ${status}`);
    this.name = "HttpError";
    this.status = status;
  }
}

class MalformedResponseError extends Error {
  constructor() {
    super("Malformed chat completion response");
    this.name = "MalformedResponseError";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function optionalCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseCompletion(body: unknown): Completion {
  const choice = isRecord(body) && Array.isArray(body.choices) ? body.choices[0] : undefined;
  const message = isRecord(choice) ? choice.message : undefined;
  const content = isRecord(message) ? message.content : undefined;
  // Some servers send null content when the model produced nothing.
  if (content !== null && typeof content !== "string") {
    throw new MalformedResponseError();
  }
  const usage = isRecord(body) && isRecord(body.usage) ? body.usage : {};
  return {
    content: content ?? "",
    promptTokens: optionalCount(usage.prompt_tokens),
    completionTokens: optionalCount(usage.completion_tokens),
  };
}

export function createModelClient(options: ModelClientOptions): ModelClient {
  const { llm, logger } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = `${llm.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  // In memory on purpose: a restart simply ends the pause early.
  let consecutiveFailures = 0;
  let pausedUntil = 0;
  // Requests that started before the latest pause must not count toward the next one.
  let pauseCount = 0;

  async function complete(request: ModelRequest): Promise<Completion> {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(llm.apiKey !== undefined ? { Authorization: `Bearer ${llm.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: llm.model,
        max_tokens: MAX_TOKENS,
        messages: [
          { role: "system", content: request.system },
          {
            role: "user",
            content: `${request.context}\n\n${request.asker} asks: ${request.question}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new HttpError(response.status);
    }
    return parseCompletion(await response.json());
  }

  return {
    async ask(request) {
      if (Date.now() < pausedUntil) {
        return { kind: "paused" };
      }

      const pausesAtStart = pauseCount;
      const startedAt = performance.now();
      try {
        const completion = await complete(request);
        consecutiveFailures = 0;
        logger.info("Model answered", {
          channelId: request.channelId,
          outcome: "success",
          latencyMs: Math.round(performance.now() - startedAt),
          promptTokens: completion.promptTokens,
          completionTokens: completion.completionTokens,
        });
        const text = completion.content.trim();
        return { kind: "reply", text: text === "" ? EMPTY_REPLY : text };
      } catch (err) {
        if (pausesAtStart === pauseCount) {
          consecutiveFailures += 1;
        }
        const backoff = consecutiveFailures >= FAILURES_BEFORE_BACKOFF;
        if (backoff) {
          consecutiveFailures = 0;
          pauseCount += 1;
          pausedUntil = Date.now() + BACKOFF_MS;
        }
        const timedOut = err instanceof Error && err.name === "TimeoutError";
        logger.warn("Model request failed", {
          channelId: request.channelId,
          outcome: timedOut ? "timeout" : err instanceof HttpError ? "http_error" : "error",
          latencyMs: Math.round(performance.now() - startedAt),
          ...(err instanceof HttpError ? { status: err.status } : { errorType: errorType(err) }),
          backoff,
        });
        return { kind: "offline", text: OFFLINE_REPLY };
      }
    },
  };
}
