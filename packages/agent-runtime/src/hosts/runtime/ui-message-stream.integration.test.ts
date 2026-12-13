// The same AI SDK transport and reducer back the React useChat hook.
import assert from "node:assert/strict";
import test from "node:test";

import {
  AbstractChat,
  DefaultChatTransport,
  createUIMessageStreamResponse,
  isToolUIPart,
  validateUIMessages,
  type UIMessage,
  type UIMessageChunk,
} from "ai";

import { fact, toRuntimeSessionCommit, transition } from "../../harness/session-machine/commit.js";
import { chatDataPartSchemas } from "../../protocol/generated/chat-ui.js";
import { emptySessionView, foldLine } from "../../protocol/session-projection/index.js";
import { ActiveStreamProjection } from "./active-stream.js";
import { committedSessionChunks, SessionUIStream } from "./ui-message-stream.js";
import { projectSessionUIMessages } from "./ui-message.js";

class Chat extends AbstractChat<UIMessage> {}

async function reconnect(chunks: UIMessageChunk[]) {
  const bindings: unknown[] = [];
  const invocations: string[] = [];
  const errors: string[] = [];
  const transport = new DefaultChatTransport({
    api: "https://runtime.invalid/api/chat",
    fetch: async (_url, init) => {
      assert.equal(init?.method, "GET");
      return createUIMessageStreamResponse({
        stream: new ReadableStream<UIMessageChunk>({
          start(c) {
            for (const chunk of chunks) c.enqueue(chunk);
            c.close();
          },
        }),
      });
    },
  });
  const chat = new Chat({
    id: "session",
    transport,
    dataPartSchemas: chatDataPartSchemas,
    state: {
      status: "ready",
      error: undefined,
      messages: [{ role: "assistant", id: "turn", parts: [{ type: "text", text: "stale" }] }],
      pushMessage(message) {
        this.messages.push(message);
      },
      popMessage() {
        this.messages.pop();
      },
      replaceMessage(index, message) {
        this.messages[index] = structuredClone(message);
      },
      snapshot: structuredClone,
    },
    onToolCall: ({ toolCall }) => {
      invocations.push(toolCall.toolCallId);
    },
    onData: (part) => {
      if (part.type === "data-interaction-binding") bindings.push(part.data);
    },
    onError: (error) => {
      errors.push(error.message);
    },
  });
  await chat.resumeStream();
  assert.equal(chat.messages.length, 1);
  const [message] = chat.messages;
  assert.equal(message!.id, "turn");
  assert.ok(
    !message!.parts.some(
      (p) => (p.type.startsWith("data-") && p.type !== "data-file") || (p.type === "text" && p.text === "stale"),
    ),
  );
  await validateUIMessages({ messages: chat.messages, dataSchemas: chatDataPartSchemas });
  return {
    status: chat.status,
    metadata: message!.metadata,
    tools: message!.parts.filter(isToolUIPart),
    files: message!.parts.filter((part) => part.type === "data-file"),
    bindings,
    errors,
    invocations,
  };
}

test("SDK keeps quota notices ready and reports real failures with the same diagnosis as history", async () => {
  for (const notice of [
    { level: "warning", code: "USER_TOKEN_QUOTA_EXHAUSTED", message: "本月额度已用完" },
    { level: "error", code: "model_request_rejected", message: "拒绝访问（HTTP 403）" },
  ]) {
    const view = emptySessionView();
    const chunks: UIMessageChunk[] = [];
    const stream = new SessionUIStream({ sessionId: "session", turnId: "turn", write: (chunk) => chunks.push(chunk) });
    const at = "2026-12-02T00:00:00.000Z";
    const start = toRuntimeSessionCommit(
      transition([
        fact("session.started", {}),
        fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
      ]),
      { at, commitId: "start" },
    );
    foldLine(view, start.line, view.position);
    stream.attach({ sessionId: "session", view, position: view.position }, "turn");
    const end = toRuntimeSessionCommit(
      transition([
        fact("turn.settled", {
          turnId: "turn",
          outcome: "failed",
          error: { code: notice.code, message: notice.message },
        }),
      ]),
      { at, commitId: "end" },
    );
    foldLine(view, end.line, view.position);
    stream.deliver(end.line, view);
    stream.finish("failed");
    const result = await reconnect(chunks);
    const warning = notice.level === "warning";
    assert.equal(result.status, warning ? "ready" : "error");
    assert.deepEqual(result.errors, warning ? [] : [notice.message]);
    assert.deepEqual(result.metadata, { notice });
    assert.deepEqual(projectSessionUIMessages(view).at(-1)?.metadata, result.metadata);
    assert.deepEqual(chunks.at(-1), {
      type: "finish",
      finishReason: warning ? "other" : "error",
      messageMetadata: { notice },
    });
  }
});

function opening(interactionId: string, kind: "approval" | "network-approval" = "approval") {
  return fact("interaction.opened", {
    interactionId,
    subject: { callId: "shell" },
    subjectRevision: 1,
    request: {
      kind,
      prompt: "Allow " + interactionId + "?",
      display: "confirmation",
      options: [
        { id: "accept", label: "Allow" },
        { id: "decline", label: "Deny" },
      ],
      ...(kind === "network-approval" && {
        networkTarget: {
          attemptId: "a",
          environmentId: "e",
          host: interactionId + ".example.test",
          port: 443,
          protocol: "https" as const,
        },
      }),
    },
  });
}

function journal() {
  const view = emptySessionView();
  const live: UIMessageChunk[] = [{ type: "start", messageId: "turn" }, { type: "start-step" }];
  function apply(...facts: Extract<Parameters<typeof transition>[0], readonly unknown[]>) {
    const commit = toRuntimeSessionCommit(transition(facts), {
      at: "2026-12-02T00:00:00.000Z",
      commitId: String(view.position),
    });
    foldLine(view, commit.line, view.position);
    live.push(...committedSessionChunks(commit.line, view, "session", "turn"));
  }
  apply(
    fact("session.started", {}),
    fact("turn.started", { cause: { policy: "test" }, follows: null, turnId: "turn" }),
    fact("model.requested", { modelRunId: "m", owner: { turnId: "turn" }, settingsRevision: 1 }),
    fact("model.started", { attempt: 0, modelId: "model", modelRunId: "m" }),
  );
  function snapshot() {
    const projection = new ActiveStreamProjection();
    for (const chunk of live) projection.apply(chunk);
    return projection.snapshot();
  }
  return { apply, live, snapshot, view };
}

function fixture(invalid = false) {
  const f = journal();
  f.apply(
    fact("call.requested", {
      callId: "shell",
      capability: { kind: "tool", name: "bash" },
      catalogRevision: "c",
      executionOwner: "runtime",
      input: { command: "example" },
      inputDigest: "i",
      ordinal: 0,
      owner: { modelRunId: "m" },
      ...(invalid && {
        inputError: { code: "INVALID_TOOL_INPUT", message: "invalid" },
        inputSchemaInput: { broken: 1 },
      }),
    }),
  );
  return f;
}

test("published files reconcile by ID in the SDK stream, reconnect snapshot and journal history", async () => {
  const f = journal();
  const image = {
    file_id: "a".repeat(32),
    filename: "plot.png",
    title: "图表",
    media_type: "image/png",
    workspace_path: "/workspace/plots/plot.png",
    etag: `"${"b".repeat(32)}"`,
    updated: false,
  };
  const report = {
    ...image,
    file_id: "c".repeat(32),
    filename: "report.md",
    title: "报告",
    media_type: "text/markdown",
    workspace_path: "/workspace/report.md",
  };
  const edited = { ...image, updated: true, etag: `"${"d".repeat(32)}"` };
  for (const [ordinal, files] of [[{ ...image, size_bytes: 7 }], [report, edited]].entries()) {
    const callId = "publish-" + ordinal;
    const output = { ok: true, status: "completed", data: { files } };
    f.apply(
      fact("call.requested", {
        callId,
        capability: {
          kind: "tool",
          name: ordinal === 0 ? "generate_images" : "upload_artifacts",
          metadata: { agent: { source: "builtin", uiKind: "artifact" } },
        },
        catalogRevision: "c",
        executionOwner: "runtime",
        input: {},
        inputDigest: "i",
        ordinal,
        owner: { modelRunId: "m" },
      }),
      fact("call.settled", { callId, modelOutput: { type: "json", value: output }, outcome: "completed", output }),
    );
  }
  const expected = [edited, report].map((data) => ({ type: "data-file", id: data.file_id, data }));
  assert.equal(f.live.filter((c) => c.type === "data-file").length, 3);
  assert.deepEqual(
    f.snapshot().filter((c) => c.type === "data-file"),
    expected,
  );
  for (const frames of [f.live, f.snapshot()]) {
    const result = await reconnect(frames);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.files, expected);
    assert.equal(result.tools.length, 2);
  }
  const history = projectSessionUIMessages(f.view);
  assert.deepEqual(
    history.at(-1)?.parts.filter((p) => p.type === "data-file"),
    expected,
  );
});

test("GET restores the owning binding and one native invocation across opening and settlement", async () => {
  const f = fixture();
  f.apply(opening("write"));
  const live = await reconnect(f.live);
  assert.equal(live.status, "ready");
  assert.equal(live.tools[0]?.state, "approval-requested");
  assert.equal(live.bindings.length, 1);
  assert.deepEqual(await reconnect(f.snapshot()), live);
  f.apply(fact("interaction.settled", { interactionId: "write", outcome: "accepted" }));
  const replay = await reconnect(f.snapshot());
  assert.deepEqual(replay.invocations, ["shell"]);
  assert.equal(replay.tools[0]?.state, "approval-responded");
  assert.equal(replay.bindings.length, 1);
  assert.deepEqual(replay.bindings[0], { ...(live.bindings[0] as object), status: "settled" });
});

test("independent network endpoint decisions do not take over an approved Call", async () => {
  const f = fixture();
  f.apply(opening("write"), fact("interaction.settled", { interactionId: "write", outcome: "accepted" }));
  f.apply(opening("one", "network-approval"), opening("two", "network-approval"));
  f.apply(fact("interaction.settled", { interactionId: "one", outcome: "accepted" }));
  for (const frames of [f.live, f.snapshot()]) {
    const result = await reconnect(frames);
    assert.deepEqual(result.errors, []);
    assert.equal(result.tools[0]?.approval?.id, "write");
    assert.equal(result.tools[0]?.approval?.approved, true);
    assert.ok(result.bindings.some((x) => (x as { interactionId: string }).interactionId === "two"));
  }
});

test("cancelling an open approval removes it without attributing a decision to the user", async () => {
  const f = fixture();
  f.apply(opening("write"));
  f.apply(
    fact("interaction.settled", { interactionId: "write", outcome: "interrupted" }),
    fact("call.settled", {
      callId: "shell",
      outcome: "interrupted",
      reason: "stopped",
      modelOutput: { type: "error-text", value: "stopped" },
    }),
  );
  for (const stream of [f.live, f.snapshot()]) {
    const state = await reconnect(stream);
    assert.deepEqual(state.errors, []);
    assert.equal(state.tools.length, 1);
    assert.equal(state.tools[0]?.state, "output-error");
    assert.equal(state.tools[0]?.approval, undefined);
  }
});

test("malformed calls never invoke the SDK client execution callback", async () => {
  const f = fixture(true);
  f.apply(
    fact("call.settled", {
      callId: "shell",
      modelOutput: { type: "error-text", value: "invalid" },
      error: { code: "INVALID_TOOL_INPUT", message: "invalid" },
      outcome: "failed",
    }),
  );
  for (const stream of [f.live, f.snapshot()]) {
    const state = await reconnect(stream);
    assert.deepEqual(state.errors, []);
    assert.deepEqual(state.invocations, []);
    assert.equal(state.tools[0]?.state, "output-error");
  }
});

test("error and finish survive the active snapshot in wire order", async () => {
  const f = fixture();
  f.live.push({ type: "error", errorText: "Turn failed." }, { type: "finish", finishReason: "error" });
  const live = await reconnect(f.live);
  assert.equal(live.status, "error");
  assert.deepEqual(live.errors, ["Turn failed."]);
  assert.deepEqual(await reconnect(f.snapshot()), live);
});
