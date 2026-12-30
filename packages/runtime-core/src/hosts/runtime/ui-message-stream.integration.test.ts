// The same AI SDK transport and reducer back the React useChat hook.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import {
  AbstractChat,
  DefaultChatTransport,
  createUIMessageStreamResponse,
  isToolUIPart,
  readUIMessageStream,
  validateUIMessages,
  type UIMessage,
  type UIMessageChunk,
} from "ai";

import { assignmentCompletion } from "../../agent/completion.js";
import { freezeToolResultOutput } from "../../execution/ai-sdk-values.js";
import { driveKernel } from "../../execution/core/kernel-host.js";
import { completedSettlement } from "../../execution/tool-port/call-executor.js";
import { callSettled, unknownEffectOutput } from "../../harness/call-facts.js";
import { projectSessionModelMessages } from "../../harness/messages.js";
import { fact, toRuntimeSessionCommit, transition } from "../../harness/session-machine/commit.js";
import { completeTaskAssignment } from "../../harness/session-machine/tasks.js";
import { chatDataPartSchemas } from "../../protocol/generated/chat-ui.js";
import { emptySessionView, foldLine } from "../../protocol/session-projection/index.js";
import { createUploadArtifactsTool } from "../../tools/publication/artifacts.js";
import { ActiveStreamProjection } from "./active-stream.js";
import { reconcileDataParts } from "./data-parts.js";
import { delegatedPublicationIds, importedSessionHistory } from "./history.js";
import { persistentPart } from "./tool-presentation.js";
import { turnPublications } from "./transcript.js";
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
    { level: "error", code: "model_request_too_large", message: "模型请求体过大（HTTP 413）" },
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

test("workflow ownership survives live SDK delivery, reconnect and history without exposing child results", async () => {
  const f = journal();
  const base = { catalogRevision: "c", executionOwner: "runtime", inputDigest: "i", ordinal: 0 } as const;
  const metadata = { agent: { source: "builtin", capability: "research" } };
  f.apply(
    fact("call.requested", {
      ...base,
      callId: "batch",
      owner: { modelRunId: "m" },
      capability: { kind: "tool", name: "workflow" },
      input: {},
    }),
    fact("call.started", { callId: "batch" }),
    fact("call.requested", {
      ...base,
      callId: "fetch",
      owner: { callId: "batch" },
      program: { interruptionId: "cursor" },
      capability: { kind: "tool", name: "web_fetch", metadata },
      input: { url: "https://example.org" },
    }),
  );
  const expected = { agent: { ...metadata.agent, parentCallId: "batch" } };
  assert.deepEqual((await reconnect(f.live)).tools[1]?.toolMetadata, expected);
  f.apply(
    fact("call.settled", { callId: "fetch", outcome: "completed", output: { content: "internal" } }),
    fact("call.settled", { callId: "batch", outcome: "completed", output: { data: "summary" } }),
  );
  const history = projectSessionUIMessages(f.view).at(-1)!.parts.filter(isToolUIPart);
  for (const tools of [history, (await reconnect(f.live)).tools, (await reconnect(f.snapshot())).tools]) {
    assert.deepEqual(
      tools.map((part) => part.toolCallId),
      ["batch", "fetch"],
    );
    assert.deepEqual(tools[0]?.toolMetadata, { agent: { execution: "runtime" } });
    assert.deepEqual(tools[1]?.toolMetadata, expected);
    assert.deepEqual(tools[1]?.output, { status: "completed" });
  }
  assert.deepEqual(f.view.calls.fetch?.capability.metadata, metadata);
});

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
  f.apply(
    fact("delivery.admitted", { deliveryId: "assignment", parts: [] }),
    fact("delivery.consumed", { deliveryId: "assignment", turnId: "turn", parts: [] }),
    fact("turn.settled", { turnId: "turn", outcome: "completed" }),
  );
  assert.deepEqual(assignmentCompletion(f.view, f.view.deliveries.assignment), {
    outcome: "completed",
    publications: expected,
  });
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

test("live publication reads only the new Call and history uses settlement order within a commit", async () => {
  const f = journal();
  const file = {
    file_id: "a".repeat(32),
    title: "图表",
    filename: "plot.png",
    workspace_path: "/workspace/plot.png",
    media_type: "image/png",
    updated: false,
    etag: `"${"b".repeat(32)}"`,
  };
  const request = (ordinal: number) =>
    fact("call.requested", {
      callId: String(ordinal),
      capability: {
        kind: "tool",
        name: "upload_artifacts",
        metadata: { agent: { source: "builtin", uiKind: "artifact" } },
      },
      catalogRevision: "c",
      executionOwner: "runtime",
      input: {},
      inputDigest: "input",
      ordinal,
      owner: { modelRunId: "m" },
    });
  const settle = (ordinal: number, data: typeof file) => {
    const output = { ok: true, status: "completed", data: { files: [data] } };
    return fact("call.settled", {
      callId: String(ordinal),
      modelOutput: { type: "json", value: output },
      outcome: "completed",
      output,
    });
  };
  const first = { ...file, file_id: "c".repeat(32), filename: "report.png", workspace_path: "/workspace/report.png" };
  const edit = { ...file, updated: true, etag: `"${"d".repeat(32)}"` };
  f.apply(request(0), settle(0, first));
  const previous = f.view.calls["0"]!;
  let reads = 0;
  const saved = previous.output;
  Object.defineProperty(previous, "output", {
    configurable: true,
    get() {
      reads++;
      return saved;
    },
  });
  f.apply(request(1), request(2));
  f.apply(settle(2, file), settle(1, edit));
  const search = {
    ok: true,
    status: "completed",
    data: { results: [{ title: "Report", url: "https://example.org/report" }] },
  };
  f.apply(
    fact("call.requested", {
      ...request(3).data,
      capability: {
        kind: "tool",
        name: "web_search",
        metadata: { agent: { sourceProjection: { kind: "url-results" } } },
      },
    }),
    fact("call.settled", {
      callId: "3",
      modelOutput: { type: "json", value: search },
      outcome: "completed",
      output: search,
    }),
  );
  assert.equal(reads, 0);
  Object.defineProperty(previous, "output", { value: saved });
  const emitted = (await reconnect(f.live)).files;
  const withoutText = {
    ...f.view,
    get contentParts(): never {
      throw new Error("Collecting publications must not read unrelated conversation content");
    },
  };
  assert.deepEqual(turnPublications(withoutText, "turn"), emitted);
  assert.deepEqual(turnPublications(withoutText, "another-turn"), []);
  const messages = projectSessionUIMessages(f.view);
  assert.deepEqual(
    messages.at(-1)?.parts.filter((p) => p.type === "data-file"),
    emitted,
  );
  assert.deepEqual(
    emitted,
    [first, edit].map((data) => ({ type: "data-file", id: data.file_id, data })),
  );
  assert.deepEqual((await reconnect(f.snapshot())).files, emitted);

  const copy = emptySessionView();
  const files = { through: "turn", attachmentRef: () => undefined };
  const imported = importedSessionHistory(f.view, "source", files);
  const prefix = importedSessionHistory(f.view, "source");
  assert.ok(!prefix.some((message) => message.parts.some((part) => part.type === "data-file")));
  assert.deepEqual(importedSessionHistory(f.view, "source", { ...files, through: "missing" }), []);
  const commit = toRuntimeSessionCommit(
    transition([
      fact("session.started", {}),
      fact("delivery.admitted", { deliveryId: "branch", history: imported }),
      fact("turn.started", { turnId: "import", cause: { deliveryId: "branch" }, follows: null }),
      fact("delivery.consumed", { turnId: "import", deliveryId: "branch", parts: [], history: imported }),
    ]),
    { at: "2026-12-02T00:00:00.000Z", commitId: "fork" },
  );
  foldLine(copy, commit.line, copy.position);
  assert.deepEqual(
    projectSessionUIMessages(copy)[0]?.parts.filter((p) => p.type === "data-file"),
    emitted,
  );
  const context = await projectSessionModelMessages(copy);
  assert.deepEqual(
    context.map((m) => m.role),
    ["assistant", "tool"],
  );
  assert.doesNotMatch(JSON.stringify(context), /"data-file"/);
});

test("partial publication keeps the failed Call and the usable SDK output through replay", async () => {
  const f = journal();
  const file = {
    file_id: "a".repeat(32),
    filename: "doc.md",
    title: "doc.md",
    media_type: "text/markdown",
    workspace_path: "/workspace/doc.md",
    updated: false,
    etag: `"${"b".repeat(32)}"`,
  };
  const tool = createUploadArtifactsTool(async (path) => {
    if (path === "missing") throw new Error("missing");
    return file;
  }).tool!;
  const input = { paths: ["doc.md", "missing"] };
  const toolCallId = "publish";
  const output = await tool.execute!(input, { toolCallId, messages: [], context: {} });
  const modelOutput = freezeToolResultOutput(await tool.toModelOutput!({ toolCallId, input, output }));
  const result = completedSettlement(toolCallId, "upload_artifacts", output, modelOutput);
  assert.equal(result.outcome, "failed");
  f.apply(
    fact("call.requested", {
      callId: toolCallId,
      capability: {
        kind: "tool",
        name: "upload_artifacts",
        metadata: { agent: { source: "builtin", uiKind: "artifact" } },
      },
      catalogRevision: "c",
      executionOwner: "runtime",
      input,
      inputDigest: "i",
      ordinal: 0,
      owner: { modelRunId: "m" },
    }),
    callSettled({
      callId: toolCallId,
      outcome: result.outcome,
      output: result.output,
      error: result.error,
      modelOutput: result.modelOutput,
    }),
  );
  const history = projectSessionUIMessages(f.view)[0]!;
  for (const state of [
    await reconnect(f.live),
    await reconnect(f.snapshot()),
    {
      tools: history.parts.filter(isToolUIPart),
      files: history.parts.filter((part) => part.type === "data-file"),
    },
  ]) {
    const part = state.tools[0];
    assert.equal(part?.state, "output-available");
    assert.deepEqual(part.output, output);
    assert.deepEqual(state.files, [{ type: "data-file", id: file.file_id, data: file }]);
  }
});

test("fork and child imports keep frozen receipts, model boundaries and consumed steering without replaying a call", async () => {
  const f = journal();
  const input = { plan: [{ step: "save", status: "in_progress" as const, deliverable: "artifact" as const }] };
  const output = { ok: true, status: "completed", data: input } as const;
  const modelOutput = freezeToolResultOutput({ type: "text", value: "Plan updated" });
  const request = (callId: string, name: string, run: string) =>
    fact("call.requested", {
      callId,
      owner: { modelRunId: run },
      capability: { kind: "tool", name },
      catalogRevision: "catalog",
      executionOwner: "runtime",
      input: callId === "plan" ? input : { path: "report.md" },
      inputDigest: "i",
      ordinal: 0,
    });
  const model = (modelRunId: string) =>
    f.apply(
      fact("model.requested", { modelRunId, owner: { turnId: "turn" }, settingsRevision: 1 }),
      fact("model.started", { modelRunId, attempt: 0, modelId: "model" }),
    );
  f.apply(
    request("plan", "update_plan", "m"),
    fact("model.settled", { modelRunId: "m", outcome: "completed", finishReason: "tool-calls" }),
  );
  f.apply(callSettled({ callId: "plan", outcome: "completed", output, modelOutput }));
  model("m2");
  f.apply(
    request("write", "write_file", "m2"),
    fact("model.settled", { modelRunId: "m2", outcome: "completed", finishReason: "tool-calls" }),
  );
  f.apply(
    callSettled({
      callId: "write",
      outcome: "abandoned",
      reason: "execution-outcome-unknown",
      error: { code: "HOST_OPERATION_INTERRUPTED", message: "host lost" },
      modelOutput: unknownEffectOutput("host lost"),
    }),
  );
  f.apply(
    fact("delivery.admitted", { deliveryId: "correction", source: { turnInput: "follow-up", targetTurnId: "turn" } }),
    fact("delivery.consumed", {
      turnId: "turn",
      deliveryId: "correction",
      parts: [{ kind: "text", text: "Do not publish." }],
    }),
  );
  model("m3");
  f.apply(
    fact("content.completed", {
      kind: "text",
      partId: "answer",
      modelRunId: "m3",
      ordinal: 0,
      phase: "reply",
      value: "ok",
    }),
    fact("model.settled", { modelRunId: "m3", finishReason: "stop", outcome: "completed" }),
  );
  const expected = await projectSessionModelMessages(f.view);
  const results = (messages: typeof expected) =>
    messages.flatMap((m) =>
      m.role === "tool" ? m.content.flatMap((c) => (c.type === "tool-result" ? [c.output] : [])) : [],
    );
  assert.deepEqual(results(expected), [{ type: "text", value: "Plan updated" }, unknownEffectOutput("host lost")]);
  for (const files of [undefined, { through: "turn", attachmentRef: () => undefined }]) {
    let view = f.view;
    for (const pass of [1, 2]) {
      const history = importedSessionHistory(view, "source", files);
      const copy = emptySessionView();
      const commit = toRuntimeSessionCommit(
        transition([
          fact("session.started", {}),
          fact("delivery.admitted", { deliveryId: "d", source: { channel: "fork" }, history }),
          fact("turn.started", { cause: { deliveryId: "d" }, turnId: "copy" + pass, follows: null }),
          fact("delivery.consumed", { deliveryId: "d", history, turnId: "copy" + pass, parts: [] }),
          fact("delivery.settled", { deliveryId: "d", turnId: "copy" + pass, outcome: "handled" }),
          fact("turn.settled", { turnId: "copy" + pass, outcome: "completed" }),
        ]),
        { at: "2026-12-02T00:00:00.000Z", commitId: "copy" },
      );
      foldLine(copy, JSON.parse(JSON.stringify(commit.line)), 0);
      const context = await projectSessionModelMessages(copy);
      assert.deepEqual(results(context), results(expected));
      assert.deepEqual(
        context.map((m) => m.role),
        expected.map((m) => m.role),
      );
      assert.deepEqual(
        context.filter((m) => m.role === "user"),
        expected.filter((m) => m.role === "user"),
      );
      const parts = projectSessionUIMessages(copy)[0]!.parts;
      assert.ok(parts.some((part) => part.type === "steering-message" && part.id === "correction"));
      assert.ok(!JSON.stringify(parts).includes("Plan updated"));
      assert.deepEqual(Object.keys(copy.calls), []);
      view = copy;
    }
  }
});

test("data revisions match SDK identity even for independent new kinds with overlapping names and IDs", async () => {
  const first = { type: "data-metric", id: "daily:1", data: { value: 1 } } as const;
  const other = { type: "data-metric:daily", id: "1", data: { value: 2 } } as const;
  const sameId = { type: "data-total", id: first.id, data: { value: 3 } } as const;
  const latest = { ...first, data: { value: 4 } };
  const changes = [first, other, sameId, latest];
  const expected = [latest, other, sameId];
  const projection = new ActiveStreamProjection();
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of changes) {
        controller.enqueue(chunk);
        projection.apply(chunk);
      }
      controller.close();
    },
  });
  let current: UIMessage | undefined;
  for await (const message of readUIMessageStream({ stream, terminateOnError: true })) current = message;
  assert.deepEqual(current?.parts, expected);
  assert.deepEqual(projection.snapshot(), expected);
  assert.deepEqual(reconcileDataParts(changes), expected);
});

test("the journal, model projection and execution layers do not depend on product presentation", () => {
  for (const dir of [
    "kernel",
    "execution",
    "harness",
    "protocol/session-events",
    "protocol/session-projection",
    "hosts/fenced",
  ]) {
    const root = new URL(`../../${dir}/`, import.meta.url);
    for (const path of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!path.endsWith(".ts") || /\.(?:test|vitest)\.ts$/u.test(path)) continue;
      assert.doesNotMatch(
        readFileSync(new URL(path, root), "utf8"),
        /["']data-file["']|(?:generated\/chat-ui|tools\/publication|hosts\/runtime\/tool-presentation)[.\/]/u,
        path,
      );
    }
  }
});

test("only registered, correctly bound persistent data can be restored", () => {
  const id = "f".repeat(32);
  const data = {
    file_id: id,
    filename: "a",
    title: "a",
    media_type: "text/plain",
    workspace_path: "a",
    updated: false,
    etag: '"' + id + '"',
  };
  const part = { type: "data-file", id, data };
  assert.deepEqual(persistentPart(part), part);
  assert.throws(() => persistentPart({ ...part, type: "data-metric" }));
  assert.throws(() => persistentPart({ ...part, id: "b".repeat(32) }));
  assert.throws(() => persistentPart({ ...part, transient: true }));
  assert.throws(() => persistentPart({ ...part, data: { ...data, private_url: "private" } }));
});

test("an unresolved model receipt never falls back to the displayed tool result", () => {
  const f = journal();
  f.apply(
    fact("call.requested", {
      callId: "lookup",
      capability: { kind: "tool", name: "lookup" },
      catalogRevision: "c",
      executionOwner: "runtime",
      owner: { modelRunId: "m" },
      input: {},
      inputDigest: "i",
      ordinal: 0,
    }),
    callSettled({ callId: "lookup", outcome: "completed", output: "display", modelOutputRef: { ref: "stored" } }),
  );
  assert.throws(() => importedSessionHistory(f.view, "source"), /without its frozen model output/);
});

test("a child capture reaches the consuming reply once through live, reconnect and branch projections", async () => {
  const child = journal();
  const file = {
    file_id: "a".repeat(32),
    filename: "screen.png",
    title: "screen.png",
    media_type: "image/png",
    workspace_path: "/workspace/work/screenshots/screen.png",
    etag: '"' + "c".repeat(32) + '"',
    updated: false,
  };
  const capture = { type: "data-file" as const, id: file.file_id, data: file };
  for (const [ordinal, declared] of [false, true].entries()) {
    const callId = "shot-" + ordinal;
    const output = {
      ok: true,
      status: "completed",
      data: { files: [declared ? file : { ...file, file_id: "b".repeat(32) }] },
    };
    child.apply(
      fact("call.requested", {
        callId,
        capability: {
          kind: "tool",
          name: "browser__screenshot",
          metadata: { agent: { source: "extension", ...(declared && { uiKind: "artifact" }) } },
        },
        catalogRevision: "c",
        executionOwner: "runtime",
        input: {},
        inputDigest: "i",
        ordinal,
        owner: { modelRunId: "m" },
      }),
      fact("call.settled", {
        callId,
        modelOutput: { type: "text", value: "private receipt" },
        outcome: "completed",
        output,
      }),
    );
  }
  assert.deepEqual((await reconnect(child.live)).files, [capture]);
  child.apply(
    fact("delivery.admitted", { deliveryId: "assign", parts: [] }),
    fact("delivery.consumed", { deliveryId: "assign", turnId: "turn", parts: [] }),
    fact("turn.settled", { turnId: "turn", outcome: "completed" }),
  );
  const result = assignmentCompletion(child.view, child.view.deliveries.assign)!;
  const parent = journal();
  parent.apply(
    fact("task.started", { kind: "agent", taskId: "task", startedBy: { callId: "spawn" }, name: "inspection" }),
  );
  parent.apply(fact("model.settled", { modelRunId: "m", outcome: "completed", finishReason: "stop" }));
  const completed = completeTaskAssignment(parent.view, { taskId: "task", deliveryId: "receipt", result });
  parent.apply(...completed.events);
  const parts = parent.view.deliveries.receipt!.parts!;
  assert.deepEqual(parts, []);
  assert.equal(driveKernel(parent.view).type, "receive-task-messages");
  assert.deepEqual(delegatedPublicationIds(parent.view, "turn"), []);
  assert.deepEqual((await reconnect(parent.live)).files, []);
  parent.apply(fact("delivery.consumed", { turnId: "turn", deliveryId: "receipt", parts }));
  assert.equal(driveKernel(parent.view).type, "complete-turn");
  assert.deepEqual(delegatedPublicationIds(parent.view, "turn"), [file.file_id]);
  for (const frames of [parent.live, parent.snapshot()]) {
    const reply = await reconnect(frames);
    assert.deepEqual(reply.errors, []);
    assert.deepEqual(reply.tools, []);
    assert.deepEqual(reply.files, [capture]);
  }
  assert.deepEqual(
    projectSessionUIMessages(parent.view)
      .at(-1)!
      .parts.filter((p) => p.type === "data-file"),
    [capture],
  );
  assert.deepEqual(
    importedSessionHistory(parent.view, "parent").flatMap((m) => m.parts.filter((p) => p.type === "data-file")),
    [],
  );
  const binding = { file_id: "d".repeat(32), etag: file.etag };
  const fork = importedSessionHistory(parent.view, "parent", {
    through: "turn",
    attachmentRef: () => undefined,
    publication(id) {
      assert.equal(id, file.file_id);
      return binding;
    },
  });
  assert.deepEqual(
    fork.at(-1)?.parts.filter((p) => p.type === "data-file"),
    [{ ...capture, id: binding.file_id, data: { ...file, ...binding } }],
  );
  assert.doesNotMatch(JSON.stringify(parent.view), /private receipt/);

  // A later child assignment can withdraw a path already shown to its parent.
  const removed = { ...capture, data: { ...file, deleted: true } };
  parent.apply(fact("task.resumed", { taskId: "task" }));
  const removal = completeTaskAssignment(parent.view, {
    taskId: "task",
    deliveryId: "withdraw",
    result: { outcome: "completed", publications: [removed] },
  });
  parent.apply(...removal.events);
  parent.apply(fact("delivery.consumed", { turnId: "turn", deliveryId: "withdraw", parts: [] }));
  assert.deepEqual(turnPublications(parent.view, "turn"), []);
  for (const frames of [parent.live, parent.snapshot()]) {
    const reply = await reconnect(frames);
    assert.deepEqual(reply.errors, []);
    assert.deepEqual(reply.files, [removed]);
  }
  parent.apply(
    fact("delivery.admitted", { deliveryId: "parent-assignment", parts: [] }),
    fact("delivery.consumed", { deliveryId: "parent-assignment", turnId: "turn", parts: [] }),
    fact("turn.settled", { turnId: "turn", outcome: "completed" }),
  );
  assert.deepEqual(assignmentCompletion(parent.view, parent.view.deliveries["parent-assignment"]), {
    outcome: "completed",
    publications: [removed],
  });
});
