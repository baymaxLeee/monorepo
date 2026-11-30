import assert from "node:assert/strict";
import test from "node:test";

import { compileApprovalPolicy } from "./approval-policy.js";

test("granular approval categories reject disabled prompts instead of granting them", () => {
  const policy = compileApprovalPolicy({
    mode: "granular",
    granular: { mcpTool: false, sandboxEscalation: true },
  });

  assert.equal(policy.prompt("mcp-tool"), "deny");
  assert.equal(policy.prompt("sandbox-escalation"), "prompt");
  assert.equal(policy.prompt("dangerous-command", { humanOnly: true }), "prompt-user");
});

test("never rejects every classified prompt while interactive modes retain human-only review", () => {
  assert.equal(compileApprovalPolicy("never").prompt("file-authority"), "deny");
  assert.equal(compileApprovalPolicy("on-request").prompt("exec-policy-rule", { humanOnly: true }), "prompt-user");
});
