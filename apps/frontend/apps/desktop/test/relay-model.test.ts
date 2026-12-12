import { createModelApprovalReviewer } from "@repo/agent-runtime/testing";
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
        return new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "decision" });
            controller.enqueue({
              type: "text-delta",
              id: "decision",
              delta: JSON.stringify({
                risk_level: "low",
                user_authorization: "high",
                outcome: "allow",
                rationale: "Requested version check",
              }),
            });
            controller.enqueue({ type: "text-end", id: "decision" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 8, text: 8, reasoning: 0 },
              },
            });
            controller.close();
          },
        });
      },
    );

    const input = { command: "docker version", sandbox_permissions: "require_escalated" };
    const reviewer = createModelApprovalReviewer(
      () => model,
      (_request, invoke) => invoke(),
      async () => [
        { author: "user", content: "Check my local Docker version" },
        { author: "assistant", content: [{ type: "tool-call", toolCallId: "pending", toolName: "bash", input }] },
      ],
    );
    const decision = await reviewer.review({
      toolCallId: "pending",
      category: "exec-policy-rule",
      reason: "Host Docker socket",
      action: {
        toolName: "bash",
        action: input,
        authority: { permissionProfile: { type: "disabled" } },
        policyRevision: "policy",
      },
    });

    expect(decision.outcome).toBe("approve");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.options.responseFormat).toMatchObject({
      type: "json",
      name: "approval_review",
      schema: { type: "object", required: expect.arrayContaining(["outcome"]) },
    });
  });
});
