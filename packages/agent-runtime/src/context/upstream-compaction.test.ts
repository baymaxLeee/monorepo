import assert from "node:assert/strict";
import test from "node:test";

import type { ModelMessage } from "ai";

import { resolveActiveContextTokens } from "./active-context.js";
import { runtimeContextMessage, buildCompactionReplacement } from "./user-retention.js";

test("local replacement bounds user history and keeps the summary after retained users", () => {
  const history: ModelMessage[] = [
    { role: "user", content: `HEAD-${"x".repeat(120_000)}-TAIL` },
    { role: "user", content: "newest historical constraint" },
  ];
  const summary = runtimeContextMessage("<compacted_history>durable summary</compacted_history>");
  const current: ModelMessage = { role: "user", content: "current request" };

  const replacement = buildCompactionReplacement({
    history,
    coveredThrough: history.length,
    compacted: summary,
    recent: [current],
    inputCapacity: 260_000,
    retainUsers: true,
  });

  assert.ok(replacement.retained.tokens <= 20_000);
  assert.equal(replacement.messages.at(-2), summary);
  assert.equal(replacement.messages.at(-1), current);
  const retained = JSON.stringify(replacement.messages.slice(0, -2));
  assert.match(retained, /HEAD-/);
  assert.match(retained, /\[… truncated\]/);
  assert.match(retained, /-TAIL/);
  assert.ok(retained.indexOf("HEAD-") < retained.indexOf("newest historical constraint"));
});

test("remote replacement does not carry old plaintext beside the provider checkpoint", () => {
  const checkpoint: ModelMessage = { role: "assistant", content: "opaque compaction item" };
  const current: ModelMessage = { role: "user", content: "current request" };
  const replacement = buildCompactionReplacement({
    history: [{ role: "user", content: "old secret-bearing transcript" }],
    coveredThrough: 1,
    compacted: checkpoint,
    recent: [current],
    inputCapacity: 260_000,
    retainUsers: false,
  });

  assert.deepEqual(replacement.messages, [checkpoint, current]);
  assert.doesNotMatch(JSON.stringify(replacement.messages), /old secret-bearing transcript/);
});

test("usage anchoring adds the unsampled tail and never undercuts the full projection", () => {
  assert.equal(
    resolveActiveContextTokens({ projectedTokens: 10, confirmedTokens: 1_000, unreportedTokens: 250 }),
    1_250,
  );
  assert.equal(
    resolveActiveContextTokens({ projectedTokens: 1_500, confirmedTokens: 1_000, unreportedTokens: 250 }),
    1_500,
  );
});
