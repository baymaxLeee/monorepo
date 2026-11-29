import assert from "node:assert/strict";
import test from "node:test";

import { clampArkDuration } from "./limits.js";

test("provider durations stay within supported bounds", () => {
  for (const [input, expected] of [
    [-1, 4],
    [4.4, 4],
    [14.8, 15],
    [30.4, 30],
    [100, 30],
  ] as const) {
    assert.equal(clampArkDuration(input), expected, `duration ${input}`);
  }
});

test("provider durations reject missing or malformed caller input instead of defaulting", () => {
  assert.throws(() => clampArkDuration(Number.NaN), /finite number/);
  assert.throws(() => clampArkDuration(Number.POSITIVE_INFINITY), /finite number/);
});
