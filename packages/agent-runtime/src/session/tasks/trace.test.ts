import assert from "node:assert/strict";
import test from "node:test";

import { emptySessionView } from "../../protocol/session-projection/fold.js";
import { canonicalApprovalRequest } from "../machine/responses.js";
import { readDelegatedTaskTrace } from "./trace.js";

const startedAt = "2026-12-09T00:00:00.000Z";

function addTask(parent: ReturnType<typeof emptySessionView>, taskId: string, name: string, childSessionId: string) {
  Object.assign(parent.tasks, {
    [taskId]: {
      taskId,
      startedBy: { callId: `spawn-${taskId}` },
      kind: "agent",
      name,
      status: "running",
      introducedAt: 1,
      introducedIndex: 0,
      startedAt,
    },
  });
  Object.assign(parent.childSessions, {
    [childSessionId]: {
      sessionId: childSessionId,
      owner: { taskId },
      name,
      introducedAt: 1,
      introducedIndex: 1,
      startedAt,
    },
  });
}

function approvalView(callId: string, toolName: string) {
  const view = emptySessionView();
  Object.assign(view.session, { status: "open", latestTurnId: "turn", turnCount: 1, startedAt });
  Object.assign(view.turns, {
    turn: {
      turnId: "turn",
      cause: { policy: "test" },
      follows: null,
      status: "running",
      introducedAt: 1,
      introducedIndex: 0,
      startedAt,
    },
  });
  Object.assign(view.calls, {
    [callId]: {
      callId,
      owner: { turnId: "turn" },
      capability: { kind: "tool", name: toolName },
      input: { command: "touch approved" },
      inputDigest: "input",
      catalogRevision: "catalog",
      executionOwner: "runtime",
      ordinal: 0,
      status: "requested",
      introducedAt: 2,
      introducedIndex: 0,
      startedAt,
    },
  });
  Object.assign(view.interactions, {
    approval: {
      interactionId: "approval",
      subject: { callId },
      subjectRevision: 3,
      request: canonicalApprovalRequest("Allow command"),
      status: "open",
      introducedAt: 3,
      introducedIndex: 0,
      startedAt,
    },
  });
  return view;
}

test("delegated traces recursively expose exact child approval ownership", async () => {
  const root = emptySessionView();
  addTask(root, "task", "worker", "child");
  const child = approvalView("child-call", "bash");
  addTask(child, "nested-task", "reviewer", "grandchild");
  const grandchild = approvalView("nested-call", "apply_patch");
  const sessions = new Map([
    ["child", child],
    ["grandchild", grandchild],
  ]);

  const trace = await readDelegatedTaskTrace(root, "task", async (id) => sessions.get(id) ?? null);

  assert.deepEqual(
    trace?.tools.map(({ id, agent, interaction }) => ({ id, agent, sourceSessionId: interaction?.sourceSessionId })),
    [
      { id: "child-call", agent: "worker", sourceSessionId: "child" },
      { id: "nested-call", agent: "reviewer", sourceSessionId: "grandchild" },
    ],
  );
  assert.equal(trace?.tools[0]?.interaction?.approvalOptions?.acceptOptionId, "accept");
  assert.equal(trace?.tools[1]?.interaction?.idempotencyKey.length, 64);
});
