import assert from "node:assert/strict";
import test from "node:test";

import { canonicalApprovalRequest } from "../harness/hitl/responses.js";
import { emptySessionView } from "../protocol/session-projection/fold.js";
import { delegatedTaskChildSessionId, projectDelegatedTaskStreamFrame } from "./stream.js";

test("delegated task stream authorization resolves only the exact parent Task", () => {
  const parent = emptySessionView();
  Object.assign(parent.tasks, {
    task: {
      taskId: "task",
      startedBy: { callId: "spawn" },
      kind: "agent",
      name: "worker",
      status: "running",
      introducedAt: 1,
      introducedIndex: 0,
      startedAt: "2026-12-10T00:00:00.000Z",
    },
  });
  Object.assign(parent.childSessions, {
    child: {
      sessionId: "child",
      owner: { taskId: "task" },
      name: "worker",
      introducedAt: 1,
      introducedIndex: 1,
      startedAt: "2026-12-10T00:00:00.000Z",
    },
  });

  assert.equal(delegatedTaskChildSessionId(parent, "task"), "child");
  assert.equal(delegatedTaskChildSessionId(parent, "other"), null);
});

test("an admitted child can be observed at cursor zero before its storage exists", () => {
  assert.deepEqual(projectDelegatedTaskStreamFrame("child", null), {
    childSessionId: "child",
    cursor: 0,
    status: "working",
    messages: [],
    interactionBindings: [],
  });
});

test("child frames project the latest settled Turn outcome without a ModelRun", () => {
  const child = emptySessionView();
  Object.assign(child.session, { status: "open", latestTurnId: "turn" });
  const turn = {
    turnId: "turn",
    cause: { policy: "test" },
    follows: null,
    introducedAt: 1,
    introducedIndex: 0,
    startedAt: "2026-12-10T00:00:00.000Z",
  };
  const project = () => projectDelegatedTaskStreamFrame("child", { sessionId: "child", position: 4, view: child });

  for (const outcome of ["completed", "failed", "cancelled"] as const) {
    Object.assign(child.turns, { turn: { ...turn, status: "settled", outcome } });
    const frame = project();
    assert.equal(frame.status, "idle");
    assert.equal(frame.latestTurnOutcome, outcome);
  }

  Object.assign(child.session, { latestTurnId: "next" });
  Object.assign(child.turns, { next: { ...turn, turnId: "next", follows: "turn", status: "running" } });
  assert.equal(project().status, "working");
  assert.equal(project().latestTurnOutcome, undefined);
});

test("child frames keep sibling-local Interaction identity and official UIMessage parts", () => {
  const child = emptySessionView();
  Object.assign(child.session, {
    status: "open",
    latestTurnId: "turn",
    turnCount: 1,
    startedAt: "2026-12-10T00:00:00.000Z",
  });
  Object.assign(child.turns, {
    turn: {
      turnId: "turn",
      cause: { policy: "test" },
      follows: null,
      status: "running",
      introducedAt: 1,
      introducedIndex: 0,
      startedAt: "2026-12-10T00:00:00.000Z",
    },
  });
  Object.assign(child.calls, {
    call: {
      callId: "call",
      owner: { turnId: "turn" },
      capability: { kind: "tool", name: "bash" },
      input: { command: "pwd" },
      inputDigest: "input",
      catalogRevision: "catalog",
      executionOwner: "runtime",
      ordinal: 0,
      status: "requested",
      introducedAt: 2,
      introducedIndex: 0,
      startedAt: "2026-12-10T00:00:01.000Z",
    },
  });
  Object.assign(child.interactions, {
    approval: {
      interactionId: "approval",
      subject: { callId: "call" },
      subjectRevision: 1,
      request: canonicalApprovalRequest("Allow?"),
      status: "open",
      introducedAt: 3,
      introducedIndex: 0,
      startedAt: "2026-12-10T00:00:02.000Z",
    },
  });

  const frame = projectDelegatedTaskStreamFrame("child-b", { sessionId: "child-b", position: 4, view: child });
  assert.equal(frame.cursor, 4);
  assert.equal(frame.status, "working");
  assert.equal(
    frame.messages.at(-1)?.parts.some((part) => part.type === "tool-bash"),
    true,
  );
  assert.partialDeepStrictEqual(frame.interactionBindings[0], {
    sourceSessionId: "child-b",
    interactionId: "approval",
    assistantMessageId: "turn",
    toolCallId: "call",
  });
});
