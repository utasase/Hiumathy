import { describe, expect, test } from "bun:test";

import { safeAnswer } from "../src/ai/safety.ts";

const ALLOWED = ["https://example.com/dues", "https://forms.gle/xyz", "https://discord.gg/sase"];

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

  test("removes a link wrapped in angle brackets, brackets and all", () => {
    expect(safeAnswer("Go to <https://evil.com> now", ALLOWED)).toBe("Go to now");
  });

  test("removes the bracket in front of a link that is never closed", () => {
    expect(safeAnswer("Go to <https://evil.com now", ALLOWED)).toBe("Go to now");
  });

  test("keeps the text of a masked link whose link is not allowed", () => {
    expect(safeAnswer("Please [click](https://evil.com) here", ALLOWED)).toBe("Please click here");
    expect(safeAnswer("Pay [https://example.com/dues](https://evil.com).", ALLOWED)).toBe(
      "Pay https://example.com/dues.",
    );
  });

  test("keeps a masked link whose link is allowed", () => {
    expect(safeAnswer("Pay [here](https://example.com/dues).", ALLOWED)).toBe(
      "Pay [here](https://example.com/dues).",
    );
  });

  test("keeps a masked link whose text is the same allowed link", () => {
    expect(
      safeAnswer("Pay at [https://example.com/dues](https://example.com/dues) today", ALLOWED),
    ).toBe("Pay at [https://example.com/dues](https://example.com/dues) today");
  });

  test("removes an unknown link used as the text of an allowed masked link", () => {
    expect(safeAnswer("Pay at [https://evil.com](https://example.com/dues) today", ALLOWED)).toBe(
      "Pay at [](https://example.com/dues) today",
    );
  });

  test("keeps the text of a masked link with spaces around an unknown link", () => {
    expect(safeAnswer("See [x]( https://evil.com ) now", ALLOWED)).toBe("See x now");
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

  test("strips a mention left behind by removing a link", () => {
    expect(safeAnswer("<@&1https://x.y>", ALLOWED)).toBe("");
    expect(safeAnswer("<@&12www.evil.com>", ALLOWED)).toBe("");
    expect(safeAnswer("@everyonehttps://x.y", ALLOWED)).toBe("everyone");
    expect(safeAnswer("@herewww.evil.com now", ALLOWED)).toBe("here now");
  });

  test("strips @everyone and @here even when more text follows without a space", () => {
    expect(safeAnswer("@everyone123", ALLOWED)).toBe("everyone123");
    expect(safeAnswer("@everyone_ hi", ALLOWED)).toBe("everyone_ hi");
    expect(safeAnswer("@heres", ALLOWED)).toBe("heres");
  });

  test("removes the space a removed mention leaves before punctuation", () => {
    expect(safeAnswer("Ask <@&1>.", ALLOWED)).toBe("Ask.");
    expect(safeAnswer("Ask <@&1>?!", ALLOWED)).toBe("Ask?!");
  });

  test("leaves a space before punctuation that starts a word", () => {
    expect(safeAnswer("Type !help or ?rank to see it", ALLOWED)).toBe(
      "Type !help or ?rank to see it",
    );
  });

  test("leaves spacing inside code and indentation alone", () => {
    const answer = "Steps:\n  - pay  dues\n```\nx  =  1\n```\nand `a  b` <@&1> ok";
    expect(safeAnswer(answer, ALLOWED)).toBe(
      "Steps:\n  - pay dues\n```\nx  =  1\n```\nand `a  b` ok",
    );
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

  test("does not split a family emoji", () => {
    expect(safeAnswer(`${"a".repeat(1996)}👨‍👩‍👧`, ALLOWED)).toBe(`${"a".repeat(1996)}…`);
  });

  test("cuts before a link instead of inside it", () => {
    const longLink = `https://example.com/${"p".repeat(100)}`;
    expect(safeAnswer(`${"-".repeat(1950)}${longLink}`, [longLink])).toBe(`${"-".repeat(1950)}…`);
  });
});
