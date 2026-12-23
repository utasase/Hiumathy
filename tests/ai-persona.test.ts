import { describe, expect, test } from "bun:test";

import { loadPersona } from "../src/ai/persona.ts";

describe("persona.md", () => {
  test("the default persona loads with its rules", async () => {
    const persona = await loadPersona();
    expect(persona).toStartWith("# Hiumathy");
    expect(persona).toContain("SASE knowledge");
    expect(persona).toContain("@everyone");
  });
});
