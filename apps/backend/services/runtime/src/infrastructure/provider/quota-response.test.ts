import assert from "node:assert/strict";
import test from "node:test";

import { APICallError } from "@ai-sdk/provider";

import { createResponsesFetch } from "./provider-model.js";

for (const [status, code] of [
  [429, "USER_TOKEN_QUOTA_EXCEEDED"],
  [503, "USER_TOKEN_QUOTA_UNAVAILABLE"],
] as const) {
  test(`AI Gateway quota rejection ${status} is terminal before the model retry policy`, async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ code, message: "untrusted upstream detail" }, { status });
    try {
      await assert.rejects(
        createResponsesFetch()("https://gateway.example/responses", { method: "POST", body: "{}" }),
        (error: unknown) =>
          APICallError.isInstance(error) &&
          error.statusCode === status &&
          error.isRetryable === false &&
          "code" in error &&
          error.code === code &&
          error.message.includes("AI token") &&
          !error.message.includes("untrusted"),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}
