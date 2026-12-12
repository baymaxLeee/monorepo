import assert from "node:assert/strict";
import test from "node:test";

import { convertToModelMessages, createSummaryMessage, type ModelMessage, type UIMessage } from "ai";

import { estimateModelContextTokens, resolveActiveContextTokens } from "./active-context.js";
import { buildCompactionReplacement } from "./compaction/replacement.js";
import { estimateTextTokens } from "./token-estimate.js";

function userHistory(messages: ModelMessage[]) {
  return messages.map((message, index) => ({
    id: String(index),
    role: "user" as const,
    source: "user" as const,
    project: async () => [message],
  }));
}

test("copied summaries stay out of retained input without matching user text by value", async () => {
  const summary = createSummaryMessage("<compacted_history>quoted text</compacted_history>");
  const user = { role: "user" as const, content: summary.content };
  const { messages } = await buildCompactionReplacement({
    history: userHistory([user, structuredClone(summary)]),
    compacted: createSummaryMessage("next summary"),
    recent: [],
    inputCapacity: 20_000,
    hydrate: true,
  });
  assert.deepEqual(messages.slice(0, -1), [user]);
});

test("local replacement bounds user history and keeps the summary after retained users", async () => {
  const history: ModelMessage[] = [
    { role: "user", content: `HEAD-${"x".repeat(120_000)}-TAIL` },
    { role: "user", content: "newest historical constraint" },
  ];
  const summary = createSummaryMessage("<compacted_history>durable summary</compacted_history>");
  const current: ModelMessage = { role: "user", content: "current request" };

  const replacement = await buildCompactionReplacement({
    history: userHistory(history),
    compacted: summary,
    recent: [current],
    inputCapacity: 260_000,
    hydrate: true,
  });

  const retainedTokens = replacement.messages.slice(0, -2).reduce((tokens, item) => {
    assert.equal(typeof item.content, "string");
    return tokens + estimateTextTokens(String(item.content));
  }, 0);
  assert.ok(retainedTokens <= 20_000);
  assert.equal(replacement.tokens, estimateModelContextTokens(replacement.messages));
  assert.equal(replacement.messages.at(-2), summary);
  assert.equal(replacement.messages.at(-1), current);
  const retained = JSON.stringify(replacement.messages.slice(0, -2));
  assert.match(retained, /HEAD-/);
  assert.match(retained, /\[… truncated\]/);
  assert.match(retained, /-TAIL/);
  assert.ok(retained.indexOf("HEAD-") < retained.indexOf("newest historical constraint"));
});

test("remote replacement does not carry old plaintext beside the provider checkpoint", async () => {
  const checkpoint: ModelMessage = { role: "assistant", content: "opaque compaction item" };
  const current: ModelMessage = { role: "user", content: "current request" };
  const replacement = await buildCompactionReplacement({
    history: userHistory([{ role: "user", content: "old secret-bearing transcript" }]),
    compacted: checkpoint,
    recent: [current],
    inputCapacity: 260_000,
    hydrate: true,
  });

  assert.deepEqual(replacement.messages, [checkpoint, current]);
  assert.doesNotMatch(JSON.stringify(replacement.messages), /old secret-bearing transcript/);
});

test("local replacement retains durable file identity and MIME evidence", async () => {
  const history: UIMessage[] = [
    {
      id: "request",
      role: "user",
      parts: [
        { type: "text", text: "use this reference" },
        { type: "file", filename: "reference.png", mediaType: "image/png", url: "asset://revision-1" },
      ],
    },
  ];
  const replacement = await buildCompactionReplacement({
    history: userHistory(await convertToModelMessages(history)),
    compacted: createSummaryMessage("summary"),
    recent: [],
    inputCapacity: 20_000,
    hydrate: true,
  });
  const retainedMessage = replacement.messages[0];
  assert.ok(retainedMessage && Array.isArray(retainedMessage.content));
  const retainedFile = retainedMessage.content.find((part) => part.type === "file");
  assert.equal(retainedFile?.type, "file");
  assert.deepEqual(retainedFile.data, { type: "url", url: new URL("asset://revision-1") });
  const retained = JSON.stringify(replacement.messages.slice(0, -1));
  assert.match(retained, /reference\.png/);
  assert.match(retained, /image\/png/);
  assert.match(retained, /asset:\/\/revision-1/);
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
