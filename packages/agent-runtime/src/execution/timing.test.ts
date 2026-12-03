import assert from "node:assert/strict";
import test from "node:test";

import { startTurnTimer } from "./timing.js";

test("a resumed Turn includes prior elapsed time and measures the current attempt with a monotonic clock", (t) => {
  const wallClock = t.mock.method(Date, "now", () => 15_000);
  const monotonic = t.mock.method(performance, "now", () => 100);
  const elapsedMs = startTurnTimer(new Date(10_000).toISOString());
  wallClock.mock.mockImplementation(() => 500);
  monotonic.mock.mockImplementation(() => 1450.5);
  assert.equal(elapsedMs(), 6350);
});
