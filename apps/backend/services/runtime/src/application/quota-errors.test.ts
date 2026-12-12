import assert from "node:assert/strict";
import test from "node:test";

import { quotaFailure } from "./quota-errors.js";

test("maps a nested AI Gateway quota response to fixed user-facing copy", () => {
  const error = Object.assign(new Error("upstream request failed"), {
    cause: {
      responseBody: JSON.stringify({
        code: "USER_TOKEN_QUOTA_EXCEEDED",
        message: "untrusted upstream detail",
      }),
    },
  });
  assert.deepEqual(quotaFailure(error), {
    code: "USER_TOKEN_QUOTA_EXCEEDED",
    message: "当前可用 AI token 额度不足以预留本次请求。请缩短上下文或联系管理员调整额度。",
  });
});

test("does not expose unrelated provider failures", () => {
  assert.equal(quotaFailure({ code: "AI_PROVIDER_UNAVAILABLE", message: "provider secret" }), null);
});

test("distinguishes exhausted usage from tokens held by in-flight requests", () => {
  const code = "USER_TOKEN_QUOTA_EXCEEDED";
  assert.deepEqual(quotaFailure({ code, balance: { limitTokens: 100, usedTokens: 80, reservedTokens: 20 } }), {
    code: "USER_TOKEN_QUOTA_RESERVED",
    message: "当前可用 AI token 额度不足以预留本次请求。其他请求正在占用部分额度，请等它们结束后再试。",
  });
  assert.deepEqual(quotaFailure({ code, balance: { limitTokens: 100, usedTokens: 100 } }), {
    code: "USER_TOKEN_QUOTA_EXHAUSTED",
    message: "你的本月 AI token 额度已用完，请联系管理员调整额度。",
  });
});
