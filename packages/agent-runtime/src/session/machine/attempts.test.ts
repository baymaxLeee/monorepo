import assert from "node:assert/strict";
import test from "node:test";

import { canonicalDigest } from "#protocol/canonical.js";

import { emptySessionView, foldLine, type SessionView } from "../../protocol/session-projection/index.js";
import { planExecution, resumeApprovedExecution, settleExecutionAttempt } from "./attempts.js";
import { cascade } from "./cascade.js";
import { toCommitLine, transition, type Transition } from "./commit.js";
import { admitAndSettleResponse, canonicalApprovalRequest } from "./responses.js";

const at = "2026-12-02T00:00:00.000Z";
const action = { command: "curl https://example.com", authority: "network" };

function apply(view: SessionView, change: Transition): SessionView {
  foldLine(view, toCommitLine(transition(cascade(view, change.events)), at), view.position);
  return view;
}

function requestedCall(): SessionView {
  const view = emptySessionView();
  return apply(
    view,
    transition([
      { type: "session.started", data: {} },
      { type: "delivery.admitted", data: { deliveryId: "delivery", principal: { type: "user", id: "user" } } },
      {
        type: "turn.started",
        data: { cause: { deliveryId: "delivery" }, follows: null, turnId: "turn" },
      },
      {
        type: "model.requested",
        data: { owner: { turnId: "turn" }, modelRunId: "run", settingsRevision: 1 },
      },
      {
        type: "call.requested",
        data: {
          callId: "call",
          capability: { kind: "tool", name: "bash" },
          catalogRevision: "catalog-1",
          executionOwner: "runtime",
          input: { command: action.command },
          inputDigest: canonicalDigest({ command: action.command }),
          ordinal: 0,
          owner: { modelRunId: "run" },
        },
      },
    ]),
  );
}

function executionPlan(authority: unknown) {
  return {
    action,
    authority,
    callId: "call",
    policyRevision: "policy-1",
    sandboxDenial: "retry-exact-file-with-approval" as const,
    sandboxProfile: "workspace-network",
    workspaceGeneration: "workspace-1",
  };
}

function acceptApproval(view: SessionView): SessionView {
  const response = admitAndSettleResponse(view, {
    delivery: { deliveryId: "approval-delivery", principal: { id: "user", type: "user" } },
    deliveryId: "approval-delivery",
    idempotencyKey: "response-key",
    interactionId: "approval",
    responseId: "response",
    subjectRevision: 0,
    value: { optionId: "accept" },
  });
  if ("replayOf" in response) throw new Error("unexpected response replay");
  return apply(view, response);
}

test("approval planning opens an exact interaction without starting execution", () => {
  const view = requestedCall();
  apply(
    view,
    planExecution(view, {
      attemptId: "attempt",
      decision: {
        interactionId: "approval",
        request: canonicalApprovalRequest("Allow network access?"),
        subjectRevision: 0,
        type: "approval",
      },
      plan: executionPlan({ network: true }),
      turnAttemptEpoch: 1,
    }),
  );

  assert.equal(view.calls.call?.status, "requested");
  assert.equal(view.interactions.approval?.status, "open");
  assert.equal(view.interactions.approval?.approvalPlan?.sandboxDenial, "retry-exact-file-with-approval");
  assert.deepEqual(Object.keys(view.attempts), []);
});

test("an accepted response resumes the same call as a new execution attempt", () => {
  const view = requestedCall();
  const plan = executionPlan({ network: true });
  apply(
    view,
    planExecution(view, {
      attemptId: "unused",
      decision: {
        interactionId: "approval",
        request: canonicalApprovalRequest("Allow network access?"),
        subjectRevision: 0,
        type: "approval",
      },
      plan,
      turnAttemptEpoch: 1,
    }),
  );
  acceptApproval(view);
  assert.throws(
    () =>
      resumeApprovedExecution(view, {
        attemptId: "wrong-workspace",
        plan: { ...plan, workspaceGeneration: "other" },
        turnAttemptEpoch: 1,
      }),
    /clearance/,
  );
  apply(view, resumeApprovedExecution(view, { attemptId: "attempt", plan, turnAttemptEpoch: 1 }));

  assert.throws(() => resumeApprovedExecution(view, { attemptId: "again", plan, turnAttemptEpoch: 2 }), /clearance/);
  assert.equal(view.calls.call?.status, "running");
  assert.deepEqual(view.calls.call?.clearedBy, { interactionId: "approval" });
  assert.equal(view.attempts.attempt?.status, "running");
});

test("a restricted approval cannot authorize an elevated retry", () => {
  const view = requestedCall();
  apply(
    view,
    planExecution(view, {
      attemptId: "unused",
      decision: {
        interactionId: "approval",
        request: canonicalApprovalRequest("Allow this restricted command?"),
        subjectRevision: 0,
        type: "approval",
      },
      plan: executionPlan({ network: false }),
      turnAttemptEpoch: 1,
    }),
  );
  acceptApproval(view);

  assert.throws(
    () =>
      resumeApprovedExecution(view, {
        attemptId: "attempt",
        plan: executionPlan({ network: true }),
        turnAttemptEpoch: 1,
      }),
    /no accepted clearance/,
  );
});

test("an exact filesystem denial settles only the attempt and leaves the call retryable", () => {
  const view = requestedCall();
  apply(
    view,
    planExecution(view, {
      attemptId: "attempt",
      decision: { policy: "workspace", type: "allow" },
      plan: executionPlan({ network: false }),
      turnAttemptEpoch: 1,
    }),
  );
  apply(
    view,
    settleExecutionAttempt(view, "attempt", {
      outcome: "sandbox-denied",
      requiredAuthorityDigest: canonicalDigest({ file_system: { write: ["/private/output.txt"] } }),
      violation: { operation: "write", path: "/private/output.txt", type: "file-system" },
    }),
  );

  assert.equal(view.attempts.attempt?.status, "settled");
  assert.equal(view.calls.call?.status, "running");
});

test("successful execution settles attempt and call in one commit", () => {
  const view = requestedCall();
  apply(
    view,
    planExecution(view, {
      attemptId: "attempt",
      decision: { policy: "workspace", type: "allow" },
      plan: executionPlan({ network: false }),
      turnAttemptEpoch: 1,
    }),
  );
  apply(
    view,
    settleExecutionAttempt(view, "attempt", {
      outcome: "completed",
      output: { stdout: "ok" },
    }),
  );

  assert.equal(view.attempts.attempt?.status, "settled");
  assert.equal(view.calls.call?.status, "settled");
  assert.equal(view.calls.call?.terminalAttemptId, "attempt");
  assert.deepEqual(view.calls.call?.output, { stdout: "ok" });
});
