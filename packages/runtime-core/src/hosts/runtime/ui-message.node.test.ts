import assert from "node:assert/strict";
import test from "node:test";

import { projectSessionModelMessages } from "../../harness/messages.js";
import { fact, toRuntimeSessionCommit, transition } from "../../harness/session-machine/commit.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import { emptySessionView, foldLine } from "../../protocol/session-projection/index.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { ActiveStreamProjection } from "./active-stream.js";
import { committedSessionChunks, SessionUIStream } from "./ui-message-stream.js";
import { projectSessionInteractionBindings, projectSessionUIMessages } from "./ui-message.js";

const at = "2026-12-02T00:00:00.000Z";

void test("a live or reattached Turn reports the journal start and only settles duration at the end", () => {
  const view = emptySessionView();
  apply(view, [
    fact("session.started", {}),
    fact("turn.started", { turnId: "turn", cause: { policy: "test" }, follows: null }),
  ]);
  const active = new ActiveStreamProjection();
  const stream = new SessionUIStream({
    sessionId: "session",
    turnId: "turn",
    initialModel: { providerId: "provider", model: "model" },
    keepOpenWhileWaiting: true,
    write: (chunk) => active.apply(chunk),
  });
  stream.attach({ sessionId: "session", position: view.position, view }, "turn");
  stream.finish("waiting");
  const start = active.snapshot()[0];
  assert.ok(start?.type === "start");
  assert.partialDeepStrictEqual(start.messageMetadata, { startedAt: at, status: "streaming" });
  assert.ok(start.messageMetadata && typeof start.messageMetadata === "object");
  assert.ok(!("durationMs" in start.messageMetadata) && !("completedAt" in start.messageMetadata));
  const end = "2026-12-02T00:01:05.000Z";
  const commit = toRuntimeSessionCommit(transition([fact("turn.settled", { turnId: "turn", outcome: "completed" })]), {
    at: end,
    commitId: "done",
  });
  foldLine(view, commit.line, view.position);
  stream.deliver(commit.line, view);
  stream.finish("completed");
  const finish = active.snapshot().at(-1);
  assert.ok(finish?.type === "finish");
  assert.partialDeepStrictEqual(finish.messageMetadata, { startedAt: at, durationMs: 65000, completedAt: end });
});

function apply(view: SessionView, facts: Parameters<typeof transition>[0]) {
  const commit = toRuntimeSessionCommit(transition(facts), { at, commitId: String(view.position) });
  foldLine(view, commit.line, view.position);
  return [...committedSessionChunks(commit.line, view, "session", "turn")];
}

void test("the title event yields a transient live notification and a durable Session field", () => {
  const view = emptySessionView();
  const frames = apply(view, [
    fact("session.started", {}),
    fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
    fact("session.title-set", { text: "工具测试", turnId: "turn" }),
  ]);
  const stream = new ActiveStreamProjection();
  for (const frame of frames) stream.apply(frame);
  assert.deepEqual(stream.snapshot(), []);
  assert.equal(view.session.title?.text, "工具测试");
  assert.deepEqual(frames, [{ type: "data-conversation-title", transient: true, data: { title: "工具测试" } }]);
  assert.deepEqual(projectSessionUIMessages(view)[0]?.parts, []);
});

void test("task deliveries reach the model without generating a user message or a steering frame", async () => {
  const view = emptySessionView();
  apply(view, [fact("session.started", {})]);
  const taskDelivery = (id: string) =>
    fact("delivery.admitted", {
      deliveryId: id,
      source: { taskId: "child", callId: "spawn" },
    });
  const consume = (id: string) =>
    fact("delivery.consumed", {
      deliveryId: id,
      parts: [{ kind: "text", text: id }],
      turnId: "turn",
    });
  const frames = apply(view, [
    taskDelivery("queued-result"),
    fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
    consume("queued-result"),
    taskDelivery("later-result"),
    consume("later-result"),
  ]);
  assert.deepEqual(
    frames.filter((frame) => frame.type === "steering-message"),
    [],
  );
  assert.deepEqual(projectSessionUIMessages(view), [{ id: "turn", role: "assistant", parts: [] }]);
  const messages = await projectSessionModelMessages(view);
  assert.deepEqual(
    messages.map(({ content }) => content),
    ["queued-result", "later-result"].map((text) => [{ type: "text", text }]),
  );
});

void test("child send_message is model-visible without rendering in the parent transcript", async () => {
  const view = emptySessionView();
  apply(view, [
    fact("session.started", {}),
    fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
  ]);
  const frames = apply(view, [
    fact("delivery.admitted", {
      deliveryId: "agent-message_child_call",
      source: {
        agentMessage: { callId: "call", sender: "child", taskId: "task", taskName: "review" },
      },
      parts: [{ kind: "text", text: "  const lease = owner;\n" }],
    }),
    fact("delivery.consumed", {
      deliveryId: "agent-message_child_call",
      parts: [{ kind: "text", text: "  const lease = owner;\n" }],
      turnId: "turn",
    }),
  ]);

  assert.deepEqual(frames, []);
  assert.deepEqual(projectSessionUIMessages(view), [{ id: "turn", role: "assistant", parts: [] }]);
  assert.deepEqual(await projectSessionModelMessages(view), [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: '<agent_message task_id="task" task_name="review" sender="child">\n  const lease = owner;\n\n</agent_message>',
        },
      ],
    },
  ]);
});

void test("parent send_message renders in the child transcript and retains model provenance", async () => {
  const view = emptySessionView();
  apply(view, [
    fact("session.started", {}),
    fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
  ]);
  const frames = apply(view, [
    fact("delivery.admitted", {
      deliveryId: "agent-message_parent_call",
      source: {
        agentMessage: { callId: "call", sender: "parent", taskId: "task", taskName: "review" },
      },
      parts: [{ kind: "text", text: "Use the three-year budget." }],
    }),
    fact("delivery.consumed", {
      deliveryId: "agent-message_parent_call",
      parts: [{ kind: "text", text: "Use the three-year budget." }],
      turnId: "turn",
    }),
  ]);
  const visible = {
    type: "steering-message" as const,
    id: "agent-message-parent:agent-message_parent_call",
    parts: [{ type: "text" as const, text: "Use the three-year budget." }],
  };
  assert.deepEqual(frames, [visible]);
  assert.deepEqual(projectSessionUIMessages(view), [{ id: "turn", role: "assistant", parts: [visible] }]);
  assert.deepEqual(await projectSessionModelMessages(view), [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: '<agent_message task_id="task" task_name="review" sender="parent">\nUse the three-year budget.\n</agent_message>',
        },
      ],
    },
  ]);
});

void test("parent followup_task opens a new child Turn as one user message", async () => {
  const view = emptySessionView();
  apply(view, [fact("session.started", {})]);
  const frames = apply(view, [
    fact("delivery.admitted", {
      deliveryId: "agent-message_parent_followup",
      source: {
        agentMessage: { callId: "call", sender: "parent", taskId: "task", taskName: "review" },
      },
      parts: [{ kind: "text", text: "Use the three-year budget." }],
    }),
    fact("turn.started", {
      cause: { deliveryId: "agent-message_parent_followup" },
      follows: null,
      turnId: "turn",
    }),
    fact("delivery.consumed", {
      deliveryId: "agent-message_parent_followup",
      parts: [{ kind: "text", text: "Use the three-year budget." }],
      turnId: "turn",
    }),
  ]);

  assert.deepEqual(frames, []);
  assert.deepEqual(projectSessionUIMessages(view), [
    {
      id: "agent-message_parent_followup",
      role: "user",
      parts: [{ type: "text", text: "Use the three-year budget." }],
    },
    { id: "turn", role: "assistant", parts: [] },
  ]);
});

void test("projects one stable Turn message with ordered content, calls, steering, and exact metadata", () => {
  const view = emptySessionView();
  const input = { query: "runtime" };
  apply(view, [
    fact("session.started", {}),
    fact("delivery.admitted", { deliveryId: "delivery" }),
    fact("turn.started", { cause: { deliveryId: "delivery" }, follows: null, turnId: "turn" }),
    fact("delivery.consumed", {
      deliveryId: "delivery",
      parts: [{ kind: "text", text: "research this" }],
      turnId: "turn",
    }),
    fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
    fact("model.started", { attempt: 0, modelId: "model", modelRunId: "model" }),
  ]);
  apply(view, [
    fact("content.completed", {
      kind: "text",
      modelRunId: "model",
      ordinal: 0,
      partId: "text",
      phase: "narration",
      value: "checking",
    }),
    fact("call.requested", {
      callId: "search",
      capability: {
        kind: "tool",
        name: "web_search",
        metadata: {
          agent: {
            execution: "inline",
            sourceProjection: { kind: "url-results" },
          },
        },
      },
      catalogRevision: "catalog",
      executionOwner: "runtime",
      input,
      inputDigest: canonicalDigest(input),
      ordinal: 1,
      owner: { modelRunId: "model" },
    }),
    fact("call.settled", {
      callId: "search",
      modelOutput: { type: "json", value: { ok: true } },
      outcome: "completed",
      output: {
        ok: true,
        status: "completed",
        data: { results: [{ title: "Example", url: "https://example.com/docs" }] },
      },
    }),
    fact("model.settled", { modelRunId: "model", outcome: "completed" }),
  ]);
  const steering = apply(view, [
    fact("delivery.admitted", { deliveryId: "steer", source: { turnInput: "follow-up", targetTurnId: "turn" } }),
    fact("delivery.consumed", {
      deliveryId: "steer",
      parts: [{ kind: "text", text: "keep it short" }],
      turnId: "turn",
    }),
  ]);

  assert.deepEqual(steering, [
    { type: "steering-message", id: "steer", parts: [{ type: "text", text: "keep it short" }] },
  ]);
  const messages = projectSessionUIMessages(view);
  assert.deepEqual(
    messages.map(({ id, role }) => ({ id, role })),
    [
      { id: "delivery", role: "user" },
      { id: "turn", role: "assistant" },
    ],
  );
  assert.deepEqual(messages.at(1)?.parts, [
    { type: "step-start" },
    { type: "text", text: "checking", state: "done" },
    {
      type: "tool-web_search",
      toolCallId: "search",
      input,
      state: "output-available",
      output: {
        ok: true,
        status: "completed",
        data: { results: [{ title: "Example", url: "https://example.com/docs" }] },
      },
      toolMetadata: {
        agent: { execution: "inline", sourceProjection: { kind: "url-results" } },
      },
    },
    {
      type: "source-url",
      sourceId: "web-de106e607d0e711199de",
      url: "https://example.com/docs",
      title: "Example",
    },
    {
      type: "steering-message",
      id: "steer",
      parts: [{ type: "text", text: "keep it short" }],
    },
  ]);
  const repeated = apply(view, [
    fact("call.requested", {
      callId: "search-2",
      owner: { modelRunId: "model" },
      capability: view.calls.search!.capability,
      catalogRevision: "catalog",
      ordinal: 2,
      executionOwner: "runtime",
      input,
      inputDigest: canonicalDigest(input),
    }),
    fact("call.settled", {
      callId: "search-2",
      outcome: "completed",
      output: view.calls.search!.output!,
      modelOutput: { type: "text", value: "done" },
    }),
  ]);
  assert.equal(repeated.filter((chunk) => chunk.type === "source-url").length, 0);
  assert.equal(
    projectSessionUIMessages(view)
      .at(-1)
      ?.parts.filter((part) => part.type === "source-url").length,
    1,
  );
});

void test("projects an approval and its response binding from the same Interaction fact", () => {
  const view = emptySessionView();
  const input = { command: "curl https://example.com" };
  const opened = apply(view, [
    fact("session.started", {}),
    fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
    fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
    fact("model.started", { attempt: 0, modelId: "model", modelRunId: "model" }),
    fact("call.requested", {
      callId: "call",
      capability: { kind: "tool", name: "bash", metadata: { agent: { execution: "inline", uiKind: "terminal" } } },
      catalogRevision: "catalog",
      executionOwner: "runtime",
      input,
      inputDigest: canonicalDigest(input),
      ordinal: 0,
      owner: { modelRunId: "model" },
    }),
    fact("interaction.opened", {
      approvalBinding: {
        actionDigest: "action",
        authorityDigest: "authority",
        callId: "call",
        inputDigest: canonicalDigest(input),
        policyRevision: "policy",
      },
      interactionId: "approval",
      request: {
        display: "confirmation",
        kind: "approval",
        options: [
          { id: "accept", label: "Allow" },
          { id: "approve-for-session", label: "Allow for session" },
          { id: "decline", label: "Deny" },
        ],
        prompt: "Allow network access?",
      },
      subject: { callId: "call" },
      subjectRevision: 2,
    }),
    fact("model.settled", { modelRunId: "model", outcome: "completed" }),
  ]);

  assert.deepEqual(projectSessionUIMessages(view)[0]?.parts, [
    { type: "step-start" },
    {
      type: "tool-bash",
      toolCallId: "call",
      input,
      state: "approval-requested",
      approval: { id: "approval", requestReason: "Allow network access?" },
      toolMetadata: { agent: { execution: "inline", uiKind: "terminal" } },
    },
  ]);
  const bindings = projectSessionInteractionBindings("session", view);
  assert.deepEqual(bindings, [
    {
      sourceSessionId: "session",
      assistantMessageId: "turn",
      toolCallId: "call",
      interactionId: "approval",
      subjectRevision: 2,
      idempotencyKey: bindings.at(0)?.idempotencyKey,
      status: "open",
      request: {
        display: "confirmation",
        kind: "approval",
        options: [
          { id: "accept", label: "Allow" },
          { id: "approve-for-session", label: "Allow for session" },
          { id: "decline", label: "Deny" },
        ],
        prompt: "Allow network access?",
      },
      approvalOptions: {
        acceptOptionId: "accept",
        declineOptionId: "decline",
        sessionOptionId: "approve-for-session",
      },
    },
  ]);
  assert.deepEqual(
    opened.filter((chunk) => chunk.type === "data-interaction-binding"),
    [{ type: "data-interaction-binding", transient: true, data: bindings[0] }],
  );

  const settled = apply(view, [
    fact("interaction.settled", {
      cause: { policy: "test" },
      interactionId: "approval",
      outcome: "declined",
    }),
  ]);
  assert.deepEqual(
    settled.filter((chunk) => chunk.type === "data-interaction-binding"),
    [
      {
        type: "data-interaction-binding",
        transient: true,
        data: { ...bindings[0], status: "settled" },
      },
    ],
  );
});

void test("only an explicitly declined approval projects output-denied", () => {
  const view = emptySessionView();
  apply(view, [
    fact("session.started", {}),
    fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
    fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
    fact("model.started", { attempt: 0, modelId: "model", modelRunId: "model" }),
    fact("call.requested", {
      callId: "sandbox-rejected",
      capability: { kind: "tool", name: "bash" },
      catalogRevision: "catalog",
      executionOwner: "runtime",
      input: { command: "curl https://example.com" },
      inputDigest: "sandbox-input",
      ordinal: 0,
      owner: { modelRunId: "model" },
    }),
    fact("call.settled", {
      callId: "sandbox-rejected",
      modelOutput: { type: "execution-denied", reason: "sandbox denied network" },
      outcome: "rejected",
      reason: "sandbox denied network",
    }),
    fact("call.requested", {
      callId: "user-declined",
      capability: { kind: "tool", name: "bash" },
      catalogRevision: "catalog",
      executionOwner: "runtime",
      input: { command: "touch outside.txt" },
      inputDigest: "declined-input",
      ordinal: 1,
      owner: { modelRunId: "model" },
    }),
    fact("interaction.opened", {
      interactionId: "decline-approval",
      request: {
        display: "confirmation",
        kind: "approval",
        options: [
          { id: "accept", label: "Allow" },
          { id: "decline", label: "Deny" },
        ],
        prompt: "Allow this write?",
      },
      subject: { callId: "user-declined" },
      subjectRevision: 1,
    }),
    fact("interaction.settled", {
      cause: { responseId: "response" },
      interactionId: "decline-approval",
      outcome: "declined",
    }),
    fact("call.settled", {
      callId: "user-declined",
      cause: { responseId: "response" },
      modelOutput: { type: "execution-denied", reason: "user declined" },
      outcome: "rejected",
      reason: "user declined",
    }),
    fact("model.settled", { modelRunId: "model", outcome: "completed" }),
  ]);

  assert.deepEqual(projectSessionUIMessages(view)[0]?.parts, [
    { type: "step-start" },
    {
      type: "tool-bash",
      toolCallId: "sandbox-rejected",
      input: { command: "curl https://example.com" },
      state: "output-error",
      errorText: "sandbox denied network",
      toolMetadata: { agent: { execution: "runtime" } },
    },
    {
      type: "tool-bash",
      toolCallId: "user-declined",
      input: { command: "touch outside.txt" },
      state: "output-denied",
      approval: { id: "decline-approval", requestReason: "Allow this write?", approved: false, reason: undefined },
      toolMetadata: { agent: { execution: "runtime" } },
    },
  ]);
});

void test("a withdrawn network approval is not projected as a user denial", () => {
  const view = emptySessionView();
  apply(view, [
    fact("session.started", {}),
    fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
    fact("model.requested", { modelRunId: "model", owner: { turnId: "turn" }, settingsRevision: 1 }),
    fact("model.started", { attempt: 0, modelId: "model", modelRunId: "model" }),
    fact("call.requested", {
      callId: "network-call",
      capability: { kind: "tool", name: "bash" },
      catalogRevision: "catalog",
      executionOwner: "runtime",
      input: { command: "curl https://example.com" },
      inputDigest: "network-input",
      ordinal: 0,
      owner: { modelRunId: "model" },
    }),
    fact("interaction.opened", {
      interactionId: "network-approval",
      request: {
        display: "confirmation",
        kind: "network-approval",
        networkTarget: {
          attemptId: "network-attempt",
          environmentId: "environment",
          host: "example.com",
          port: 443,
          protocol: "https",
        },
        options: [
          { id: "accept", label: "Allow" },
          { id: "decline", label: "Deny" },
        ],
        prompt: "Allow this connection?",
      },
      subject: { callId: "network-call" },
      subjectRevision: 1,
    }),
  ]);

  const withdrawn = apply(view, [
    fact("interaction.settled", {
      interactionId: "network-approval",
      outcome: "withdrawn",
      reason: "network-request-closed",
    }),
  ]);
  assert.equal(
    withdrawn.some((chunk) => chunk.type === "tool-approval-response"),
    false,
  );

  const terminal = apply(view, [
    fact("call.settled", {
      callId: "network-call",
      modelOutput: { type: "execution-denied", reason: "network-request-closed" },
      outcome: "rejected",
      reason: "network-request-closed",
    }),
  ]);
  assert.deepEqual(
    terminal.map((chunk) => chunk.type),
    ["tool-output-error"],
  );
  assert.deepEqual(projectSessionUIMessages(view)[0]?.parts, [
    { type: "step-start" },
    {
      type: "tool-bash",
      toolCallId: "network-call",
      input: { command: "curl https://example.com" },
      state: "output-error",
      errorText: "network-request-closed",
      toolMetadata: { agent: { execution: "runtime" } },
    },
  ]);
});

void test("regenerate inherits the selected prompt once while edit replaces it", () => {
  const view = emptySessionView();
  apply(view, [
    fact("session.started", {}),
    fact("delivery.admitted", { deliveryId: "original-delivery" }),
    fact("turn.started", {
      cause: { deliveryId: "original-delivery" },
      follows: null,
      turnId: "original-turn",
    }),
    fact("delivery.consumed", {
      deliveryId: "original-delivery",
      parts: [{ kind: "text", text: "Original prompt" }],
      turnId: "original-turn",
    }),
    fact("turn.settled", { outcome: "completed", turnId: "original-turn" }),
    fact("turn.started", { cause: { turnId: "original-turn" }, follows: null, turnId: "regenerated-turn" }),
    fact("turn.settled", { outcome: "completed", turnId: "regenerated-turn" }),
  ]);

  assert.deepEqual(projectSessionUIMessages(view), [
    {
      id: "original-delivery",
      role: "user",
      parts: [{ type: "text", text: "Original prompt" }],
    },
    { id: "regenerated-turn", role: "assistant", parts: [] },
  ]);

  apply(view, [
    fact("delivery.admitted", { deliveryId: "edited-delivery" }),
    fact("turn.started", { cause: { deliveryId: "edited-delivery" }, follows: null, turnId: "edited-turn" }),
    fact("delivery.consumed", {
      deliveryId: "edited-delivery",
      parts: [{ kind: "text", text: "Edited prompt" }],
      turnId: "edited-turn",
    }),
    fact("turn.settled", { outcome: "completed", turnId: "edited-turn" }),
  ]);

  assert.deepEqual(projectSessionUIMessages(view), [
    {
      id: "edited-delivery",
      role: "user",
      parts: [{ type: "text", text: "Edited prompt" }],
    },
    { id: "edited-turn", role: "assistant", parts: [] },
  ]);
});
