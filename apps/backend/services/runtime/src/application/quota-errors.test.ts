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
  assert.equal(quotaFailureMessage(error), "你的本月 AI token 额度已用完，请联系管理员调整额度。");
});

test("does not expose unrelated provider failures", () => {
  assert.equal(quotaFailureMessage({ code: "AI_PROVIDER_UNAVAILABLE", message: "provider secret" }), null);
});
