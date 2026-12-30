import assert from "node:assert/strict";
import test from "node:test";

import { canonicalDigest } from "#protocol/canonical.js";
import { emptySessionView, foldLine, type SessionView } from "#protocol/session-projection/index.js";
import { taskStatus } from "#protocol/session-projection/selectors.js";

import { SessionCommands } from "../../execution/session-commands.js";
import { replaySessionCommits } from "../../hosts/fenced/session-lines.js";
import { canonicalApprovalRequest, admitAndSettleResponse } from "../hitl/responses.js";
import type { commitOf } from "./commit.js";
import { toCommitLine, toRuntimeSessionCommit, transition, type Transition } from "./commit.js";
import { claimEffect, settleEffect } from "./effects.js";
import { completeTaskAssignment, startTask } from "./tasks.js";
import {
  admitAndReceive,
  admitTurnInput,
  cancelTurn,
  completeTurn,
  failTurn,
  receive,
  receiveTaskMessages,
  steer,
} from "./transitions.js";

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
      requestDigest: "request-digest",
      source: { channel: "chat" },
    },
    turnId: "turn-atomic",
  };
  const first = admitAndReceive(view, command);
  assert.ok(!("replayOf" in first));
  apply(view, first);
  assert.deepEqual(
    first.events.filter((fact) => fact.type === "session.title-set").map((fact) => fact.data),
    [{ text: "hello", turnId: command.turnId }],
  );
  assert.equal(view.session.status, "open");
  assert.equal(view.turns[command.turnId]?.status, "running");
  assert.equal(view.deliveries[command.delivery.deliveryId]?.turnId, command.turnId);
  assert.equal(view.deliveries[command.delivery.deliveryId]?.requestDigest, "request-digest");
  assert.deepEqual(admitAndReceive(view, command), { replayOf: command.turnId });
  apply(view, completeTurn(view, command.turnId));
  const next = admitAndReceive(view, {
    turnId: "next",
    delivery: { ...command.delivery, deliveryId: "second", parts: [{ kind: "text", text: "下一条" }] },
  });
  assert.ok(!("replayOf" in next));
  assert.equal(
    next.events.some((fact) => fact.type === "session.title-set"),
    false,
  );
});

test("history replacement uses the selected Turn as the default predecessor", () => {
  const view = emptySessionView();
  applyFacts(view, [
    { data: {}, type: "session.started" },
    { data: { cause: { policy: "system" }, follows: null, turnId: "old" }, type: "turn.started" },
    { data: { outcome: "completed", turnId: "old" }, type: "turn.settled" },
    { data: { cause: { policy: "system" }, follows: "old", turnId: "target" }, type: "turn.started" },
    { data: { outcome: "completed", turnId: "target" }, type: "turn.settled" },
  ]);
  apply(view, SessionCommands.selectHistory(view, "select", "old"));
  const change = admitAndReceive(view, {
    turnId: "replacement",
    delivery: { deliveryId: "replacement-delivery", parts: [], principal: { id: "user", type: "user" } },
  });
  assert.ok(!("replayOf" in change));
  apply(view, change);
  assert.equal(view.turns.replacement?.follows, "old");
  assert.equal(view.selection, undefined);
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
        request: canonicalApprovalRequest("Allow?"),
        audience: { principals: [{ id: "user", type: "user" }] },
        subject: { turnId: "turn-response" },
        subjectRevision: 1,
      },
      type: "interaction.opened",
    },
  ]);
  const command = {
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
    value: { optionId: "accept" },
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
  const followUp = admitTurnInput(view, {
    turnId: "turn-1",
    deliveryId: "delivery-2",
    mode: "follow-up",
    principal: { id: "user", type: "user" },
    parts: [
      { kind: "text", text: "also inspect this" },
      { kind: "file", mediaType: "text/plain", ref: "file-1" },
    ],
  });
  assert.ok(!("replayOf" in followUp));
  apply(view, followUp);
  apply(view, steer(view, { turnId: "turn-1", callIds: [], interactionIds: [], deliveryIds: ["delivery-2"] }));

  assert.equal(view.session.turnCount, 1);
  assert.equal(view.deliveries["delivery-1"]?.turnId, "turn-1");
  assert.equal(view.deliveries["delivery-2"]?.turnId, "turn-1");
  assert.deepEqual(view.deliveries["delivery-2"]?.parts, [
    { kind: "text", text: "also inspect this" },
    { kind: "file", mediaType: "text/plain", ref: "file-1" },
  ]);
});

function spawnedAgent() {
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
      },
    }),
  );

  return view;
}

test("a recorded assignment outcome replays intact while new unsuccessful assignments end their actor", () => {
  for (const result of [
    { outcome: "cancelled", reason: "turn-cancelled" },
    { outcome: "failed", error: { code: "CHILD_FAILED", message: "child failed" } },
  ] as const) {
    const view = spawnedAgent();
    const commit = toRuntimeSessionCommit(transition([{ type: "task.idled", data: { taskId: "task-1", ...result } }]), {
      at,
      commitId: "assignment",
    });
    const restored = replaySessionCommits(
      "parent",
      view,
      [{ position: view.position, digest: commit.digest, line_json: commit.line }],
      view.position + 1,
    );
    assert.equal(restored.tasks["task-1"]?.outcome, result.outcome);
    assert.equal(taskStatus(restored.tasks["task-1"]!), "ended");
    const change = completeTaskAssignment(view, { taskId: "task-1", deliveryId: "result-1", result });
    assert.deepEqual(change.events[0], { type: "task.ended", data: { taskId: "task-1", ...result } });
  }
});

test("a spawned agent remains persistent but prevents normal parent completion until its assignment idles", () => {
  const view = spawnedAgent();
  assert.equal(view.calls["call-1"]?.status, "settled");
  assert.equal(view.calls["call-1"]?.taskId, "task-1");
  assert.equal(view.tasks["task-1"]?.status, "running");
  assert.equal(view.childSessions["child-session-1"]?.deliveries?.[0]?.deliveryId, "child-delivery-1");
  assert.throws(() => completeTurn(view, "turn-1"), /running delegated tasks/);

  apply(
    view,
    completeTaskAssignment(view, {
      deliveryId: "task-result-1",
      result: { outcome: "completed", output: { summary: "done" } },
      taskId: "task-1",
    }),
  );

  assert.equal(view.calls["call-1"]?.status, "settled");
  assert.equal(view.tasks["task-1"]?.status, "idle");
  assert.equal(view.deliveries["task-result-1"], undefined);
  apply(view, completeTurn(view, "turn-1"));
  assert.equal(view.turns["turn-1"]?.outcome, "completed");
});

test("a provider failure closes the Turn but preserves its spawned agent actor", () => {
  const view = emptySessionView();
  applyFacts(view, [
    { data: {}, type: "session.started" },
    { data: { cause: { policy: "system" }, follows: null, turnId: "turn-1" }, type: "turn.started" },
    {
      data: { owner: { turnId: "turn-1" }, modelRunId: "run-1", settingsRevision: 1 },
      type: "model.requested",
    },
    { data: { attempt: 0, modelId: "model", modelRunId: "run-1" }, type: "model.started" },
    {
      data: {
        callId: "spawn-call",
        capability: { kind: "agent", name: "spawn_agent" },
        catalogRevision: "catalog-1",
        executionOwner: "runtime",
        input: { message: "keep working" },
        inputDigest: canonicalDigest({ message: "keep working" }),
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
      callId: "spawn-call",
      taskId: "agent-task",
      kind: "agent",
      name: "worker",
      child: { deliveryId: "assignment", name: "worker", sessionId: "child-session" },
    }),
  );

  apply(view, failTurn(view, "turn-1", { code: "PROVIDER_FAILED", message: "stream interrupted" }));

  assert.equal(view.turns["turn-1"]?.outcome, "failed");
  assert.equal(view.tasks["agent-task"]?.status, "running");
  assert.equal(view.childSessions["child-session"]?.sessionId, "child-session");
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
        audience: { principals: [{ type: "user", id: "user" }] },
        interactionId: "question-1",
        request: { kind: "question", prompt: "Choose" },
        subject: { turnId: "turn-1" },
        subjectRevision: 3,
      },
      type: "interaction.opened",
    },
  ]);

  const command = {
    deliveryId: "response-delivery",
    delivery: { deliveryId: "response-delivery", principal: { id: "user", type: "user" } },
    idempotencyKey: "click-1",
    interactionId: "question-1",
    responseId: "response-1",
    subjectRevision: 3,
    value: { data: { answers: { language: { answers: ["TypeScript"] } } } },
  } as const;
  const submitted = admitAndSettleResponse(view, command);
  assert.ok(!("replayOf" in submitted));
  apply(view, submitted);
  assert.deepEqual(admitAndSettleResponse(view, { ...command, responseId: "ignored" }), {
    replayOf: "response-1",
  });

  assert.equal(view.interactions["question-1"]?.outcome, "accepted");
  assert.deepEqual(view.responses["response-1"]?.value, command.value);
  assert.throws(
    () => admitAndSettleResponse(view, { ...command, responseId: "other", value: { text: "changed" } }),
    /idempotency key was reused/,
  );

  const stale = admitAndSettleResponse(view, {
    deliveryId: "stale-delivery",
    delivery: { deliveryId: "stale-delivery", principal: { id: "user", type: "user" } },
    idempotencyKey: "late",
    interactionId: "question-1",
    responseId: "response-stale",
    subjectRevision: 2,
    value: { text: "late" },
  });
  assert.ok(!("replayOf" in stale));
  apply(view, stale);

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
        actionDigest: "action-1",
        attemptId: "attempt-1",
        authorityDigest: "authority-1",
        callId: "call-1",
        ordinal: 1,
        policyRevision: "policy-1",
        sandboxProfile: "workspace",
        turnAttemptEpoch: 1,
        workspaceGeneration: "workspace-1",
        plan: {
          version: "execution-plan-v4",
          executionContractRevision: "execution-contract-v1",
          sessionId: "session-1",
          turnId: "turn-1",
          modelRunId: "run-1",
          authorizationMode: "ask-for-approval",
          environment: { id: "test" },
          callId: "call-1",
          tool: { name: "bash", catalogRevision: "catalog-1" },
          inputDigest: canonicalDigest({ command: "echo safe" }),
          action: { command: "echo safe" },
          actionDigest: "action-1",
          authority: { command: "echo safe" },
          authorityDigest: "authority-1",
          policyRevision: "policy-1",
          sandboxProfile: "workspace",
          workspaceGeneration: "workspace-1",
          hostCapabilityDigest: "capability-1",
          effectClass: "write",
          operationId: "operation-1",
        },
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
        actionDigest: "action-1",
        attemptId: "attempt-1",
        authorityDigest: "authority-1",
        callId: "call-1",
        ordinal: 1,
        policyRevision: "policy-1",
        sandboxProfile: "workspace",
        turnAttemptEpoch: 1,
        workspaceGeneration: "workspace-1",
        plan: {
          version: "execution-plan-v4",
          executionContractRevision: "execution-contract-v1",
          sessionId: "session-1",
          turnId: "turn-1",
          modelRunId: null,
          authorizationMode: "ask-for-approval",
          environment: { id: "test" },
          callId: "call-1",
          tool: { name: "write_file", catalogRevision: "catalog-1" },
          inputDigest: "call-input",
          action: { content: "hello", path: "note.md" },
          actionDigest: "action-1",
          authority: { path: "note.md" },
          authorityDigest: "authority-1",
          policyRevision: "policy-1",
          sandboxProfile: "workspace",
          workspaceGeneration: "workspace-1",
          hostCapabilityDigest: "capability-1",
          effectClass: "write",
          operationId: "operation-1",
        },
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

test("journal commits carry a stable outer id and canonical line digest", () => {
  const change = transition([{ data: {}, type: "session.started" }]);
  const first = toRuntimeSessionCommit(change, { at, commitId: "commit-1" });
  const retry = toRuntimeSessionCommit(change, { at, commitId: "commit-1" });
  assert.deepEqual(retry, first);
  assert.equal(first.digest, canonicalDigest(first.line));
});
