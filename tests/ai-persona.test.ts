import { describe, expect, test } from "bun:test";

import { loadPersona, loadSystemPrompt } from "../src/ai/persona.ts";

describe("persona.md", () => {
  test("the default persona loads with its rules", async () => {
    const persona = await loadPersona();
    expect(persona).toStartWith("# Hiumathy");
    expect(persona).toContain("SASE knowledge");
    expect(persona).toContain("@everyone");
  });
});

describe("loadSystemPrompt", () => {
  test("is the persona followed by the SASE knowledge block", async () => {
    const prompt = await loadSystemPrompt();
    expect(prompt).toStartWith(`${await loadPersona()}\n\n<<<SASE KNOWLEDGE START>>>`);
    expect(prompt).toEndWith("<<<SASE KNOWLEDGE END>>>");
  });
});
