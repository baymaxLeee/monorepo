import assert from "node:assert/strict";
import test from "node:test";

import { emptySessionView } from "../../protocol/session-projection/fold.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { LENGTH_CONTINUATION_PROMPT, MAX_LENGTH_CONTINUATIONS, decideSessionAction } from "./decision.js";

const at = "2026-12-03T00:00:00.000Z";

function activeView(): SessionView {
  const view = emptySessionView();
  Object.assign(view.session, {
    latestTurnId: "turn-1",
    startedAt: at,
    status: "open",
    turnCount: 1,
  });
  Object.assign(view.turns, {
    "turn-1": {
      cause: { policy: "test" },
      follows: null,
      introducedAt: 0,
      introducedIndex: 0,
      startedAt: at,
      status: "running",
      turnId: "turn-1",
    },
  });
  return view;
}

function settledModelRun(
  ordinal: number,
  options: { readonly finishReason?: string; readonly outcome?: "completed" | "failed" } = {},
) {
  return {
    finishReason: options.finishReason,
    introducedAt: ordinal + 1,
    introducedIndex: 0,
    modelRunId: `run-${ordinal}`,
    ordinal,
    outcome: options.outcome ?? "completed",
    owner: { turnId: "turn-1" as const },
    settingsRevision: 1,
    startedAt: at,
    status: "settled" as const,
  };
}

test("a failed ModelRun fails the Turn instead of completing it", () => {
  const view = activeView();
  Object.assign(view.modelRuns, { "run-0": settledModelRun(0, { outcome: "failed" }) });

  assert.deepEqual(decideSessionAction(view), {
    error: {
      code: "MODEL_RUN_FAILED",
      message: "ModelRun run-0 ended with failed",
    },
    turnId: "turn-1",
    type: "fail-turn",
  });
});

test("a running delegated agent holds its spawning Turn until the result is consumed", () => {
  const view = activeView();
  Object.assign(view.modelRuns, {
    "run-0": settledModelRun(0),
    "run-1": settledModelRun(1),
  });
  Object.assign(view.calls, {
    "spawn-1": {
      callId: "spawn-1",
      capability: { kind: "agent", name: "spawn_agent" },
      catalogRevision: "catalog-1",
      executionOwner: "runtime",
      inputDigest: "input-1",
      introducedAt: 2,
      introducedIndex: 0,
      ordinal: 0,
      outcome: "completed",
      owner: { modelRunId: "run-0" },
      startedAt: at,
      status: "settled",
      taskId: "task-1",
    },
  });
  Object.assign(view.tasks, {
    "task-1": {
      introducedAt: 3,
      introducedIndex: 0,
      kind: "agent",
      name: "reviewer",
      startedAt: at,
      startedBy: { callId: "spawn-1" },
      status: "running",
      taskId: "task-1",
    },
  });

  assert.deepEqual(decideSessionAction(view), { turnId: "turn-1", type: "wait-tasks", taskIds: ["task-1"] });
  Object.assign(view.tasks["task-1"]!, { status: "idle" });
  Object.assign(view.deliveries, {
    result: {
      deliveryId: "result",
      source: { agentMessage: { taskId: "task-1", taskName: "reviewer", sender: "child", callId: "send-result" } },
      status: "admitted",
      introducedAt: 5,
      introducedIndex: 0,
      startedAt: at,
    },
  });
  assert.deepEqual(decideSessionAction(view), {
    turnId: "turn-1",
    type: "receive-task-messages",
    deliveryIds: ["result"],
  });
  Object.assign(view.deliveries.result!, { status: "consumed", turnId: "turn-1", consumedAt: 6 });
  assert.deepEqual(decideSessionAction(view), { turnId: "turn-1", type: "invoke-model", stepNumber: 2 });
  Object.assign(view.modelRuns, { "run-2": { ...settledModelRun(2), introducedAt: 7 } });
  assert.deepEqual(decideSessionAction(view), { turnId: "turn-1", type: "complete-turn" });
});

test("steering preempts blocked Calls and Interactions", () => {
  const view = activeView();
  Object.assign(view.calls, {
    "call-1": {
      callId: "call-1",
      capability: { kind: "tool", name: "bash" },
      catalogRevision: "catalog-1",
      executionOwner: "runtime",
      inputDigest: "input-1",
      introducedAt: 1,
      introducedIndex: 0,
      ordinal: 0,
      owner: { turnId: "turn-1" },
      startedAt: at,
      status: "running",
    },
  });
  Object.assign(view.interactions, {
    "approval-1": {
      interactionId: "approval-1",
      introducedAt: 2,
      introducedIndex: 0,
      request: { kind: "approval", prompt: "Allow?" },
      startedAt: at,
      status: "open",
      subject: { callId: "call-1" },
      subjectRevision: 0,
    },
  });
  Object.assign(view.deliveries, {
    steer: {
      deliveryId: "steer",
      introducedAt: 3,
      introducedIndex: 0,
      source: { turnInput: "follow-up", targetTurnId: "turn-1" },
      startedAt: at,
      status: "admitted",
    },
  });

  Object.assign(view.deliveries.steer!, { source: { taskId: "task", callId: "spawn" } });
  assert.equal(decideSessionAction(view).type, "wait-interaction");
  Object.assign(view.deliveries.steer!, { source: { turnInput: "follow-up", targetTurnId: "turn-1" } });
  assert.deepEqual(decideSessionAction(view), {
    callIds: ["call-1"],
    deliveryIds: ["steer"],
    interactionIds: ["approval-1"],
    turnId: "turn-1",
    type: "apply-steering",
  });
});

test("length termination permits exactly three continuation ModelRuns", () => {
  for (let completedContinuations = 0; completedContinuations <= MAX_LENGTH_CONTINUATIONS; completedContinuations++) {
    const view = activeView();
    for (let ordinal = 0; ordinal <= completedContinuations; ordinal++) {
      Object.assign(view.modelRuns, {
        [`run-${ordinal}`]: {
          ...settledModelRun(ordinal, { finishReason: "length" }),
          ...(ordinal > 0 ? { continuation: { reason: "length", ordinal } } : {}),
        },
      });
    }

    const action = decideSessionAction(view);
    if (completedContinuations < MAX_LENGTH_CONTINUATIONS) {
      assert.deepEqual(action, {
        continuation: completedContinuations + 1,
        prompt: LENGTH_CONTINUATION_PROMPT,
        stepNumber: completedContinuations + 1,
        turnId: "turn-1",
        type: "continue-model",
      });
    } else {
      assert.deepEqual(action, { turnId: "turn-1", type: "complete-turn" });
    }
  }
});

test("an uncertain Effect is reconciled before steering or new work", () => {
  const view = activeView();
  Object.assign(view.calls, {
    "call-1": {
      callId: "call-1",
      capability: { kind: "tool", name: "bash" },
      catalogRevision: "catalog-1",
      executionOwner: "runtime",
      inputDigest: "input-1",
      introducedAt: 1,
      introducedIndex: 0,
      ordinal: 0,
      owner: { turnId: "turn-1" },
      startedAt: at,
      status: "running",
    },
  });
  Object.assign(view.effects, {
    "effect-1": {
      attemptId: "attempt-1",
      callId: "call-1",
      effectClass: "write",
      effectId: "effect-1",
      inputDigest: "effect-input-1",
      introducedAt: 2,
      introducedIndex: 0,
      operationId: "operation-1",
      hostCapabilityDigest: "capability-1",
      hostExecutionId: "host-execution-1",
      hostIncarnation: "host-1",
      dispatchedAt: at,
      dispatchedIndex: 0,
      dispatchedPosition: 3,
      startedAt: at,
      status: "dispatched",
    },
  });
  Object.assign(view.deliveries, {
    steer: {
      deliveryId: "steer",
      introducedAt: 3,
      introducedIndex: 0,
      source: { turnInput: "follow-up", targetTurnId: "turn-1" },
      startedAt: at,
      status: "admitted",
    },
  });

  assert.deepEqual(decideSessionAction(view), {
    callId: "call-1",
    effectId: "effect-1",
    turnId: "turn-1",
    type: "reconcile-effect",
  });
});

test("an interrupted ModelRun resumes before newly admitted task mail changes history", () => {
  const view = activeView();
  Object.assign(view.modelRuns, {
    "run-0": {
      attempt: 0,
      introducedAt: 1,
      introducedIndex: 0,
      modelId: "model",
      modelRunId: "run-0",
      ordinal: 0,
      owner: { turnId: "turn-1" },
      settingsRevision: 1,
      startedAt: at,
      status: "running",
    },
  });
  Object.assign(view.deliveries, {
    result: {
      deliveryId: "result",
      introducedAt: 2,
      introducedIndex: 0,
      source: { agentMessage: { taskId: "task-1", taskName: "reviewer", sender: "child", callId: "send-result" } },
      startedAt: at,
      status: "admitted",
    },
  });

  assert.deepEqual(decideSessionAction(view), {
    attempt: 1,
    modelRunId: "run-0",
    turnId: "turn-1",
    type: "resume-model",
  });
});

test("ordinary agent mail joins an active Turn at the next safe boundary", () => {
  const view = activeView();
  Object.assign(view.deliveries, {
    message: {
      deliveryId: "message",
      introducedAt: 2,
      introducedIndex: 0,
      source: {
        agentMessage: {
          callId: "send-call",
          sender: "parent",
          taskId: "task",
          taskName: "worker",
        },
      },
      startedAt: at,
      status: "admitted",
    },
  });
  assert.deepEqual(decideSessionAction(view), {
    type: "receive-task-messages",
    turnId: "turn-1",
    deliveryIds: ["message"],
  });
});

test("a claimed Effect is reconciled instead of parking forever after owner loss", () => {
  const view = activeView();
  Object.assign(view.calls, {
    "call-1": {
      callId: "call-1",
      capability: { kind: "tool", name: "bash" },
      catalogRevision: "catalog-1",
      executionOwner: "runtime",
      inputDigest: "input-1",
      introducedAt: 1,
      introducedIndex: 0,
      ordinal: 0,
      owner: { turnId: "turn-1" },
      startedAt: at,
      status: "running",
    },
  });
  Object.assign(view.effects, {
    "effect-1": {
      attemptId: "attempt-1",
      callId: "call-1",
      effectClass: "write",
      effectId: "effect-1",
      inputDigest: "effect-input-1",
      introducedAt: 2,
      introducedIndex: 0,
      operationId: "operation-1",
      startedAt: at,
      status: "claimed",
    },
  });

  assert.deepEqual(decideSessionAction(view), {
    callId: "call-1",
    effectId: "effect-1",
    turnId: "turn-1",
    type: "reconcile-effect",
  });
});
