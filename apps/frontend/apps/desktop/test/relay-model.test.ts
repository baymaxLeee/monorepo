import { describe, expect, it } from "vitest";

import type { InferenceRequest } from "../contracts/inference.generated";
import { relayModel } from "../electron/runtime/relay-model";

describe("Desktop inference relay model", () => {
  it("preserves a structured response format across the local transport", async () => {
    const requests: InferenceRequest[] = [];
    const model = relayModel(
      {
        providerId: "provider",
        providerName: "Provider",
        reasoningEffort: "medium",
        model: "model",
        contextWindow: 10_000,
        maxOutputTokens: 1_000,
        instructions: "",
      },
      async (request) => {
        requests.push(request);
        return new ReadableStream();
      },
    );

    await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "review" }] }],
      responseFormat: {
        type: "json",
        name: "approval_review",
        schema: { type: "object", properties: { outcome: { type: "string" } }, required: ["outcome"] },
      },
      abortSignal: new AbortController().signal,
    });

    expect(requests[0]?.options.responseFormat).toEqual({
      type: "json",
      name: "approval_review",
      schema: { type: "object", properties: { outcome: { type: "string" } }, required: ["outcome"] },
    });
  });
});
