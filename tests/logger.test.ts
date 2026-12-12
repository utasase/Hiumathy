import { describe, expect, test } from "bun:test";

import { createLogger, type LogLevel } from "../src/core/logger.ts";

describe("createLogger", () => {
  test("formats info, warn, and error lines with timestamp, scope, and optional metadata", () => {
    const entries: Array<{ level: LogLevel; line: string }> = [];
    const logger = createLogger("bot", (level, line) => {
      entries.push({ level, line });
    });

    logger.info("Bot is online");
    logger.warn("Missing optional setting", { key: "LLM_API_KEY" });
    logger.error("Login failed", { code: 401 });

    expect(entries).toHaveLength(3);
    expect(entries[0]?.level).toBe("info");
    expect(entries[0]?.line).toMatch(
      /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[INFO\] \[bot\] Bot is online$/,
    );

    expect(entries[1]?.level).toBe("warn");
    expect(entries[1]?.line).toMatch(
      /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[WARN\] \[bot\] Missing optional setting \{"key":"LLM_API_KEY"\}$/,
    );

    expect(entries[2]?.level).toBe("error");
    expect(entries[2]?.line).toMatch(
      /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[ERROR\] \[bot\] Login failed \{"code":401\}$/,
    );
  });

  test("omits trailing JSON when metadata is empty", () => {
    const lines: string[] = [];
    const logger = createLogger("ai", (_level, line) => lines.push(line));

    logger.info("Ready", {});

    expect(lines[0]).toMatch(/\[INFO\] \[ai\] Ready$/);
  });
});
