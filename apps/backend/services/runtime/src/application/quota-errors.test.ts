import assert from "node:assert/strict";
import test from "node:test";

import { quotaFailureMessage } from "./quota-errors.js";

test("maps a nested AI Gateway quota response to fixed user-facing copy", () => {
  const error = Object.assign(new Error("upstream request failed"), {
    cause: {
      responseBody: JSON.stringify({
        code: "USER_TOKEN_QUOTA_EXCEEDED",
        message: "untrusted upstream detail",
      }),
    },
  });
  assert.equal(quotaFailureMessage(error), "当前可用 AI token 额度不足以预留本次请求。");
});

test("does not expose unrelated provider failures", () => {
  assert.equal(quotaFailureMessage({ code: "AI_PROVIDER_UNAVAILABLE", message: "provider secret" }), null);
});

test("distinguishes exhausted usage from tokens held by in-flight requests", () => {
  const code = "USER_TOKEN_QUOTA_EXCEEDED";
  assert.equal(
    quotaFailureMessage({ code, balance: { limitTokens: 100, usedTokens: 80, reservedTokens: 20 } }),
    "当前可用 AI token 额度不足以预留本次请求。",
  );
  assert.equal(
    quotaFailureMessage({ code, balance: { limitTokens: 100, usedTokens: 100 } }),
    "你的本月 AI token 额度已用完，请联系管理员调整额度。",
  );
});
