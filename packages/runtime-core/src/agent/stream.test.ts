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
  assert.deepEqual(
    projectDelegatedTaskStreamFrame("child", null, () => assert.fail("storage is not ready")),
    {
      childSessionId: "child",
      cursor: 0,
      status: "working",
      messages: [],
      interactionBindings: [],
    },
  );
});

test("child frames follow the latest assignment even if it fails before creating a Turn", () => {
  const child = emptySessionView();
  Object.assign(child.session, {
    status: "open",
    parent: { sessionId: "parent", callId: "spawn" },
    latestTurnId: "turn",
  });
  const assignment = {
    deliveryId: "initial",
    principal: { type: "agent", id: "parent" },
    source: { channel: "delegation" },
    status: "settled",
    turnId: "turn",
    introducedAt: 0,
    introducedIndex: 1,
    parts: [{ kind: "text", text: "private assignment instructions" }],
    history: [
      { id: "question", role: "user", parts: [{ type: "text", text: "parent's question" }] },
      { id: "answer", role: "assistant", parts: [{ type: "text", text: "parent's answer" }] },
    ],
  };
  Object.assign(child.deliveries, { initial: assignment });
  const turn = {
    turnId: "turn",
    cause: { deliveryId: "initial" },
    follows: null,
    introducedAt: 1,
    introducedIndex: 0,
    startedAt: "2026-12-10T00:00:00.000Z",
  };
  const project = () =>
    projectDelegatedTaskStreamFrame("child", { sessionId: "child", position: 4, view: child }, () => "provider");

  for (const outcome of ["completed", "failed", "cancelled"] as const) {
    Object.assign(child.turns, { turn: { ...turn, status: "settled", outcome } });
    const frame = project();
    assert.equal(frame.status, outcome);
    assert.deepEqual(
      frame.messages.map((message) => message.id),
      ["turn"],
    );
  }

  const followup = {
    ...assignment,
    deliveryId: "followup",
    status: "admitted",
    turnId: undefined,
    introducedAt: 3,
    source: { agentMessage: { sender: "parent", taskName: "worker", taskId: "task", callId: "resume" } },
  };
  Object.assign(child.deliveries, { followup });
  assert.equal(project().status, "working");
  Object.assign(followup, { status: "settled", outcome: "failed" });
  assert.equal(project().status, "failed");

  Object.assign(child.deliveries, {
    next: { ...followup, deliveryId: "next", introducedAt: 4, turnId: "next", status: "consumed", outcome: undefined },
  });
  Object.assign(child.session, { latestTurnId: "next" });
  Object.assign(child.turns, {
    next: { ...turn, turnId: "next", cause: { deliveryId: "next" }, follows: "turn", status: "running" },
  });
  assert.equal(project().status, "working");
  Object.assign(child.session, { status: "ended" });
  assert.equal(project().status, "ended");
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

  const frame = projectDelegatedTaskStreamFrame(
    "child-b",
    { sessionId: "child-b", position: 4, view: child },
    () => "provider",
  );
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
