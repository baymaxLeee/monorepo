import assert from "node:assert/strict";
import test from "node:test";

import { cancelImageGeneration } from "./cancel.js";

const input = {
  sessionId: "session",
  provider: {
    id: "provider",
    model: "image-model",
    baseUrl: "https://provider.example/v1",
    accessToken: "secret",
    contextWindow: 0,
    maxOutputTokens: 0,
    pricing: null,
    providerKind: "image" as const,
    isDefault: true,
  },
  prompts: ["first", "second"],
  size: "2048x2048",
  references: [],
  idempotencyKey: "tool-call",
};

test("image cancellation owns no Storage cleanup because the workflow returns provider URLs", async () => {
  await assert.doesNotReject(
    cancelImageGeneration(input, { done: 2, total: 2, externalTaskIds: [] }, { taskId: "task" }),
  );
});
