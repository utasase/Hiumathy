import { describe, expect, test } from "bun:test";

import { safeAnswer } from "../src/ai/safety.ts";

const ALLOWED = ["https://example.com/dues", "https://forms.gle/xyz"];

describe("safeAnswer", () => {
  test("removes a link that is not on the allowed list", () => {
    expect(safeAnswer("Pay here: https://evil.example/login now.", ALLOWED)).toBe(
      "Pay here:  now.",
    );
  });

  test("keeps an allowed link, even at the end of a sentence", () => {
    expect(safeAnswer("Pay at https://example.com/dues.", ALLOWED)).toBe(
      "Pay at https://example.com/dues.",
    );
  });

  test("removes a link that only starts like an allowed one", () => {
    expect(safeAnswer("See https://example.com/dues/../steal", ALLOWED)).toBe("See ");
  });

  test("keeps allowed links and removes others in the same answer", () => {
    expect(safeAnswer("Form: https://forms.gle/xyz and https://forms.gle/abc", ALLOWED)).toBe(
      "Form: https://forms.gle/xyz and ",
    );
  });

  test("replaces the whole answer when it contains a blocked word", () => {
    expect(safeAnswer("Sure, you GOOK, dues are $20.", ALLOWED)).toBe("Not saying that.");
  });

  test("matches blocked words as whole words only", () => {
    expect(safeAnswer("Spicy food at the gookie stand.", ALLOWED)).toBe(
      "Spicy food at the gookie stand.",
    );
  });

  test("strips @everyone and @here", () => {
    expect(safeAnswer("@everyone meeting at 6, @here too", ALLOWED)).toBe(
      "everyone meeting at 6, here too",
    );
  });

  test("strips role mentions", () => {
    expect(safeAnswer("Ask <@&100000000000000001> for help.", ALLOWED)).toBe("Ask  for help.");
  });

  test("leaves user mentions alone", () => {
    expect(safeAnswer("Ask <@200000000000000003>.", ALLOWED)).toBe("Ask <@200000000000000003>.");
  });

  test("cuts a long answer to 2,000 characters", () => {
    const answer = safeAnswer("a".repeat(2500), ALLOWED);
    expect(answer).toBe(`${"a".repeat(1999)}…`);
    expect(answer.length).toBe(2000);
  });

  test("keeps an answer of exactly 2,000 characters", () => {
    expect(safeAnswer("b".repeat(2000), ALLOWED)).toBe("b".repeat(2000));
  });
});
