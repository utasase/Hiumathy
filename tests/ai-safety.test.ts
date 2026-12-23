import { describe, expect, test } from "bun:test";

import { safeAnswer } from "../src/ai/safety.ts";

const ALLOWED = ["https://example.com/dues", "https://forms.gle/xyz", "https://discord.gg/sase"];
const REFUSAL = "Not saying that.";

describe("safeAnswer links", () => {
  test("removes a link that is not on the allowed list", () => {
    expect(safeAnswer("Pay here: https://evil.example/login now.", ALLOWED)).toBe("Pay here: now.");
  });

  test("keeps an allowed link, even at the end of a sentence", () => {
    expect(safeAnswer("Pay at https://example.com/dues.", ALLOWED)).toBe(
      "Pay at https://example.com/dues.",
    );
  });

  test("removes a link that only starts like an allowed one", () => {
    expect(safeAnswer("See https://example.com/dues/../steal", ALLOWED)).toBe("See");
  });

  test("keeps allowed links and removes others in the same answer", () => {
    expect(safeAnswer("Form: https://forms.gle/xyz and https://forms.gle/abc", ALLOWED)).toBe(
      "Form: https://forms.gle/xyz and",
    );
  });

  test("removes a link whose scheme is in capitals", () => {
    expect(safeAnswer("Go to HTTPS://evil.example now", ALLOWED)).toBe("Go to now");
  });

  test("removes invite and www links that have no scheme", () => {
    expect(
      safeAnswer(
        "Join discord.gg/scam or discord.com/invite/scam or www.evil.example/login today",
        ALLOWED,
      ),
    ).toBe("Join or or today");
  });

  test("keeps an allowed invite link", () => {
    expect(safeAnswer("Join https://discord.gg/sase", ALLOWED)).toBe(
      "Join https://discord.gg/sase",
    );
  });

  test("removes a link put back together by stripping a role mention", () => {
    expect(safeAnswer("Pay at https:<@&1>//evil.example/login", ALLOWED)).toBe("Pay at");
  });
});

describe("safeAnswer blocked words", () => {
  test("replaces the whole answer when it contains a blocked word", () => {
    expect(safeAnswer("Sure, you GOOK, dues are $20.", ALLOWED)).toBe(REFUSAL);
  });

  test("matches blocked words as whole words only", () => {
    expect(safeAnswer("Spicy food at the gookie stand.", ALLOWED)).toBe(
      "Spicy food at the gookie stand.",
    );
  });

  test("catches a blocked word put back together by stripping a role mention", () => {
    expect(safeAnswer("go<@&1>ok", ALLOWED)).toBe(REFUSAL);
  });

  test("catches a blocked word wrapped in markdown", () => {
    expect(safeAnswer("you _gook_", ALLOWED)).toBe(REFUSAL);
    expect(safeAnswer("you __gook__", ALLOWED)).toBe(REFUSAL);
  });

  test("catches a blocked word split by an invisible character", () => {
    expect(safeAnswer("you nig\u200bger", ALLOWED)).toBe(REFUSAL);
  });

  test("checks the text after the cut", () => {
    expect(safeAnswer(`${"-".repeat(1995)}spicy!`, ALLOWED)).toBe(REFUSAL);
  });

  test("a cut inside a longer word does not become a blocked word", () => {
    expect(safeAnswer(`${"x".repeat(1995)}spicy food`, ALLOWED)).toBe(`${"x".repeat(1995)}spic…`);
  });
});

describe("safeAnswer mentions", () => {
  test("strips @everyone and @here", () => {
    expect(safeAnswer("@everyone meeting at 6, @here too", ALLOWED)).toBe(
      "everyone meeting at 6, here too",
    );
  });

  test("strips role mentions", () => {
    expect(safeAnswer("Ask <@&100000000000000001> for help.", ALLOWED)).toBe("Ask for help.");
  });

  test("strips mentions hidden inside other mentions", () => {
    expect(safeAnswer("@@everyone", ALLOWED)).toBe("everyone");
    expect(safeAnswer("@<@&1>everyone", ALLOWED)).toBe("everyone");
    expect(safeAnswer("hi <@&<@&1>2> there", ALLOWED)).toBe("hi there");
  });

  test("leaves user mentions alone", () => {
    expect(safeAnswer("Ask <@200000000000000003>.", ALLOWED)).toBe("Ask <@200000000000000003>.");
  });
});

describe("safeAnswer length", () => {
  test("cuts a long answer to 2,000 characters", () => {
    const answer = safeAnswer("a".repeat(2500), ALLOWED);
    expect(answer).toBe(`${"a".repeat(1999)}…`);
    expect(answer.length).toBe(2000);
  });

  test("keeps an answer of exactly 2,000 characters", () => {
    expect(safeAnswer("b".repeat(2000), ALLOWED)).toBe("b".repeat(2000));
  });

  test("never splits an emoji", () => {
    expect(safeAnswer(`${"a".repeat(1998)}😀😀`, ALLOWED)).toBe(`${"a".repeat(1998)}…`);
  });

  test("cuts at a word boundary when there is one near the end", () => {
    expect(safeAnswer(`${"ab ".repeat(666)}abcdefgh`, ALLOWED)).toBe(`${"ab ".repeat(665)}ab…`);
  });
});
