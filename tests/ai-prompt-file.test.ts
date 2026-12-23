import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readPromptFile } from "../src/ai/prompt-file.ts";

describe("readPromptFile", () => {
  let folder: string;

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "hiumathy-prompt-"));
  });

  afterAll(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  test("returns the text without surrounding blank lines", async () => {
    const path = join(folder, "notes.md");
    await writeFile(path, "\n# Notes\n\nBe kind.\n\n");
    expect(await readPromptFile(path)).toBe("# Notes\n\nBe kind.");
  });

  test("a missing file fails with a message naming it", async () => {
    const path = join(folder, "persona.md");
    await expect(readPromptFile(path)).rejects.toThrow(`persona.md not found: ${path}`);
  });

  test("a blank file fails with a message naming it", async () => {
    const path = join(folder, "blank.md");
    await writeFile(path, "  \n\t\n");
    await expect(readPromptFile(path)).rejects.toThrow(`blank.md is empty: ${path}`);
  });
});
