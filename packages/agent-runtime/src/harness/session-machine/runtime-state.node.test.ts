import assert from "node:assert/strict";
import test from "node:test";

import { canonicalDigest } from "#protocol/canonical.js";
import { emptySessionView, foldLine, type SessionView } from "#protocol/session-projection/index.js";

import type { commitOf } from "./commit.js";
import { toCommitLine, toRuntimeSessionCommit, transition, type Transition } from "./commit.js";
import { claimEffect, settleEffect } from "./effects.js";
import { grantPermission } from "./permissions.js";
import { admitAndSettleResponse, settleResponse, submitResponse } from "./responses.js";
import { settleTask, startTask, taskResultValue } from "./tasks.js";
import { admitAndReceive, cancelTurn, completeTurn, join, receive } from "./transitions.js";

const at = "2026-12-02T00:00:00.000Z";

function apply(view: SessionView, change: Transition): SessionView {
  foldLine(view, toCommitLine(change, at), view.position);
  return view;
}

function applyFacts(view: SessionView, facts: Parameters<typeof commitOf>[0]): SessionView {
  return apply(view, transition(facts));
}

function admitted(view: SessionView, deliveryId: string): void {
  applyFacts(view, [
    {
      data: { deliveryId, principal: { id: "user", type: "user" } },
      type: "delivery.admitted",
    },
  ]);
}

test("user delivery admission and Turn activation are one idempotent transition", () => {
  const view = emptySessionView();
  const command = {
    delivery: {
      deliveryId: "delivery-atomic",
      parts: [{ kind: "text" as const, text: "hello" }],
      principal: { id: "user", type: "user" as const },
      source: { channel: "chat" },
    },
    turnId: "turn-atomic",
  };
  const first = admitAndReceive(view, command);
  assert.ok(!("replayOf" in first));
  apply(view, first);
  assert.equal(view.session.status, "open");
  assert.equal(view.turns[command.turnId]?.status, "running");
  assert.equal(view.deliveries[command.delivery.deliveryId]?.turnId, command.turnId);
  assert.deepEqual(admitAndReceive(view, command), { replayOf: command.turnId });
});

test("interaction delivery, response, and settlement are one idempotent transition", () => {
  const view = emptySessionView();
  applyFacts(view, [
    { data: {}, type: "session.started" },
    {
      data: { cause: { policy: "system" }, follows: null, turnId: "turn-response" },
      type: "turn.started",
    },
    {
      data: {
        interactionId: "approval-response",
        request: { kind: "approval", prompt: "Allow?" },
        subject: { turnId: "turn-response" },
        subjectRevision: 1,
      },
      type: "interaction.opened",
    },
  ]);
  const command = {
    decision: "accepted" as const,
    delivery: {
      deliveryId: "delivery-response",
      principal: { id: "user", type: "user" as const },
      source: { channel: "chat" },
    },
    deliveryId: "delivery-response",
    idempotencyKey: "approval-click",
    interactionId: "approval-response",
    responseId: "response-atomic",
    subjectRevision: 1,
    value: { optionId: "allow" },
  };
  const first = admitAndSettleResponse(view, command);
  assert.ok(!("replayOf" in first));
  apply(view, first);
  assert.equal(view.interactions[command.interactionId]?.outcome, "accepted");
  assert.equal(view.responses[command.responseId]?.outcome, "applied");
  assert.equal(view.deliveries[command.deliveryId]?.outcome, "applied");
  assert.deepEqual(admitAndSettleResponse(view, command), { replayOf: command.responseId });
});

test("ordinary text and file steering joins the active logical Turn", () => {
  const view = emptySessionView();
  admitted(view, "delivery-1");
  apply(
    view,
    receive(view, {
      deliveries: [{ deliveryId: "delivery-1", parts: [{ kind: "text", text: "start" }] }],
      turnId: "turn-1",
    }),
  );
  admitted(view, "delivery-2");
  apply(
    view,
    join(view, [
      {
        deliveryId: "delivery-2",
        parts: [
          { kind: "text", text: "also inspect this" },
          { kind: "file", mediaType: "text/plain", ref: "file-1" },
        ],
      },
    ]),
  );

  assert.equal(view.session.turnCount, 1);
  assert.equal(view.deliveries["delivery-1"]?.turnId, "turn-1");
  assert.equal(view.deliveries["delivery-2"]?.turnId, "turn-1");
  assert.deepEqual(view.deliveries["delivery-2"]?.parts, [
    { kind: "text", text: "also inspect this" },
    { kind: "file", mediaType: "text/plain", ref: "file-1" },
  ]);
});

test("a spawned Task returns a receipt without settling its Call and delivers its result once", () => {
  const view = emptySessionView();
  applyFacts(view, [
    { data: {}, type: "session.started" },
    {
      data: { cause: { policy: "system" }, follows: null, turnId: "turn-1" },
      type: "turn.started",
    },
    {
      data: { owner: { turnId: "turn-1" }, modelRunId: "run-1", settingsRevision: 1 },
      type: "model.requested",
    },
    { data: { attempt: 0, modelId: "model", modelRunId: "run-1" }, type: "model.started" },
    {
      data: {
        callId: "call-1",
        capability: { kind: "agent", name: "spawn_agent" },
        catalogRevision: "catalog-1",
        executionOwner: "runtime",
        input: { message: "research this" },
        inputDigest: canonicalDigest({ message: "research this" }),
        ordinal: 0,
        owner: { modelRunId: "run-1" },
      },
      type: "call.requested",
    },
    { data: { outcome: "completed", modelRunId: "run-1" }, type: "model.settled" },
  ]);

  apply(
    view,
    startTask(view, {
      callId: "call-1",
      taskId: "task-1",
      kind: "agent",
      name: "researcher",
      child: {
        deliveryId: "child-delivery-1",
        name: "researcher",
        sessionId: "child-session-1",
        stream: "/v1/sessions/child-session-1/stream",
      },
    }),
  );

  assert.equal(view.calls["call-1"]?.status, "running");
  assert.equal(view.calls["call-1"]?.taskId, "task-1");
  assert.equal(view.tasks["task-1"]?.status, "running");
  assert.equal(view.childSessions["child-session-1"]?.deliveries?.[0]?.deliveryId, "child-delivery-1");
  assert.throws(() => completeTurn(view, "turn-1"), /still owns open work/);

  apply(
    view,
    settleTask(view, {
      callIds: ["call-1"],
      deliveryId: "task-result-1",
      endTask: true,
      result: { outcome: "completed", output: { summary: "done" } },
      taskId: "task-1",
    }),
  );

  assert.equal(view.calls["call-1"]?.status, "settled");
  assert.equal(view.tasks["task-1"]?.status, "ended");
  assert.deepEqual(taskResultValue(view, "task-result-1"), { summary: "done" });
  assert.throws(() => completeTurn(view, "turn-1"), /still owns open work/);

  apply(
    view,
    join(view, [
      {
        deliveryId: "task-result-1",
        parts: [{ kind: "text", text: JSON.stringify(taskResultValue(view, "task-result-1")) }],
      },
    ]),
  );
  apply(view, completeTurn(view, "turn-1"));

  assert.equal(view.deliveries["task-result-1"]?.outcome, "handled");
  assert.equal(view.turns["turn-1"]?.outcome, "completed");
});

test("structured Interaction responses are idempotent and fenced by subject revision", () => {
  const view = emptySessionView();
  applyFacts(view, [
    { data: {}, type: "session.started" },
    {
      data: { cause: { policy: "system" }, follows: null, turnId: "turn-1" },
      type: "turn.started",
    },
    {
      data: {
        interactionId: "question-1",
        request: { kind: "question", prompt: "Choose" },
        subject: { turnId: "turn-1" },
        subjectRevision: 3,
      },
      type: "interaction.opened",
    },
    {
      data: { deliveryId: "response-delivery", principal: { id: "user", type: "user" } },
      type: "delivery.admitted",
    },
  ]);

  const command = {
    deliveryId: "response-delivery",
    idempotencyKey: "click-1",
    interactionId: "question-1",
    responseId: "response-1",
    subjectRevision: 3,
    value: { data: { answers: { language: { answers: ["TypeScript"] } } } },
  } as const;
  const submitted = submitResponse(view, command);
  assert.ok(!("replayOf" in submitted));
  apply(view, submitted);
  assert.deepEqual(submitResponse(view, { ...command, responseId: "ignored" }), {
    replayOf: "response-1",
  });
  apply(view, settleResponse(view, "response-1", "accepted"));

  assert.equal(view.interactions["question-1"]?.outcome, "accepted");
  assert.deepEqual(view.interactions["question-1"]?.response, command.value);
  assert.throws(
    () => submitResponse(view, { ...command, responseId: "other", value: { text: "changed" } }),
    /idempotency key was reused/,
  );

  admitted(view, "stale-delivery");
  const stale = submitResponse(view, {
    deliveryId: "stale-delivery",
    idempotencyKey: "late",
    interactionId: "question-1",
    responseId: "response-stale",
    subjectRevision: 2,
    value: { text: "late" },
  });
  assert.ok(!("replayOf" in stale));
  apply(view, stale);
  apply(view, settleResponse(view, "response-stale", "accepted"));
  assert.equal(view.responses["response-stale"]?.outcome, "stale");
});

test("cancelling a Turn closes every owned execution entity exactly once", () => {
  const view = emptySessionView();
  applyFacts(view, [
    { data: {}, type: "session.started" },
    { data: { deliveryId: "delivery-1" }, type: "delivery.admitted" },
    {
      data: { cause: { deliveryId: "delivery-1" }, follows: null, turnId: "turn-1" },
      type: "turn.started",
    },
    {
      data: { deliveryId: "delivery-1", parts: [], turnId: "turn-1" },
      type: "delivery.consumed",
    },
    {
      data: { owner: { turnId: "turn-1" }, modelRunId: "run-1", settingsRevision: 1 },
      type: "model.requested",
    },
    { data: { attempt: 0, modelId: "model", modelRunId: "run-1" }, type: "model.started" },
    {
      data: {
        callId: "call-1",
        capability: { kind: "tool", name: "bash" },
        catalogRevision: "catalog-1",
        executionOwner: "runtime",
        input: { command: "echo safe" },
        inputDigest: canonicalDigest({ command: "echo safe" }),
        ordinal: 0,
        owner: { modelRunId: "run-1" },
      },
      type: "call.requested",
    },
    { data: { callId: "call-1", clearedBy: { policy: "workspace" } }, type: "call.started" },
    {
      data: {
        attemptId: "attempt-1",
        authorityDigest: "authority-1",
        callId: "call-1",
        ordinal: 1,
        policyRevision: "policy-1",
        sandboxProfile: "workspace",
        turnAttemptEpoch: 1,
        workspaceGeneration: "workspace-1",
      },
      type: "attempt.prepared",
    },
    { data: { attemptId: "attempt-1" }, type: "attempt.started" },
    {
      data: {
        attemptId: "attempt-1",
        callId: "call-1",
        effectClass: "write",
        effectId: "effect-1",
        inputDigest: "effect-input",
        operationId: "operation-1",
      },
      type: "effect.claimed",
    },
    {
      data: {
        interactionId: "interaction-1",
        request: { kind: "question", prompt: "Continue?" },
        subject: { callId: "call-1" },
        subjectRevision: 0,
      },
      type: "interaction.opened",
    },
  ]);

  apply(view, cancelTurn(view, "turn-1", "user-stopped"));

  assert.equal(view.effects["effect-1"]?.outcome, "unknown");
  assert.equal(view.attempts["attempt-1"]?.outcome, "interrupted");
  assert.equal(view.interactions["interaction-1"]?.outcome, "interrupted");
  assert.equal(view.calls["call-1"]?.outcome, "interrupted");
  assert.equal(view.modelRuns["run-1"]?.outcome, "interrupted");
  assert.equal(view.deliveries["delivery-1"]?.outcome, "handled");
  assert.equal(view.turns["turn-1"]?.outcome, "cancelled");
});

test("effect claims replay terminal work and reconcile an unknown outcome", () => {
  const view = emptySessionView();
  applyFacts(view, [
    { data: {}, type: "session.started" },
    {
      data: { cause: { policy: "system" }, follows: null, turnId: "turn-1" },
      type: "turn.started",
    },
    {
      data: {
        callId: "call-1",
        capability: { kind: "tool", name: "write_file" },
        catalogRevision: "catalog-1",
        executionOwner: "runtime",
        inputDigest: "call-input",
        ordinal: 0,
        owner: { turnId: "turn-1" },
      },
      type: "call.requested",
    },
    { data: { callId: "call-1", clearedBy: { policy: "workspace" } }, type: "call.started" },
    {
      data: {
        attemptId: "attempt-1",
        authorityDigest: "authority-1",
        callId: "call-1",
        ordinal: 1,
        policyRevision: "policy-1",
        sandboxProfile: "workspace",
        turnAttemptEpoch: 1,
        workspaceGeneration: "workspace-1",
      },
      type: "attempt.prepared",
    },
    { data: { attemptId: "attempt-1" }, type: "attempt.started" },
  ]);
  const input = {
    attemptId: "attempt-1",
    callId: "call-1",
    effectClass: "write" as const,
    effectId: "effect-1",
    effectInput: { content: "hello", path: "note.md" },
    operationId: "operation-1",
  };
  const claimed = claimEffect(view, input);
  assert.equal(claimed.type, "claimed");
  if (claimed.type !== "claimed") return;
  apply(view, claimed.transition);
  apply(view, settleEffect(view, "effect-1", "completed", { result: { bytes: 5 } }));

  assert.deepEqual(claimEffect(view, { ...input, effectId: "ignored" }), {
    effectId: "effect-1",
    error: undefined,
    outcome: "completed",
    result: { bytes: 5 },
    type: "replay",
  });
});

test("Permission Grants only derive from an accepted permission-grant Interaction", () => {
  const view = emptySessionView();
  const authority = { network: { enabled: true } };
  applyFacts(view, [
    { data: {}, type: "session.started" },
    {
      data: { cause: { policy: "system" }, follows: null, turnId: "turn-1" },
      type: "turn.started",
    },
    {
      data: {
        interactionId: "permission-1",
        permissionBinding: {
          authorityDigest: canonicalDigest(authority),
          policyRevision: "policy-1",
          scope: "turn",
        },
        request: { kind: "permission-grant", prompt: "Allow network for this Turn?" },
        subject: { turnId: "turn-1" },
        subjectRevision: 0,
      },
      type: "interaction.opened",
    },
  ]);
  admitted(view, "permission-delivery-1");
  const submitted = submitResponse(view, {
    deliveryId: "permission-delivery-1",
    idempotencyKey: "permission-key-1",
    interactionId: "permission-1",
    responseId: "permission-response-1",
    subjectRevision: 0,
    value: { optionId: "allow" },
  });
  assert.equal("replayOf" in submitted, false);
  if ("replayOf" in submitted) return;
  apply(view, submitted);
  apply(view, settleResponse(view, "permission-response-1", "accepted"));

  assert.throws(
    () =>
      grantPermission(view, {
        authority,
        grantId: "wrong-grant",
        policyRevision: "policy-1",
        scope: "session",
        sourceInteractionId: "permission-1",
      }),
    /exact accepted permission-grant Interaction/,
  );
  apply(
    view,
    grantPermission(view, {
      authority,
      grantId: "grant-1",
      policyRevision: "policy-1",
      scope: "turn",
      sourceInteractionId: "permission-1",
    }),
  );

  assert.equal(view.permissionGrants["grant-1"]?.status, "active");
  assert.equal(view.permissionGrants["grant-1"]?.authorityDigest, canonicalDigest(authority));
});

test("journal commits carry a stable outer id and canonical line digest", () => {
  const change = transition([{ data: {}, type: "session.started" }]);
  const first = toRuntimeSessionCommit(change, { at, commitId: "commit-1" });
  const retry = toRuntimeSessionCommit(change, { at, commitId: "commit-1" });
  assert.deepEqual(retry, first);
  assert.equal(first.digest, canonicalDigest(first.line));
});
