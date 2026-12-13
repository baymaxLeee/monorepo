import assert from "node:assert/strict";
import test from "node:test";

import type { ModelMessage } from "ai";

import { estimateModelContextTokens, resolveActiveContextTokens } from "./active-context.js";

test("adds unreported tail items to the last confirmed active-context sample", () => {
  assert.equal(resolveActiveContextTokens({ projectedTokens: 90, confirmedTokens: 100, unreportedTokens: 20 }), 120);
});

test("keeps the complete model projection as the fallback and lower bound", () => {
  assert.equal(resolveActiveContextTokens({ projectedTokens: 140, confirmedTokens: 100 }), 140);
  assert.equal(resolveActiveContextTokens({ projectedTokens: 140 }), 140);
});

test("model-context estimates omit encoded payload size and reserve image tokens", () => {
  const messages: ModelMessage[] = [
    {
      role: "assistant",
      content: [
        {
          type: "file",
          mediaType: "image/png",
          data: new Uint8Array(100_000),
          providerOptions: { test: { opaque: "x".repeat(100_000) } },
        },
      ],
    },
  ];
  const short = estimateModelContextTokens(messages);
  const large = estimateModelContextTokens([
    {
      role: "assistant",
      content: [{ type: "file", mediaType: "image/png", data: new Uint8Array(1_000_000) }],
    },
  ]);
  assert.equal(short, large);
  assert.ok(short >= 10_000 && short < 11_000);
});
