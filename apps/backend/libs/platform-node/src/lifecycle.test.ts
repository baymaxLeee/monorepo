import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { periodic, shutdownOnce } from "./lifecycle.js";

test("a periodic job skips overlapping ticks and joins active work on cancellation", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const events: string[] = [];
  const gate = Promise.withResolvers<void>();
  const stop = periodic(
    10,
    async (signal) => {
      events.push("run");
      signal.addEventListener("abort", () => events.push("aborted"));
      await gate.promise;
      events.push("done");
    },
    (error) => assert.fail(String(error)),
    true,
  );
  await setImmediate();
  t.mock.timers.tick(50);
  await setImmediate();
  const shutdown = shutdownOnce(stop, async () => {
    events.push("closed");
  });
  const first = shutdown();
  assert.equal(shutdown(), first);
  await setImmediate();
  assert.deepEqual(events, ["run", "aborted"]);
  gate.resolve();
  await first;
  t.mock.timers.tick(50);
  await setImmediate();
  assert.deepEqual(events, ["run", "aborted", "done", "closed"]);
});

test("a failed tick can be retried on the next interval", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const errors: unknown[] = [];
  const stop = periodic(
    10,
    async () => {
      throw new Error("failed");
    },
    (e) => errors.push(e),
  );
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(10);
    await setImmediate();
  }
  await stop();
  assert.equal(errors.length, 2);
});

test("shutdown reports all failures after the final cleanup", async () => {
  let closed = false;
  const stop = shutdownOnce(
    () => {
      throw new Error("first");
    },
    async () => {
      throw new Error("second");
    },
    () => {
      closed = true;
    },
  );
  await assert.rejects(stop(), (e: AggregateError) => e.errors.length === 2);
  assert.ok(closed);
});
