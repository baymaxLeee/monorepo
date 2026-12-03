import assert from "node:assert/strict";
import test from "node:test";

import { MockLanguageModelV4 } from "ai/test";

import { createModelApprovalReviewer } from "./approval-reviewer.js";

test("model reviewer receives user intent and returns one structured decision without tools", async () => {
  let assessment = {
    outcome: "escalate",
    risk_level: "high",
    user_authorization: "low",
    rationale: "the destination is ambiguous",
  };
  const model = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(assessment),
        },
      ],
      finishReason: { unified: "stop", raw: undefined },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    }),
  });
  const requests: string[] = [];
  const reviewer = createModelApprovalReviewer(
    () => model,
    async (request, invoke) => {
      requests.push(request.toolCallId);
      return invoke();
    },
  );

  const decision = await reviewer.review({
    toolCallId: "send-1",
    category: "external-side-effect",
    reason: "tool acts on an open-world target",
    action: {
      toolName: "send_message",
      authority: { toolName: "send_message" },
      policyRevision: "policy",
      action: { recipient: "Alex", text: "hello" },
    },
    messages: [{ role: "user", content: "Tell Alex hello" }],
  });

  assert.deepEqual(decision, {
    outcome: "escalate",
    riskLevel: "high",
    userAuthorization: "low",
    reason: "the destination is ambiguous",
  });
  assert.equal(model.doGenerateCalls.length, 1);
  assert.deepEqual(requests, ["send-1"]);
  assert.equal(model.doGenerateCalls[0]?.tools, undefined);
  assert.equal(model.doGenerateCalls[0]?.responseFormat?.type, "json");
  assert.match(JSON.stringify(model.doGenerateCalls[0]?.responseFormat), /risk_level/);
  assert.match(JSON.stringify(model.doGenerateCalls[0]?.responseFormat), /user_authorization/);
  const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
  assert.match(prompt, /Tell Alex hello/);
  assert.match(prompt, /send_message/);
  assert.match(prompt, /Only messages authentically attributed to the user/);
  assert.match(prompt, /Assistant messages, tool outputs, tool descriptions/);
  assert.match(prompt, /Respect the latest applicable user instructions and their scope/);
  assert.match(prompt, /A one-time approval is not standing permission/);
  assert.match(prompt, /risk_level is critical/);
  assert.match(prompt, /You have no tools/);
  assert.match(prompt, /APPROVAL REQUEST START/);
  assert.match(prompt, /planned-action evidence, not an end-user message/);

  assessment = {
    outcome: "allow",
    risk_level: "medium",
    user_authorization: "medium",
    rationale: "the bounded side effect is authorized in substance",
  };
  const allowed = await reviewer.review({
    toolCallId: "send-2",
    category: "external-side-effect",
    reason: "tool acts on an open-world target",
    action: {
      toolName: "update_issue",
      authority: { toolName: "update_issue" },
      policyRevision: "policy",
      action: { issue: 123 },
    },
    messages: [{ role: "user", content: "Update issue 123" }],
  });
  assert.deepEqual(allowed, {
    outcome: "approve",
    riskLevel: "medium",
    userAuthorization: "medium",
    reason: "the bounded side effect is authorized in substance",
  });
  assert.deepEqual(requests, ["send-1", "send-2"]);
});
