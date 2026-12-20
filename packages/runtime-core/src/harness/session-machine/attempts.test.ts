import assert from "node:assert/strict";
import test from "node:test";

import { canonicalDigest } from "#protocol/canonical.js";
import { approvalCacheKey, approvalCacheKeyDigest } from "#protocol/session-events/families/approval.js";
import { frozenExecutionPlan } from "#protocol/session-events/families/attempt.js";

import { EXECUTION_CONTRACT_REVISION } from "../../execution/contract.js";
import { emptySessionView, foldLine, type SessionView } from "../../protocol/session-projection/index.js";
import { admitAndSettleResponse, canonicalApprovalRequest } from "../hitl/responses.js";
import { planExecution, resumeApprovedExecution, settleExecutionAttempt } from "./attempts.js";
import { cascade } from "./cascade.js";
import { toCommitLine, transition, type Transition } from "./commit.js";
import { checkedCommit } from "./lines.js";

const at = "2026-12-02T00:00:00.000Z";
const action = { command: "curl https://example.com", authority: "network" };

function apply(view: SessionView, change: Transition): SessionView {
  foldLine(view, toCommitLine(transition(cascade(view, change.events)), at), view.position);
  return view;
}

function requestedCall(executionOwner: "runtime" | "client" | "provider" = "runtime"): SessionView {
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
          executionOwner,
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
    sessionId: "session",
    turnId: "turn",
    modelRunId: "run",
    action,
    authority,
    callId: "call",
    policyRevision: "policy-1",
    sandboxProfile: "workspace-network",
    workspaceGeneration: "workspace-1",
    operationId: "operation-1",
    effectClass: "write" as const,
    hostCapabilityDigest: "capability-1",
    executionContractRevision: EXECUTION_CONTRACT_REVISION,
    authorizationMode: "ask-for-approval" as const,
    environment: {
      id: "test",
      workspace: {
        root: "/workspace",
        access: "read-write" as const,
        isolation: "direct" as const,
        persistence: "host" as const,
        externalSources: "unavailable" as const,
      },
      network: { access: "disabled" as const, protocols: [] },
      process: { shell: true as const, lifetime: "session" as const, backgroundServices: "session-scoped" as const },
      guidance: { delivery: "Use workspace links." },
      permissions: {
        profileId: "workspace-network",
        enforcement: "managed" as const,
        authorizationMode: "ask-for-approval" as const,
      },
    },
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

test("only Runtime calls can start an execution attempt", () => {
  for (const owner of ["client", "provider"] as const) {
    const view = requestedCall(owner);
    assert.throws(
      () =>
        planExecution(view, {
          attemptId: "attempt",
          decision: { type: "allow", policy: "policy-1" },
          plan: executionPlan({ network: true }),
          turnAttemptEpoch: 1,
        }),
      /cannot start a Runtime Attempt/,
    );
  }
});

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
  const plan = frozenExecutionPlan.parse(view.interactions.approval?.approvalPlan);
  assert.equal(plan.version, "execution-plan-v4");
  assert.equal(plan.executionContractRevision, EXECUTION_CONTRACT_REVISION);
  assert.equal(frozenExecutionPlan.safeParse({ ...plan, version: "unknown" }).success, false);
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
        callId: "missing-call",
        turnAttemptEpoch: 1,
      }),
    /accepted frozen execution plan/,
  );
  apply(view, resumeApprovedExecution(view, { attemptId: "attempt", callId: "call", turnAttemptEpoch: 1 }));

  assert.throws(
    () => resumeApprovedExecution(view, { attemptId: "again", callId: "call", turnAttemptEpoch: 2 }),
    /frozen execution plan/,
  );
  assert.equal(view.calls.call?.status, "running");
  assert.deepEqual(view.calls.call?.clearedBy, { interactionId: "approval" });
  assert.equal(view.attempts.attempt?.status, "running");
});

test("approved-for-session creates an exact approval cache grant instead of a permission grant", () => {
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
  const response = admitAndSettleResponse(view, {
    delivery: { deliveryId: "approval-delivery", principal: { id: "user", type: "user" } },
    deliveryId: "approval-delivery",
    idempotencyKey: "response-key",
    interactionId: "approval",
    responseId: "response",
    subjectRevision: 0,
    value: { optionId: "approve-for-session" },
  });
  if ("replayOf" in response) throw new Error("unexpected response replay");
  const single = { optionId: "accept" };
  const inconsistent = transition(
    response.events.map((event) => {
      if (event.type === "response.submitted")
        return { ...event, data: { ...event.data, value: single, valueDigest: canonicalDigest(single) } };
      return event;
    }),
  );
  assert.throws(() => checkedCommit(view, inconsistent, { at, commitId: "inconsistent" }), /approval-binding/);
  apply(view, response);

  assert.equal(view.responses.response?.value?.optionId, "approve-for-session");
  assert.equal(Object.values(view.approvalGrants)[0]?.status, "active");
  assert.deepEqual(Object.keys(view.permissionGrants), []);

  const firstGrant = Object.values(view.approvalGrants)[0]!;
  const firstInteraction = view.interactions.approval!;
  apply(
    view,
    transition([
      { type: "approval.revoked", data: { grantId: firstGrant.grantId, reason: "policy-changed" } },
      {
        type: "interaction.opened",
        data: {
          interactionId: "approval-2",
          subject: { callId: "call" },
          subjectRevision: 0,
          request: firstInteraction.request,
          approvalBinding: firstInteraction.approvalBinding,
          approvalPlan: firstInteraction.approvalPlan,
        },
      },
    ]),
  );
  const renewed = admitAndSettleResponse(view, {
    delivery: { deliveryId: "approval-delivery-2", principal: { id: "user", type: "user" } },
    deliveryId: "approval-delivery-2",
    idempotencyKey: "response-key-2",
    interactionId: "approval-2",
    responseId: "response-2",
    subjectRevision: 0,
    value: { optionId: "approve-for-session" },
  });
  if ("replayOf" in renewed) throw new Error("unexpected response replay");
  apply(view, renewed);
  const grants = Object.values(view.approvalGrants);
  assert.equal(grants.length, 2);
  assert.equal(grants.filter((grant) => grant.status === "active").length, 1);
  assert.notEqual(grants[0]?.grantId, grants[1]?.grantId);
});

test("session approval cache binds the exact action and requested authority", () => {
  const key = (action: unknown) =>
    approvalCacheKey({ actionDigest: canonicalDigest(action), authorityDigest: "authority", toolName: "bash" });
  const digest = (action: unknown) => approvalCacheKeyDigest(key(action));
  assert.notEqual(digest({ command: "first" }), digest({ command: "second" }));
  const exact = { toolName: "bash", input: { command: "rm -rf build" } };
  assert.deepEqual(key(exact), {
    kind: "exact-action",
    actionDigest: canonicalDigest(exact),
    authorityDigest: "authority",
    toolName: "bash",
  });
  assert.notEqual(digest(exact), digest({ ...exact, input: { command: "rm -rf dist" } }));
});

test("approval recovery always resumes the frozen plan instead of caller authority", () => {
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

  apply(view, resumeApprovedExecution(view, { attemptId: "attempt", callId: "call", turnAttemptEpoch: 1 }));
  assert.equal(view.attempts.attempt?.authorityDigest, canonicalDigest({ network: false }));
});

test("an exact filesystem denial settles the call so its writes cannot be replayed", () => {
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
  assert.equal(view.calls.call?.status, "settled");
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
