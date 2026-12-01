import assert from "node:assert/strict";
import test from "node:test";

import type { ModelMessage } from "ai";

import { resolveActiveContextTokens } from "./active-context.js";
import { runtimeContextMessage, buildCompactionReplacement } from "./user-retention.js";

// Ported from Codex 1145028a compact_tests.rs:
// build_token_limited_compacted_history_truncates_overlong_user_messages and
// build_token_limited_compacted_history_appends_summary_message.
test("Codex local replacement bounds user history and keeps the summary after retained users", () => {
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

// Ported from Codex compact_remote_v2_installation.rs: a provider compaction
// item is the replacement, not a summary plus a second plaintext history.
test("Codex remote replacement does not carry old plaintext beside the provider checkpoint", () => {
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

// Ported from Pi edfe6b2e compaction.test.ts:
// estimateContextTokens uses the last usable provider sample plus its trailing
// unsampled messages, while a complete portable projection remains the floor.
test("Pi usage anchoring adds the unsampled tail and never undercuts the full projection", () => {
  assert.equal(
    resolveActiveContextTokens({ projectedTokens: 10, confirmedTokens: 1_000, unreportedTokens: 250 }),
    1_250,
  );
  assert.equal(
    resolveActiveContextTokens({ projectedTokens: 1_500, confirmedTokens: 1_000, unreportedTokens: 250 }),
    1_500,
  );
});
