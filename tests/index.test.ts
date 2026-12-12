import { describe, expect, test } from "bun:test";

import { ALL_MODULES } from "../src/core/config.ts";

import { FEATURE_MODULES } from "../src/index.ts";

describe("FEATURE_MODULES", () => {
  test("wires all five feature modules in the expected order", () => {
    expect(FEATURE_MODULES.map((mod) => mod.name)).toEqual([...ALL_MODULES]);
  });
});
