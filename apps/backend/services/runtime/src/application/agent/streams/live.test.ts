import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { ActiveStreamProjection, chatDataPartSchemas } from "@repo/runtime-core";
import { MODEL_STREAM_RETRIES } from "@repo/runtime-core/testing";
import { createUIMessageStream, readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";

import {
  ActiveRunStream,
  activeRunStreamResponse,
  detachedActiveRunResponse,
  duplicateActiveRunResponse,
  registerActiveRunStream,
  releaseActiveRunStream,
  resumeActiveRunStream,
} from "./live.js";

test("the wire schema accepts the final runtime retry and rejects overflow", () => {
  const retry = {
    state: "retrying",
    attempt: MODEL_STREAM_RETRIES,
    maxAttempts: MODEL_STREAM_RETRIES,
    reason: "incomplete_stream",
  };
  const schema = chatDataPartSchemas["model-retry"];
  assert.equal(schema.safeParse(retry).success, true);
  assert.equal(schema.safeParse({ ...retry, attempt: MODEL_STREAM_RETRIES + 1 }).success, false);
});

async function finalMessage(chunks: UIMessageChunk[]): Promise<UIMessage | undefined> {
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(chunk));
      controller.close();
    },
  });
  let final: UIMessage | undefined;
  for await (const message of readUIMessageStream<UIMessage>({ stream })) final = message;
  return final;
}

test("active projection coalesces deltas and keeps semantic tool state", () => {
  const projection = new ActiveStreamProjection();
  const chunks: UIMessageChunk[] = [
    { type: "start", messageId: "assistant", messageMetadata: { status: "streaming" } },
    { type: "start-step" },
    { type: "text-start", id: "text" },
    { type: "text-delta", id: "text", delta: "hello " },
    { type: "text-delta", id: "text", delta: "world" },
    { type: "text-end", id: "text" },
    { type: "tool-input-start", toolCallId: "tool", toolName: "bash" },
    { type: "tool-input-delta", toolCallId: "tool", inputTextDelta: '{"command":' },
    { type: "tool-input-delta", toolCallId: "tool", inputTextDelta: '"pwd"}' },
    { type: "tool-input-available", toolCallId: "tool", toolName: "bash", input: { command: "pwd" } },
    { type: "tool-output-available", toolCallId: "tool", output: { stdout: "first" }, preliminary: true },
    { type: "tool-output-available", toolCallId: "tool", output: { stdout: "final" } },
    { type: "data-model-retry", data: { state: "retrying" }, transient: true },
  ];
  chunks.forEach((chunk) => projection.apply(chunk));

  assert.deepEqual(projection.snapshot(), [
    { type: "start", messageId: "assistant", messageMetadata: { status: "streaming" } },
    { type: "start-step" },
    { type: "text-start", id: "text" },
    { type: "text-delta", id: "text", delta: "hello world" },
    { type: "text-end", id: "text" },
    { type: "tool-input-available", toolCallId: "tool", toolName: "bash", input: { command: "pwd" } },
    { type: "tool-output-available", toolCallId: "tool", output: { stdout: "final" } },
  ]);
});

test("resume subscribes after its snapshot without losing the next live chunk", async () => {
  const active = new ActiveRunStream("session", "run", 1n);
  active.publish({ type: "start", messageId: "assistant" });
  active.publish({ type: "text-start", id: "text" });
  active.publish({ type: "text-delta", id: "text", delta: "before" });

  const reader = active.subscribe().getReader();
  assert.deepEqual((await reader.read()).value, { type: "start", messageId: "assistant" });
  assert.deepEqual((await reader.read()).value, { type: "text-start", id: "text" });
  assert.deepEqual((await reader.read()).value, { type: "text-delta", id: "text", delta: "before" });

  active.publish({ type: "text-delta", id: "text", delta: " after" });
  assert.deepEqual((await reader.read()).value, { type: "text-delta", id: "text", delta: " after" });
  active.close();
  assert.equal((await reader.read()).done, true);
});

test("projection replay preserves SDK metadata merge and latest provider metadata at every cut", async () => {
  const chunks: UIMessageChunk[] = [
    { type: "start", messageId: "assistant", messageMetadata: { status: "streaming", nested: { first: 1 } } },
    { type: "message-metadata", messageMetadata: { nested: { second: 2 } } },
    { type: "text-start", id: "text" },
    { type: "text-delta", id: "text", delta: "one", providerMetadata: { openai: { phase: "first" } } },
    { type: "message-metadata", messageMetadata: { usage: { input: 3 } } },
    { type: "text-delta", id: "text", delta: " two", providerMetadata: { openai: { phase: "second" } } },
    { type: "text-delta", id: "text", delta: " three" },
    { type: "text-end", id: "text" },
    { type: "finish", finishReason: "stop", messageMetadata: { status: "completed" } },
  ];
  const direct = await finalMessage(chunks);

  for (let cut = 1; cut < chunks.length; cut += 1) {
    const projection = new ActiveStreamProjection();
    chunks.slice(0, cut).forEach((chunk) => projection.apply(chunk));
    const replayed = await finalMessage([...projection.snapshot(), ...chunks.slice(cut)]);
    assert.deepEqual(replayed, direct, `semantic replay diverged at chunk ${cut}`);
  }
  assert.deepEqual(direct?.metadata, {
    status: "completed",
    nested: { first: 1, second: 2 },
    usage: { input: 3 },
  });
  assert.deepEqual(direct?.parts[0], {
    type: "text",
    text: "one two three",
    state: "done",
    providerMetadata: { openai: { phase: "second" } },
  });
});

test("transient settings lifecycle reaches every live subscriber without entering replay", async () => {
  const active = new ActiveRunStream("session", "run", 1n);
  active.publish({ type: "start", messageId: "assistant" });
  const first = active.subscribe().getReader();
  const second = active.subscribe().getReader();
  assert.deepEqual((await first.read()).value, { type: "start", messageId: "assistant" });
  assert.deepEqual((await second.read()).value, { type: "start", messageId: "assistant" });

  const pending = {
    type: "data-session-settings" as const,
    data: { providerId: "provider-2", settingsRevision: "7", effectiveAt: "next-step" },
    transient: true as const,
  };
  active.publish(pending);
  assert.deepEqual((await first.read()).value, pending);
  assert.deepEqual((await second.read()).value, pending);

  const reconnected = active.subscribe().getReader();
  assert.deepEqual((await reconnected.read()).value, { type: "start", messageId: "assistant" });
  const applied = {
    type: "data-session-settings" as const,
    data: { providerId: "provider-2", settingsRevision: "7", effectiveAt: "current-step" },
    transient: true as const,
  };
  active.publish(applied);
  assert.deepEqual((await first.read()).value, applied);
  assert.deepEqual((await second.read()).value, applied);
  assert.deepEqual((await reconnected.read()).value, applied);
});

test("a stalled subscriber is disconnected without delaying the Run or another subscriber", async () => {
  const active = new ActiveRunStream("session", "run", 1n);
  active.publish({ type: "start", messageId: "assistant" });
  const stalled = active.subscribe().getReader();
  const flowing = active.subscribe().getReader();
  assert.deepEqual((await flowing.read()).value, { type: "start", messageId: "assistant" });

  active.publish({ type: "text-start", id: "text" });
  assert.deepEqual((await flowing.read()).value, { type: "text-start", id: "text" });
  active.publish({ type: "text-delta", id: "text", delta: "kept" });
  assert.deepEqual((await flowing.read()).value, { type: "text-delta", id: "text", delta: "kept" });

  for (let index = 0; index < 100; index++) {
    const chunk = { type: "message-metadata", messageMetadata: { index } } as const;
    active.publish(chunk);
    assert.deepEqual((await flowing.read()).value, chunk);
  }
  assert.deepEqual((await stalled.read()).value, { type: "start", messageId: "assistant" });
  await assert.rejects(stalled.read(), /fell behind/);
  const resumed = active.subscribe().getReader();
  assert.deepEqual((await resumed.read()).value, { type: "start", messageId: "assistant" });
  assert.deepEqual((await resumed.read()).value, { type: "text-start", id: "text" });
  assert.deepEqual((await resumed.read()).value, { type: "text-delta", id: "text", delta: "kept" });
  active.close();
});

test("long token streams stay one materialized delta per active part", () => {
  const projection = new ActiveStreamProjection();
  projection.apply({ type: "start", messageId: "assistant" });
  projection.apply({ type: "text-start", id: "text" });
  for (let index = 0; index < 20_000; index += 1) {
    projection.apply({ type: "text-delta", id: "text", delta: "x" });
  }
  const snapshot = projection.snapshot();
  assert.equal(snapshot.length, 3);
  assert.equal((snapshot[2] as Extract<UIMessageChunk, { type: "text-delta" }>).delta.length, 20_000);
});

test("a detached duplicate is explicit while GET remains a resumable miss", async () => {
  const duplicate = detachedActiveRunResponse("run", 409, 2n);
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.headers.get("x-agent-run-id"), "run");
  assert.equal(duplicate.headers.get("x-agent-run-state"), "active-detached");
  assert.equal(duplicate.headers.get("x-agent-attempt-epoch"), "2");
  assert.deepEqual(await duplicate.json(), {
    code: "active_run_detached",
    message: "The logical Turn is active but its live stream is not on this process.",
  });

  const resume = detachedActiveRunResponse("run", 204, 2n);
  assert.equal(resume.status, 204);
  assert.equal(resume.headers.get("x-agent-run-id"), "run");
  assert.equal(resume.headers.get("x-agent-run-state"), "active-detached");
  assert.equal(resume.headers.get("x-agent-attempt-epoch"), "2");
  assert.equal(resume.body, null);
});

test("resume only subscribes to the claimed physical attempt of the Turn", async () => {
  const first = registerActiveRunStream("interaction", "turn", 1n);
  try {
    assert.equal(resumeActiveRunStream("interaction", "turn", 2n), null);
    const next = registerActiveRunStream("interaction", "turn", 2n);
    try {
      releaseActiveRunStream(first);
      const response = resumeActiveRunStream("interaction", "turn", 2n);
      assert.equal(response?.headers.get("x-agent-attempt-epoch"), "2");
      await response?.body?.cancel();
    } finally {
      releaseActiveRunStream(next);
    }
  } finally {
    releaseActiveRunStream(first);
  }
});

test("disconnecting one subscriber never cancels the active Run stream", async () => {
  const active = new ActiveRunStream("session", "run", 1n);
  active.publish({ type: "start", messageId: "assistant" });
  const disconnected = active.subscribe().getReader();
  await disconnected.cancel();

  active.publish({ type: "text-start", id: "text" });
  active.publish({ type: "text-delta", id: "text", delta: "still running" });
  const resumed = active.subscribe().getReader();
  assert.deepEqual((await resumed.read()).value, { type: "start", messageId: "assistant" });
  assert.deepEqual((await resumed.read()).value, { type: "text-start", id: "text" });
  assert.deepEqual((await resumed.read()).value, { type: "text-delta", id: "text", delta: "still running" });
  active.close();
});

test("projection failure finalizes the owner before cancelling its producer", async () => {
  const events: string[] = [];
  const output = (async function* () {
    yield "invalid";
  })();
  const source = new ReadableStream<UIMessageChunk>({
    start(controller) {
      controller.enqueue({ type: "start", messageId: "assistant" });
      controller.enqueue({ type: "tool-output-available", toolCallId: "tool", output } as UIMessageChunk);
    },
    cancel() {
      events.push("cancel");
    },
  });
  const active = new ActiveRunStream("session", "run", 1n);

  await assert.rejects(
    active.consume(source, async () => {
      events.push("finalize");
    }),
    /could not be cloned/,
  );
  assert.deepEqual(events, ["finalize", "cancel"]);

  const replay = active.subscribe().getReader();
  assert.deepEqual((await replay.read()).value, { type: "start", messageId: "assistant" });
  assert.deepEqual((await replay.read()).value, { type: "error", errorText: "模型调用失败，请稍后重试。" });
  assert.equal((await replay.read()).done, true);
});

test("the official SDK consumer rebuilds the snapshot and continues the live text part", async () => {
  const active = new ActiveRunStream("session", "run", 1n);
  active.publish({ type: "start", messageId: "assistant", messageMetadata: { status: "streaming" } });
  active.publish({ type: "start-step" });
  active.publish({ type: "text-start", id: "text" });
  active.publish({ type: "text-delta", id: "text", delta: "snapshot" });

  const messages = readUIMessageStream<UIMessage>({ stream: active.subscribe() });
  queueMicrotask(() => {
    active.publish({ type: "text-delta", id: "text", delta: " + live" });
    active.publish({ type: "text-end", id: "text" });
    active.publish({ type: "finish", finishReason: "stop", messageMetadata: { status: "completed" } });
    active.close();
  });
  let final: UIMessage | undefined;
  for await (const message of messages) final = message;

  assert.equal(final?.id, "assistant");
  assert.deepEqual(final?.metadata, { status: "completed" });
  assert.equal(final?.parts[0]?.type, "step-start");
  assert.deepEqual(final?.parts[1], {
    type: "text",
    text: "snapshot + live",
    state: "done",
    providerMetadata: undefined,
  });
});

test("a Bash approval remains actionable after replaying the active snapshot", async () => {
  const projection = new ActiveStreamProjection();
  projection.apply({ type: "start", messageId: "assistant" });
  projection.apply({ type: "start-step" });
  projection.apply({
    type: "tool-input-available",
    toolCallId: "bash-call",
    toolName: "Bash",
    input: { command: "git status" },
    dynamic: true,
  });
  projection.apply({
    type: "tool-approval-request",
    approvalId: "approval",
    toolCallId: "bash-call",
    reason: "workspace write",
  });
  const replay = new ReadableStream<UIMessageChunk>({
    start(controller) {
      projection.snapshot().forEach((chunk) => controller.enqueue(chunk));
      controller.close();
    },
  });
  let final: UIMessage | undefined;
  for await (const message of readUIMessageStream<UIMessage>({ stream: replay })) final = message;

  assert.equal(final?.parts[0]?.type, "step-start");
  const approval = final?.parts[1] as
    | { type: string; toolName: string; toolCallId: string; state: string; input: unknown; approval?: unknown }
    | undefined;
  assert.deepEqual(
    approval && {
      type: approval.type,
      toolName: approval.toolName,
      toolCallId: approval.toolCallId,
      state: approval.state,
      input: approval.input,
      approval: approval.approval,
    },
    {
      type: "dynamic-tool",
      toolName: "Bash",
      toolCallId: "bash-call",
      state: "approval-requested",
      input: { command: "git status" },
      approval: { id: "approval", requestReason: "workspace write" },
    },
  );
});

test("reset arriving during snapshot replay reaches the SDK in wire order", async () => {
  const active = new ActiveRunStream("session", "run", 1n);
  const chunks: UIMessageChunk[] = [
    { type: "start", messageId: "assistant" },
    { type: "start-step" },
    { type: "text-start", id: "text" },
    { type: "text-delta", id: "text", delta: "discarded" },
  ];
  chunks.forEach((chunk) => active.publish(chunk));
  const stream = active.subscribe();
  active.publish({ type: "reset-step" });
  active.close();
  let final: UIMessage | undefined;
  for await (const message of readUIMessageStream({ stream })) final = message;
  assert.deepEqual(final, await finalMessage([...chunks, { type: "reset-step" }]));
});

test("a reader stalled during snapshot replay cannot accumulate an unlimited tail", async () => {
  const active = new ActiveRunStream("session", "run", 1n);
  active.publish({ type: "start", messageId: "assistant" });
  active.publish({ type: "text-start", id: "text" });
  const reader = active.subscribe().getReader();
  for (let index = 0; index < 10000; index++) active.publish({ type: "text-delta", id: "text", delta: "x" });
  active.close();
  await assert.rejects(async () => {
    while (!(await reader.read()).done) {
      /* drain the initial snapshot */
    }
  }, /fell behind/);
});

test("an active page-tool POST cannot give a duplicate submitter a second execution stream", async () => {
  const active = registerActiveRunStream("ui-session", "ui-run", 1n);
  try {
    const observer = duplicateActiveRunResponse("ui-session", "ui-run", 1n, true);
    assert.equal(observer.status, 409);
    assert.equal(observer.headers.get("x-agent-run-state"), "active-detached");
    assert.equal(observer.headers.get("x-agent-attempt-epoch"), "1");
    const ordinary = duplicateActiveRunResponse("ui-session", "ui-run", 1n, false);
    assert.equal(ordinary.status, 200);
    assert.equal(ordinary.headers.get("x-agent-attempt-epoch"), "1");
    await ordinary.body?.cancel();
  } finally {
    releaseActiveRunStream(active);
  }
});

test("a reader attached before journal replay receives the whole prefix and the next page call", async () => {
  const active = new ActiveRunStream("session", "turn", 9n);
  const response = activeRunStreamResponse(active);
  const stalled = active.subscribe().getReader();
  const body = (async () => {
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    for (;;) {
      const next = await reader.read();
      if (next.done) return text;
      text += next.value;
      // The HTTP writer must wait for drain after a large tool result.
      if (next.value.length > 65536) await setImmediate();
    }
  })();
  const source = createUIMessageStream({
    execute: async ({ writer }) => {
      await Promise.resolve();
      writer.write({ type: "start", messageId: "turn" });
      for (let index = 0; index < 7; index++) {
        writer.write({ type: "start-step" });
        const id = String(index);
        writer.write({ type: "reasoning-start", id });
        writer.write({ type: "reasoning-delta", id, delta: "progress" });
        writer.write({ type: "reasoning-end", id });
        writer.write({ type: "text-start", id });
        writer.write({ type: "text-delta", id, delta: "done" });
        writer.write({ type: "text-end", id });
        writer.write({ type: "tool-input-available", toolCallId: id, toolName: "act", input: {} });
        writer.write({ type: "tool-output-available", toolCallId: id, output: index === 3 ? "x".repeat(90000) : "ok" });
      }
      await setImmediate();
      writer.write({ type: "tool-input-available", toolCallId: "pending", toolName: "act", input: {} });
      writer.write({ type: "finish", finishReason: "tool-calls" });
    },
  });
  const [events] = await Promise.all([body, active.consume(source)]);
  assert.equal(events.match(/"type":"tool-output-available"/g)?.length, 7);
  assert.equal(events.match(/"toolCallId":"pending"/g)?.length, 1);
  assert.match(events, /\[DONE\]/);
  assert.equal((await stalled.read()).value?.type, "start");
  await assert.rejects(stalled.read(), /fell behind/);
});
