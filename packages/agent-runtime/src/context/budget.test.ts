import assert from "node:assert/strict";
import test from "node:test";

import { contextWindowTokenStatus, resolveContextWindow, shouldResetStoredResponseLineage } from "./budget.js";

const limits = { contextWindow: 128_000, maxOutputTokens: 8_000 };

// Ported from Codex ModelInfo and session/context_window.rs characterization.
test("ports Codex effective and automatic context-window limits without subtracting the output ceiling", () => {
  assert.deepEqual(resolveContextWindow(limits), {
    inputCapacity: 121_600,
    compactAt: 115_200,
    summaryMaxTokens: 5_744,
  });

  const largeOutputModel = { contextWindow: 307_200, maxOutputTokens: 262_144 };
  assert.deepEqual(resolveContextWindow(largeOutputModel), {
    inputCapacity: 291_840,
    compactAt: 276_480,
    summaryMaxTokens: 5_744,
  });
});

test("ports Codex total-scope context window status at both limits", () => {
  assert.deepEqual(contextWindowTokenStatus(115_199, limits), {
    activeContextTokens: 115_199,
    autoCompactScopeTokens: 115_199,
    autoCompactScopeLimit: 115_200,
    fullContextWindowLimit: 121_600,
    baseWindowTokensRemaining: 1,
    fullContextWindowLimitReached: false,
    tokenLimitReached: false,
  });
  assert.equal(contextWindowTokenStatus(115_200, limits).tokenLimitReached, true);
  assert.equal(contextWindowTokenStatus(121_600, limits).fullContextWindowLimitReached, true);
});

test("stored response lineage is discarded at or above the context watermark", () => {
  assert.equal(shouldResetStoredResponseLineage(null, limits), true);
  assert.equal(shouldResetStoredResponseLineage(115_199, limits), false);
  assert.equal(shouldResetStoredResponseLineage(115_200, limits), true);
});

test("model-specific watermarks are capped by the runtime context limit", () => {
  assert.equal(resolveContextWindow({ contextWindow: 500_000, maxOutputTokens: 4_000 }).compactAt, 450_000);
  assert.equal(resolveContextWindow({ ...limits, autoCompactTokenLimit: 90_000 }).compactAt, 90_000);
  assert.equal(resolveContextWindow({ ...limits, effectiveContextWindowPercent: 80 }).compactAt, 102_400);
});
