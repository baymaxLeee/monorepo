import assert from "node:assert/strict";
import test from "node:test";

import { MockLanguageModelV4 } from "ai/test";

import { createModelStreamRetryPolicy } from "../../model/retry.js";
import { executeSessionModelRun } from "./model-transport.js";

test("preserves the provider stream error instead of replacing it with a missing-step error", async () => {
  const quota = Object.assign(new Error("AI token quota exceeded"), { code: "USER_TOKEN_QUOTA_EXCEEDED" });
  const signal = new AbortController().signal;

  await assert.rejects(
    executeSessionModelRun({
      sessionId: "session",
      turnId: "turn",
      stepNumber: 0,
      inputTokens: 0,
      contextLimits: { contextWindow: 16_000, maxOutputTokens: 1_000 },
      retry: createModelStreamRetryPolicy({ signal, emit: () => undefined }),
      rootOnlyToolNames: [],
      modelRun: { id: "model", model: new MockLanguageModelV4(), tools: {} },
      messages: [{ role: "user", content: "hello" }],
      signal,
      publishChunk: () => undefined,
      onOutput: () => undefined,
      async publish({ captureError }) {
        captureError(quota);
      },
    }),
    (error) => error === quota,
  );
});
