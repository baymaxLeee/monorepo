import { useChat } from "@ai-sdk/react";
import * as canvas from "@repo/api/canvas";
import * as chatApi from "@repo/api/chat";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { UIMessageChunk } from "ai";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { ChatUIMessage } from "../lib/chat-message";
import { ConversationProductContext } from "../lib/product";
import { useConversationChat } from "./useConversationChat";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  cancel: vi.fn(),
  reconnect: vi.fn(),
  respond: vi.fn(),
  select: vi.fn(),
  controller: null as ReadableStreamDefaultController<UIMessageChunk> | null,
  action: vi.fn(),
  activity: vi.fn(),
  send: vi.fn(),
  pending: null as { body: Record<string, unknown>; messages: ChatUIMessage[] } | null,
  retry: vi.fn(),
  auth: vi.fn(),
  transportFetch: null as typeof fetch | null,
}));
vi.mock("@repo/api", () => ({ authFetch: mocks.auth }));
vi.mock("@repo/api/canvas", () => ({
  getConversation: mocks.fetch,
  respondToConversationInteraction: mocks.respond,
  selectConversationHistory: mocks.select,
  cancelConversationAgentRun: mocks.cancel,
}));
function ChatHost({ children }: { children: ReactNode }) {
  return (
    <ConversationProductContext.Provider value={{ product: "chat", api: chatApi, onSummary: mocks.activity }}>
      {children}
    </ConversationProductContext.Provider>
  );
}
function CanvasHost({ children }: { children: ReactNode }) {
  return (
    <ConversationProductContext.Provider value={{ product: "canvas", api: canvas }}>
      {children}
    </ConversationProductContext.Provider>
  );
}
vi.mock("@repo/api/chat", () => ({
  getConversation: mocks.fetch,
  respondToConversationInteraction: mocks.respond,
  selectConversationHistory: mocks.select,
  cancelConversationAgentRun: mocks.cancel,
}));
vi.mock("@repo/design-system", () => ({ toast: { add: vi.fn() } }));
vi.mock("../lib/transport", () => ({
  createConversationTransport: (_id: string, options: { fetch?: typeof fetch }) => {
    mocks.transportFetch = options.fetch ?? null;
    return {
      reconnectToStream: mocks.reconnect,
      getPendingRequest: () => mocks.pending,
      prepareRetry: mocks.retry,
      clearPendingRequest: () => {
        mocks.pending = null;
      },
      sendMessages: (...args: unknown[]) => mocks.send(...args) as Promise<ReadableStream<UIMessageChunk>>,
    };
  },
}));
vi.mock("../store/useChatStore", () => {
  const store = {
    setTraceRun: mocks.action,
    clearTraceRun: mocks.action,
    bumpTraceRefresh: mocks.action,
  };
  return { useChatStore: (select: (s: typeof store) => unknown) => select(store) };
});
beforeEach(() => {
  mocks.respond.mockReset();
  mocks.controller = null;
  mocks.pending = null;
  mocks.send.mockReset();
  mocks.send.mockImplementation(
    async () =>
      new ReadableStream<UIMessageChunk>({
        start(controller) {
          mocks.controller = controller;
        },
      }),
  );
  mocks.retry.mockReset();
  mocks.auth.mockReset();
  mocks.activity.mockReset();
  mocks.transportFetch = null;
  mocks.fetch.mockReset();
  mocks.reconnect.mockReset();
  mocks.fetch.mockResolvedValue({
    id: "one",
    title: "Conversation",
    messages: [],
    attachments: [],
    interaction_bindings: [],
    active_run_id: null,
    revision: 0,
  });
  mocks.cancel.mockReset().mockResolvedValue({ cancelled: true, status: "cancelled" });
  mocks.reconnect.mockResolvedValue(null);
  mocks.select.mockReset();
});
afterEach(() => vi.useRealTimers());
async function mount() {
  const renders = vi.fn();
  const view = renderHook(
    () => {
      renders();
      return useConversationChat("one");
    },
    { wrapper: ChatHost },
  );
  await waitFor(() => expect(view.result.current.loading).toBe(false));
  expect(view.result.current.issue).toBeNull();
  renders.mockClear();
  return { ...view, renders };
}
async function chunk(value: UIMessageChunk) {
  await act(async () => {
    mocks.controller!.enqueue(value);
  });
}

test.each([false, true])("AI SDK title notification updates an automatic title only (custom=%s)", async (custom) => {
  mocks.fetch.mockResolvedValue({
    id: "one",
    interaction_bindings: [],
    title: custom ? "手动命名" : "新对话",
    has_custom_title: custom,
    messages: [],
    attachments: [],
    active_run_id: null,
    revision: 0,
  });
  const view = await mount();
  const chat = view.result.current.chat;
  await act(async () => {
    void chat.sendMessage({ text: "测试工具" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  await chunk({ type: "data-conversation-title", data: { title: "测试工具" }, transient: true });
  expect(view.result.current.detail?.title).toBe(custom ? "手动命名" : "测试工具");
  expect(
    chat.messages.flatMap((message) => message.parts).some((part) => part.type === "data-conversation-title"),
  ).toBe(false);
  expect(mocks.activity.mock.calls.some(([, update]) => update.title === "测试工具")).toBe(!custom);
  await act(async () => {
    mocks.controller!.close();
  });
});

test.each([false, true])(
  "MCP snapshots update one SDK tool part without resuming or rendering the owner (dynamic=%s)",
  async (dynamic) => {
    const view = await mount();
    const chat = view.result.current.chat;
    let sent: Promise<void>;
    await act(async () => {
      sent = chat.sendMessage({ text: "查询资料" });
    });
    const toolCallId = "lookup";
    const toolMetadata = { agent: { execution: "inline", source: "mcp" } };
    await chunk({ type: "start", messageId: "assistant" });
    await chunk({
      type: "tool-input-available",
      toolName: "mcp__library__read",
      toolCallId,
      input: {},
      toolMetadata,
      dynamic,
    });
    view.renders.mockClear();
    for (const progress of [0, 1, 2]) {
      const output = { ok: true, status: "running", progress: { progress, total: 2, message: `读取 ${progress}` } };
      await chunk({ type: "tool-output-available", toolCallId, preliminary: true, output });
      expect(chat.messages.at(-1)?.parts).toEqual([
        expect.objectContaining({ toolCallId, toolMetadata, state: "output-available", preliminary: true, output }),
      ]);
      expect(chat.status).toBe("streaming");
      expect(mocks.send).toHaveBeenCalledOnce();
      expect(mocks.fetch).toHaveBeenCalledOnce();
      expect(mocks.reconnect).not.toHaveBeenCalled();
      expect(mocks.respond).not.toHaveBeenCalled();
    }
    expect(view.renders).not.toHaveBeenCalled();
    const result = { ok: true, status: "completed", data: { content: [] } };
    await chunk({ type: "tool-output-available", toolCallId, output: result });
    const parts = chat.messages.at(-1)?.parts;
    expect(parts).toEqual([expect.objectContaining({ toolCallId, state: "output-available", output: result })]);
    expect(parts?.[0]).not.toMatchObject({ preliminary: true });
    await chunk({ type: "finish", finishReason: "stop" });
    await act(async () => {
      mocks.controller!.close();
      await sent!;
    });
    expect(chat.status).toBe("ready");
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.reconnect).not.toHaveBeenCalled();
    expect(mocks.respond).not.toHaveBeenCalled();
  },
);

test("real SDK text deltas update the Chat instance without rendering its owner", async () => {
  const view = await mount();
  const chat = view.result.current.chat;
  let sent: Promise<void>;
  await act(async () => {
    sent = chat.sendMessage({ text: "hello" });
  });
  await chunk({
    type: "start",
    messageId: "assistant",
    messageMetadata: {
      runId: "assistant",
      providerId: "provider",
      model: "model",
      status: "streaming",
      historyRevision: 1,
    },
  });
  await chunk({ type: "text-start", id: "text" });
  for (let i = 0; i < 10; i++) await chunk({ type: "text-delta", id: "text", delta: "token" });
  expect(chat.messages.at(-1)?.parts).toContainEqual(expect.objectContaining({ text: "token".repeat(10) }));
  expect(view.renders).not.toHaveBeenCalled();
  expect(view.result.current.chat).toBe(chat);
  await chunk({ type: "text-end", id: "text" });
  await chunk({ type: "finish", messageMetadata: { status: "completed" } });
  const streamed = chat.messages;
  mocks.fetch.mockResolvedValueOnce({
    id: "one",
    revision: 1,
    active_run_id: null,
    interaction_bindings: [],
    messages: streamed.map(({ id, role, parts, metadata }) => ({
      id: role === "user" ? "journal-delivery" : id,
      role,
      content: {
        parts,
        ...(metadata && { metadata: { ...metadata, responseId: "provider-response", durationMs: 100 } }),
      },
    })),
  });
  await act(async () => {
    mocks.controller!.close();
    await sent!;
  });
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(chat.messages).toBe(streamed);
  expect(chat.messages.at(-1)?.parts).toEqual(streamed.at(-1)?.parts);
  expect(view.result.current.issue).toBeNull();
});

test.each(["ask_user", "bash"] as const)(
  "after a %s response the same page streams the newer attempt",
  async (tool) => {
    const approval = tool === "bash";
    mocks.fetch.mockResolvedValueOnce({
      id: "one",
      revision: 1,
      messages: [],
      interaction_bindings: [
        {
          source_session_id: "session",
          assistant_message_id: "turn",
          tool_call_id: "call",
          interaction_id: "interaction",
          subject_revision: 1,
          idempotency_key: "response",
          status: "open",
          request: { kind: approval ? "approval" : "question", prompt: "Continue?" },
          ...(approval && { approval_options: { accept_option_id: "accept", decline_option_id: "deny" } }),
        },
      ],
    });
    const view = await mount();
    const chat = view.result.current.chat;
    let sent!: Promise<void>;
    await act(async () => {
      sent = chat.sendMessage({ text: "hello" });
      mocks.auth.mockResolvedValueOnce(
        new Response(null, {
          headers: { "x-agent-run-id": "turn", "x-agent-attempt-epoch": "1" },
        }),
      );
      await mocks.transportFetch!("/stream", { method: "POST" });
    });
    await chunk({ type: "start", messageId: "turn" });
    await chunk({ type: "tool-input-available", toolName: tool, toolCallId: "call", input: {} });
    if (approval) await chunk({ type: "tool-approval-request", toolCallId: "call", approvalId: "interaction" });
    mocks.respond.mockResolvedValueOnce({ outcome: "applied" });
    const controller = view.result.current.interactionController;
    await act(() =>
      controller.submit(
        controller.bindingsFor("turn", "call")[0]!,
        approval ? { optionId: "accept" } : { data: { answers: { choice: { answers: ["yes"] } } } },
      ),
    );
    expect(mocks.reconnect).not.toHaveBeenCalled();
    await chunk({ type: "finish", finishReason: "tool-calls" });
    mocks.fetch.mockResolvedValueOnce({
      id: "one",
      interaction_bindings: [],
      revision: 4,
      active_run_id: "turn",
      active_attempt_epoch: "2",
      messages: [],
    });
    let tail!: ReadableStreamDefaultController<UIMessageChunk>;
    mocks.reconnect.mockResolvedValueOnce(
      new ReadableStream<UIMessageChunk>({
        start(controller) {
          tail = controller;
        },
      }),
    );
    await act(async () => {
      mocks.controller!.close();
      await sent;
    });
    expect(mocks.reconnect).toHaveBeenCalledTimes(1);
    await act(async () => {
      tail.enqueue({ type: "start", messageId: "turn" });
      tail.enqueue({ type: "text-start", id: "text" });
      tail.enqueue({ type: "text-delta", id: "text", delta: "continued" });
    });
    expect(chat.messages.at(-1)?.parts).toContainEqual(expect.objectContaining({ text: "continued" }));
    expect(chat.status).toBe("streaming");
    await act(async () => {
      tail.close();
    });
  },
);

test("a completed Turn preserves prior messages and reconnects to the Kernel-claimed queued Turn", async () => {
  const view = await mount();
  const chat = view.result.current.chat;
  let sent: Promise<void>;
  await act(async () => {
    sent = chat.sendMessage({ text: "first task" });
  });
  await chunk({ type: "start", messageId: "first-assistant" });
  await chunk({ type: "text-start", id: "first-text" });
  await chunk({ type: "text-delta", id: "first-text", delta: "first answer" });
  await chunk({ type: "text-end", id: "first-text" });
  await chunk({ type: "finish" });
  const finished = chat.messages;
  mocks.fetch.mockResolvedValueOnce({
    id: "one",
    interaction_bindings: [],
    title: "Conversation",
    revision: 4,
    attachments: [],
    active_run_id: "queued-run",
    active_attempt_epoch: "1",
    messages: [
      ...chat.messages.map(({ id, role, parts }) => ({ id, role, content: { parts } })),
      {
        id: "queued-user",
        role: "user",
        status: "ok",
        created_at: "2026-12-02T00:00:00Z",
        content: { version: 2, parts: [{ type: "text", text: "queued task" }] },
      },
      { id: "queued-run", role: "assistant", content: { parts: [{ type: "text", text: "already streaming" }] } },
    ],
  });
  await act(async () => {
    mocks.controller!.close();
    await sent!;
  });

  await waitFor(() => expect(view.result.current.activeRunId).toBe("queued-run"));
  expect(chat.messages).toContainEqual(
    expect.objectContaining({ id: "queued-user", parts: [{ type: "text", text: "queued task" }] }),
  );
  expect(chat.messages[1]).toBe(finished[1]);
  expect(chat.messages.at(-1)?.id).toBe("queued-user");
  expect(mocks.reconnect).toHaveBeenCalledOnce();
});

test("model retry data reports reconnect progress and clears after recovery", async () => {
  const view = await mount();
  await act(async () => {
    void view.result.current.chat.sendMessage({ text: "hello" });
  });
  await chunk({
    type: "data-model-retry",
    data: { state: "retrying", attempt: 2, maxAttempts: 5, reason: "dns" },
    transient: true,
  });
  expect(view.result.current.modelRetry).toEqual({ state: "retrying", attempt: 2, maxAttempts: 5, reason: "dns" });
  await chunk({
    type: "data-model-retry",
    data: { state: "recovered", attempt: 2, maxAttempts: 5, reason: "dns" },
    transient: true,
  });
  expect(view.result.current.modelRetry).toBeNull();
});

test("compaction is visible and context usage updates at the model-step boundary", async () => {
  const view = await mount();
  await act(async () => {
    void view.result.current.chat.sendMessage({ text: "hello" });
  });
  await chunk({
    type: "data-context-compaction",
    data: { state: "started", phase: "step" },
    transient: true,
  });
  expect(view.result.current.contextCompaction).toEqual({ state: "started", phase: "step" });
  await chunk({
    type: "data-context-usage",
    data: {
      contextWindow: 128_000,
      autoCompactAt: 115_200,
      usedTokens: 64_000,
      estimated: false,
      compacted: true,
      categories: [{ id: "conversation", tokens: 64_000 }],
    },
    transient: true,
  });
  expect(view.result.current.contextUsage?.usedTokens).toBe(64_000);
  await chunk({
    type: "data-context-compaction",
    data: { state: "completed", phase: "step" },
    transient: true,
  });
  expect(view.result.current.contextCompaction).toBeNull();
});

test("session settings notice clears only after the selected settings are captured by a model step", async () => {
  const view = await mount();
  await act(async () => {
    void view.result.current.chat.sendMessage({ text: "hello" });
  });
  await chunk({
    type: "data-session-settings",
    data: {
      providerId: "provider-2",
      reasoningEffort: "high",
      authorizationMode: "full-access",
      settingsRevision: "2",
      effectiveAt: "next-step",
    },
    transient: true,
  });
  expect(view.result.current.detail).toMatchObject({
    provider_id: "provider-2",
    reasoning_effort: "high",
    authorization_mode: "full-access",
  });
  expect(view.result.current.sessionSettingsNotice).toEqual(
    expect.objectContaining({ providerId: "provider-2", effectiveAt: "next-step" }),
  );
  await chunk({ type: "finish" });
  expect(view.result.current.sessionSettingsNotice).toEqual(
    expect.objectContaining({ providerId: "provider-2", effectiveAt: "next-step" }),
  );
  await chunk({
    type: "data-session-settings",
    data: {
      providerId: "provider-2",
      reasoningEffort: "high",
      authorizationMode: "full-access",
      settingsRevision: "2",
      effectiveAt: "current-step",
    },
    transient: true,
  } as UIMessageChunk);
  expect(view.result.current.sessionSettingsNotice).toBeNull();

  await chunk({
    type: "data-session-settings",
    data: {
      providerId: "provider-3",
      reasoningEffort: "max",
      authorizationMode: "ask-for-approval",
      settingsRevision: "3",
      effectiveAt: "next-step",
    },
    transient: true,
  });
  await chunk({
    type: "data-session-settings",
    data: {
      providerId: "provider-3",
      reasoningEffort: "max",
      authorizationMode: "ask-for-approval",
      settingsRevision: "2",
      effectiveAt: "current-step",
    },
    transient: true,
  });
  expect(view.result.current.sessionSettingsNotice).toEqual(
    expect.objectContaining({ providerId: "provider-3", effectiveAt: "next-step" }),
  );
  await chunk({
    type: "data-session-settings",
    data: {
      providerId: "provider-3",
      reasoningEffort: "max",
      authorizationMode: "ask-for-approval",
      settingsRevision: "3",
      effectiveAt: "current-step",
    },
    transient: true,
  });
  expect(view.result.current.sessionSettingsNotice).toBeNull();
});

test("a finished segment preserves the live tool call without replacing it from history", async () => {
  const view = await mount();
  let sent: Promise<void>;
  await act(async () => {
    sent = view.result.current.chat.sendMessage({ text: "question" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  await chunk({
    type: "tool-input-available",
    toolCallId: "ask",
    toolName: "ask_user",
    input: { question: "Which?" },
    toolMetadata: { agent: { execution: "client" } },
  });
  await chunk({ type: "finish" });
  mocks.fetch.mockResolvedValueOnce({
    id: "one",
    interaction_bindings: [],
    revision: 1,
    active_run_id: null,
    messages: view.result.current.chat.messages.map(({ id, role, parts }) => ({
      id,
      role,
      content: {
        parts: role === "assistant" ? [{ type: "text", text: "different persisted reply" }] : parts,
      },
    })),
  });
  await act(async () => {
    mocks.controller!.close();
    await sent!;
  });
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(view.result.current.issue).toBeNull();
  expect(view.result.current.chat.messages.at(-1)).toMatchObject({
    id: "assistant",
    parts: [expect.objectContaining({ toolCallId: "ask", state: "input-available" })],
  });
});

test("loading resumes a persisted run once; unmount disconnects without server cancellation", async () => {
  mocks.fetch.mockResolvedValue({
    id: "one",
    interaction_bindings: [],
    revision: 1,
    messages: [],
    attachments: [],
    active_run_id: "run",
  });
  const view = renderHook(
    () => {
      const owner = useConversationChat("one");
      useChat({
        chat: owner.chat,
        resume: !owner.loading && owner.resumeOnLoad,
      });
      return owner;
    },
    { wrapper: ChatHost },
  );
  await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledOnce());
  view.rerender();
  expect(mocks.reconnect).toHaveBeenCalledOnce();
  const stop = vi.spyOn(view.result.current.chat, "stop");
  view.unmount();
  expect(stop).toHaveBeenCalledOnce();
  expect(mocks.cancel).not.toHaveBeenCalled();
});

test("an idle hydrated conversation does not probe stream recovery", async () => {
  const view = renderHook(
    () => {
      const owner = useConversationChat("one");
      useChat({
        chat: owner.chat,
        resume: !owner.loading && owner.resumeOnLoad,
      });
      return owner;
    },
    { wrapper: ChatHost },
  );
  await waitFor(() => expect(view.result.current.loading).toBe(false));
  expect(mocks.reconnect).not.toHaveBeenCalled();
});

test("a detached active stream retries GET without polling the full conversation", async () => {
  const view = await mount();
  const historyReads = mocks.fetch.mock.calls.length;
  vi.useFakeTimers();
  mocks.auth.mockResolvedValueOnce(
    new Response(null, {
      status: 204,
      headers: {
        "x-agent-run-id": "detached-run",
        "x-agent-run-state": "active-detached",
        "x-agent-attempt-epoch": "2",
      },
    }),
  );
  await act(async () => {
    await mocks.transportFetch!("/api/chat-server/conversations/one/stream", { method: "GET" });
  });
  expect(view.result.current.activeRunId).toBe("detached-run");
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(mocks.reconnect).toHaveBeenCalledOnce();
  expect(mocks.fetch).toHaveBeenCalledTimes(historyReads);
});

test.each(["parked", "stopped", "unmounted"])("no automatic probe after a %s stream", async (state) => {
  const view = await mount();
  vi.useFakeTimers();
  let sent!: Promise<void>;
  await act(async () => {
    sent = view.result.current.chat.sendMessage({ text: "hello" });
  });
  await chunk({ type: "start", messageId: "run" });
  if (state === "parked") await chunk({ type: "finish", finishReason: "tool-calls" });
  mocks.fetch.mockResolvedValueOnce(runningDetail);
  await act(async () => {
    mocks.controller!.close();
    await sent;
  });
  expect(view.result.current.activeRunId).toBe("run");
  if (state === "unmounted") view.unmount();
  if (state === "stopped") {
    mocks.fetch.mockResolvedValueOnce(runningDetail);
    await act(async () => view.result.current.stopRun());
    expect(mocks.cancel).toHaveBeenCalledOnce();
  }
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(mocks.reconnect).not.toHaveBeenCalled();
});

test("a duplicate POST detached from its owner resumes instead of accepting an empty success stream", async () => {
  const view = await mount();
  const historyReads = mocks.fetch.mock.calls.length;
  vi.useFakeTimers();
  mocks.auth.mockResolvedValueOnce(
    new Response('{"code":"active_run_detached"}', {
      status: 409,
      headers: {
        "x-agent-run-id": "claimed-run",
        "x-agent-run-state": "active-detached",
        "x-agent-attempt-epoch": "3",
      },
    }),
  );
  await act(async () => {
    await mocks.transportFetch!("/api/chat-server/conversations/one/stream", { method: "POST" });
  });
  expect(view.result.current.activeRunId).toBe("claimed-run");
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(mocks.reconnect).toHaveBeenCalledOnce();
  expect(mocks.fetch).toHaveBeenCalledTimes(historyReads);
});

test("an admitted logical turn publishes conversation activity but a tool continuation does not", async () => {
  await mount();
  mocks.auth.mockResolvedValue(new Response(null, { status: 200 }));
  await act(async () => {
    await mocks.transportFetch!("/stream", {
      method: "POST",
      body: JSON.stringify({ trigger: "submit-message", message: { role: "user" } }),
    });
    await mocks.transportFetch!("/stream", {
      method: "POST",
      body: JSON.stringify({ trigger: "submit-message", message: { role: "assistant" } }),
    });
  });
  expect(mocks.activity).toHaveBeenCalledOnce();
  expect(mocks.activity).toHaveBeenCalledWith("one", { updatedAt: expect.any(String) });
});

test("a duplicate POST for a settled run reads its journal without attaching to another run", async () => {
  await mount();
  const reads = mocks.fetch.mock.calls.length;
  mocks.auth.mockResolvedValueOnce(
    new Response(null, {
      status: 409,
      headers: { "x-agent-run-id": "old", "x-agent-run-state": "settled" },
    }),
  );
  await act(async () => {
    await mocks.transportFetch!("/stream", { method: "POST" });
  });
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(reads + 1));
  expect(mocks.reconnect).not.toHaveBeenCalled();
});

test("an idle stream probe hydrates the terminal journal once", async () => {
  await mount();
  const historyReads = mocks.fetch.mock.calls.length;
  mocks.auth.mockResolvedValueOnce(new Response(null, { status: 204, headers: { "x-agent-run-state": "idle" } }));
  await act(async () => {
    await mocks.transportFetch!("/api/chat-server/conversations/one/stream", { method: "GET" });
  });
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(historyReads + 1));
});

test("history mutations stay gated until the authoritative history validates", async () => {
  let resolveHistory!: (value: unknown) => void;
  mocks.fetch.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveHistory = resolve;
    }),
  );
  const view = renderHook(() => useConversationChat("one"), { wrapper: ChatHost });
  expect(view.result.current.historyReady).toBe(false);
  expect(view.result.current.canStartHistoryMutation()).toBe(false);
  await act(async () => {
    resolveHistory({
      id: "one",
      interaction_bindings: [],
      revision: 0,
      messages: [],
      attachments: [],
      active_run_id: null,
    });
  });
  await waitFor(() => expect(view.result.current.historyReady).toBe(true));
  expect(view.result.current.canStartHistoryMutation()).toBe(true);
});

test("invalid initial history keeps all history mutations gated", async () => {
  mocks.fetch.mockResolvedValue({
    id: "one",
    interaction_bindings: [],
    revision: 0,
    messages: [{ id: "bad", role: "user", content: { parts: [{ type: "text", text: 42 }] } }],
    attachments: [],
    active_run_id: null,
  });
  const view = renderHook(() => useConversationChat("one"), { wrapper: ChatHost });
  await waitFor(() => expect(view.result.current.loading).toBe(false));
  expect(view.result.current.historyReady).toBe(false);
  expect(view.result.current.canStartHistoryMutation()).toBe(false);
  expect(view.result.current.issue?.kind).toBe("history");
});

test("history hydration preserves message metadata", async () => {
  mocks.fetch.mockResolvedValue({
    id: "one",
    interaction_bindings: [],
    messages: [
      {
        id: "assistant",
        role: "assistant",
        status: "ok",
        created_at: "2026-11-10T00:00:00Z",
        content: {
          version: 2,
          parts: [{ type: "text", text: "answer" }],
          metadata: {
            runId: "run-one",
            providerId: "provider",
            model: "model",
            responseId: "response",
            parentResponseId: null,
            status: "completed",
            historyRevision: 3,
          },
        },
      },
    ],
    attachments: [],
    active_run_id: null,
    revision: 3,
  });
  const view = await mount();
  expect(view.result.current.chat.messages[0]?.metadata).toEqual(
    expect.objectContaining({ runId: "run-one", responseId: "response", status: "completed" }),
  );
});

const runningDetail = {
  id: "one",
  interaction_bindings: [],
  revision: 1,
  messages: [],
  attachments: [],
  active_run_id: "run",
};

test("explicit stop cancels the server run and refreshes persisted messages", async () => {
  const view = await mount();
  mocks.fetch.mockResolvedValueOnce(runningDetail);
  const stop = vi.spyOn(view.result.current.chat, "stop");
  await act(async () => {
    await view.result.current.stopRun();
  });
  expect(stop).toHaveBeenCalledOnce();
  expect(mocks.cancel).toHaveBeenCalledWith("one", "run", { skipErrorNotify: true });
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
  expect(view.result.current.activeRunId).toBeNull();
});

test("stop discovers and cancels a run claimed before response headers arrived", async () => {
  const view = await mount();
  mocks.fetch
    .mockResolvedValueOnce({
      id: "one",
      interaction_bindings: [],
      revision: 1,
      messages: [],
      attachments: [],
      active_run_id: "server-run",
    })
    .mockResolvedValueOnce({
      id: "one",
      interaction_bindings: [],
      revision: 1,
      messages: [],
      attachments: [],
      active_run_id: null,
    });
  await act(async () => {
    await view.result.current.stopRun();
  });
  expect(mocks.cancel).toHaveBeenCalledWith("one", "server-run", { skipErrorNotify: true });
});

test("server cancellation failure still disconnects the local stream", async () => {
  const view = await mount();
  mocks.fetch.mockResolvedValueOnce(runningDetail);
  mocks.cancel.mockRejectedValueOnce(new Error("offline"));
  const stop = vi.spyOn(view.result.current.chat, "stop");
  await act(async () => {
    await view.result.current.stopRun();
  });
  expect(stop).toHaveBeenCalledOnce();
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(view.result.current.issue?.kind).toBe("cancel");
});

test("network disconnect preserves the partial reply and authoritative active run", async () => {
  const view = await mount();
  const chat = view.result.current.chat;
  let sent: Promise<void>;
  await act(async () => {
    sent = chat.sendMessage({ text: "hello" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  await chunk({ type: "text-start", id: "text" });
  await chunk({ type: "text-delta", id: "text", delta: "partial answer" });
  mocks.fetch.mockResolvedValue({
    id: "one",
    interaction_bindings: [],
    revision: 1,
    messages: [],
    attachments: [],
    active_run_id: "run",
  });
  await act(async () => {
    mocks.controller!.error(new TypeError("fetch failed"));
    await sent!;
  });
  expect(chat.messages.at(-1)?.parts ?? []).toContainEqual(expect.objectContaining({ text: "partial answer" }));
  expect(view.result.current.detail?.active_run_id).not.toBeNull();
});

test("an SSE error for a failed Turn restores committed history and discards uncommitted tool previews", async () => {
  const view = await mount();
  const chat = view.result.current.chat;
  let sent!: Promise<void>;
  await act(async () => {
    sent = chat.sendMessage({ text: "try it" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  await chunk({ type: "tool-input-start", toolCallId: "preview", toolName: "bash" });
  await chunk({ type: "data-context-compaction", data: { state: "started", phase: "step" }, transient: true });
  mocks.fetch.mockResolvedValueOnce({
    id: "one",
    interaction_bindings: [],
    revision: 3,
    active_run_id: null,
    messages: [
      {
        id: "assistant",
        role: "assistant",
        status: "failed",
        content: {
          parts: [{ type: "step-start" }],
          metadata: {
            runId: "assistant",
            providerId: "provider",
            model: "model",
            status: "failed",
            historyRevision: 1,
          },
        },
      },
    ],
  });
  await act(async () => {
    mocks.controller!.enqueue({ type: "error", errorText: "model failed" });
    mocks.controller!.close();
    await sent;
  });
  await waitFor(() => expect(chat.messages.at(-1)?.metadata?.status).toBe("failed"));
  expect(chat.messages.at(-1)?.parts).toEqual([{ type: "step-start" }]);
  expect(view.result.current.contextCompaction).toBeNull();
  expect(view.result.current.issue).toEqual({ kind: "session", message: "model failed" });
  expect(view.result.current.canRetry).toBe(false);
  mocks.select.mockResolvedValue({
    id: "one",
    revision: 4,
    interaction_bindings: [],
    active_run_id: null,
    messages: [{ id: "other", role: "user", content: { parts: [{ type: "text", text: "另一条分支" }] } }],
  });
  await act(async () => view.result.current.selectHistory("other"));
  expect(view.result.current.issue).toBeNull();
  expect(mocks.send).toHaveBeenCalledOnce();
});

test.each([
  { level: "error", code: "model_retry_exhausted", message: "模型连接超时。已达到自动重试上限（5 次），请稍后再试。" },
  { level: "warning", code: "USER_TOKEN_QUOTA_RESERVED", message: "其他请求正在占用部分额度，请等它们结束后再试。" },
] as const)("a disconnect cannot mask the committed $code notice", async (notice) => {
  const view = await mount();
  const chat = view.result.current.chat;
  let sent!: Promise<void>;
  await act(async () => {
    sent = chat.sendMessage({ text: "hello" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  await chunk({ type: "start-step" });
  const metadata = {
    runId: "assistant",
    providerId: "provider",
    model: "model",
    status: "failed",
    historyRevision: 2,
    notice,
  };
  if (notice.level === "error") {
    await chunk({
      type: "data-model-retry",
      transient: true,
      data: { state: "failed", attempt: 5, maxAttempts: 5, reason: "timeout" },
    });
    await chunk({ type: "message-metadata", messageMetadata: metadata });
  }
  mocks.fetch.mockResolvedValueOnce({
    id: "one",
    interaction_bindings: [],
    revision: 2,
    active_run_id: null,
    messages: [
      { id: "assistant", role: "assistant", status: "failed", content: { parts: [{ type: "step-start" }], metadata } },
    ],
  });
  await act(async () => {
    mocks.controller!.error(new TypeError("fetch failed"));
    await sent;
  });
  await waitFor(() => expect(chat.status).toBe("ready"));
  expect(view.result.current.issue).toEqual(
    notice.level === "error" ? { kind: "session", message: notice.message } : null,
  );
  expect(chat.messages.at(-1)?.metadata?.notice).toEqual(notice);
  expect(view.result.current.modelRetry).toBeNull();
  expect(view.result.current.canRetry).toBe(false);
  expect(mocks.send).toHaveBeenCalledOnce();
});

test("a warning finishes the stream without retry or connection recovery", async () => {
  const view = await mount();
  const chat = view.result.current.chat;
  let sent!: Promise<void>;
  await act(async () => {
    sent = chat.sendMessage({ text: "try it" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  const metadata = {
    runId: "assistant",
    providerId: "provider",
    model: "model",
    status: "failed",
    historyRevision: 1,
    notice: { level: "warning", code: "USER_TOKEN_QUOTA_EXCEEDED", message: "当前额度不足" },
  };
  mocks.fetch.mockResolvedValueOnce({
    id: "one",
    interaction_bindings: [],
    revision: 3,
    active_run_id: null,
    messages: [
      {
        id: "assistant",
        role: "assistant",
        status: "failed",
        content: {
          parts: [{ type: "step-start" }],
          metadata,
        },
      },
    ],
  });
  await act(async () => {
    mocks.controller!.enqueue({
      type: "finish",
      finishReason: "other",
      messageMetadata: metadata,
    });
    mocks.controller!.close();
    await sent;
  });
  await waitFor(() => expect(chat.messages.at(-1)?.metadata).toEqual(metadata));
  expect(chat.status).toBe("ready");
  expect(view.result.current.issue).toBeNull();
  expect(mocks.send).toHaveBeenCalledOnce();
});
test("disconnect after server completion preserves streamed content until explicit resync", async () => {
  const view = await mount();
  const chat = view.result.current.chat;
  let sent!: Promise<void>;
  await act(async () => {
    sent = chat.sendMessage({ text: "hello" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  await chunk({ type: "text-start", id: "t" });
  await chunk({ type: "text-delta", id: "t", delta: "part" });
  mocks.fetch.mockResolvedValueOnce({
    id: "one",
    interaction_bindings: [],
    revision: 1,
    active_run_id: null,
    messages: [{ id: "assistant", role: "assistant", content: { parts: [{ type: "text", text: "complete" }] } }],
  });
  await act(async () => {
    mocks.controller!.error(new TypeError("fetch failed"));
    await sent;
  });
  await waitFor(() => expect(view.result.current.issue?.kind).toBe("connection"));
  expect(chat.messages.at(-1)?.parts).toEqual([{ type: "text", text: "part", state: "streaming" }]);
  expect(mocks.reconnect).not.toHaveBeenCalled();
});

test("a live approval hydrates its binding and submits without reconnecting the running command", async () => {
  const view = await mount();
  const chat = view.result.current.chat;
  let sent!: Promise<void>;
  await act(async () => {
    sent = chat.sendMessage({ text: "curl example.com" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  await chunk({
    type: "tool-input-available",
    toolName: "bash",
    toolCallId: "bash",
    input: { command: "curl example.com" },
  });
  await chunk({ type: "tool-approval-request", toolCallId: "bash", approvalId: "network" });
  await chunk({
    type: "data-interaction-binding",
    transient: true,
    data: {
      sourceSessionId: "8f3dd6be-99dd-4f34-b3e7-0f3ddb7ee299",
      assistantMessageId: "assistant",
      toolCallId: "bash",
      interactionId: "network",
      status: "open",
      request: { kind: "approval", prompt: "Allow?" },
      subjectRevision: 1,
      idempotencyKey: "respond",
      approvalOptions: { acceptOptionId: "accept", declineOptionId: "decline" },
    },
  });
  const controller = view.result.current.interactionController;
  const binding = controller.bindingsFor("assistant", "bash")[0]!;
  mocks.respond.mockResolvedValueOnce({ outcome: "applied" });
  await act(() => controller.submit(binding, { optionId: "accept" }));
  expect(mocks.respond).toHaveBeenCalledWith("one", "network", {
    source_session_id: "8f3dd6be-99dd-4f34-b3e7-0f3ddb7ee299",
    subject_revision: 1,
    idempotency_key: "respond",
    value: { optionId: "accept" },
  });
  expect(mocks.reconnect).not.toHaveBeenCalled();
  await act(async () => {
    mocks.controller!.close();
    await sent;
  });
});

test("a committed live ask_user binding becomes actionable without a detail poll", async () => {
  const view = await mount();
  const interactionId = `interaction_${"a".repeat(64)}`;
  await act(async () => {
    void view.result.current.chat.sendMessage({ text: "need a decision" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  await chunk({
    type: "data-interaction-binding",
    transient: true,
    data: {
      sourceSessionId: "session",
      assistantMessageId: "assistant",
      toolCallId: "question",
      interactionId,
      status: "open",
      request: { kind: "question", prompt: "Continue?" },
      subjectRevision: 1,
      idempotencyKey: "respond",
    },
  });
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  expect(view.result.current.interactionController.bindingsFor("assistant", "question")[0]).toEqual(
    expect.objectContaining({ interactionId, status: "open" }),
  );
});

test("a committed settlement retires only its matching live interaction binding", async () => {
  const view = await mount();
  await act(async () => {
    void view.result.current.chat.sendMessage({ text: "need a decision" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  const binding = {
    sourceSessionId: "child",
    assistantMessageId: "assistant",
    toolCallId: "question",
    interactionId: "interaction",
    subjectRevision: 1,
    idempotencyKey: "respond",
    request: { kind: "question", prompt: "Continue?" },
  } as const;
  await chunk({ type: "data-interaction-binding", transient: true, data: { ...binding, status: "open" } });
  expect(view.result.current.interactionController.bindingsFor("assistant", "question")).toHaveLength(1);
  await chunk({ type: "data-interaction-binding", transient: true, data: { ...binding, status: "settled" } });
  expect(view.result.current.interactionController.bindingsFor("assistant", "question")).toEqual([]);
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});

test("parallel child approvals sharing one spawn card remain independently actionable", async () => {
  const view = await mount();
  await act(async () => {
    void view.result.current.chat.sendMessage({ text: "delegate in parallel" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  const shared = {
    assistantMessageId: "assistant",
    toolCallId: "spawn",
    status: "open" as const,
    request: { kind: "approval" as const, prompt: "Allow?" },
    approvalOptions: { acceptOptionId: "accept", declineOptionId: "decline" },
  };
  await chunk({
    type: "data-interaction-binding",
    transient: true,
    data: {
      ...shared,
      sourceSessionId: "child-a",
      interactionId: "approval",
      subjectRevision: 1,
      idempotencyKey: "respond-a",
    },
  });
  await chunk({
    type: "data-interaction-binding",
    transient: true,
    data: {
      ...shared,
      sourceSessionId: "child-b",
      interactionId: "approval",
      subjectRevision: 1,
      idempotencyKey: "respond-b",
    },
  });

  expect(view.result.current.interactionController.bindingsFor("assistant", "spawn")).toEqual([
    expect.objectContaining({ sourceSessionId: "child-a", idempotencyKey: "respond-a" }),
    expect.objectContaining({ sourceSessionId: "child-b", idempotencyKey: "respond-b" }),
  ]);
});

test.each(["stale", "conflict", "refused"] as const)(
  "Runtime response %s retires only its exact binding",
  async (outcome) => {
    mocks.fetch.mockResolvedValueOnce({
      id: "one",
      revision: 1,
      messages: [],
      interaction_bindings: [
        {
          source_session_id: "session",
          assistant_message_id: "assistant",
          tool_call_id: "tool",
          interaction_id: "permission",
          subject_revision: 3,
          idempotency_key: "respond",
          status: "open",
          request: { kind: "permission-grant", prompt: "Allow?" },
          approval_options: { accept_option_id: "yes", decline_option_id: "no" },
        },
      ],
    });
    if (outcome === "conflict")
      mocks.respond.mockRejectedValueOnce(Object.assign(new Error("stale"), { code: "interaction_response_stale" }));
    else mocks.respond.mockResolvedValueOnce({ outcome });
    const view = await mount();
    const controller = view.result.current.interactionController;
    const binding = controller.bindingsFor("assistant", "tool")[0]!;
    await act(() => controller.submit(binding, { optionId: binding.approvalOptions!.declineOptionId }));
    expect(mocks.respond).toHaveBeenCalledWith("one", "permission", {
      source_session_id: "session",
      subject_revision: 3,
      idempotency_key: "respond",
      value: { optionId: "no" },
    });
    expect(mocks.reconnect).toHaveBeenCalledTimes(outcome === "refused" ? 1 : 0);
    expect(await controller.submit(binding, { optionId: "no" })).toBe(false);
  },
);

test("a delayed persistence refresh cannot replace a disconnected Chat's messages", async () => {
  const view = await mount();
  let resolve!: (value: unknown) => void;
  mocks.fetch.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const chat = view.result.current.chat;
  let sent: Promise<void>;
  await act(async () => {
    sent = chat.sendMessage({ text: "hello" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  await chunk({ type: "text-start", id: "text" });
  await chunk({ type: "text-delta", id: "text", delta: "live" });
  await chunk({ type: "text-end", id: "text" });
  await chunk({ type: "finish" });
  await act(async () => {
    mocks.controller!.close();
    await sent!;
  });
  view.unmount();
  await act(async () => {
    resolve({ id: "one", interaction_bindings: [], messages: [], attachments: [] });
  });
  expect(chat.messages.at(-1)?.parts).toContainEqual(expect.objectContaining({ text: "live" }));
});

test("a delayed finish refresh cannot overwrite a newer local operation", async () => {
  const view = await mount();
  let resolveRefresh!: (value: unknown) => void;
  mocks.fetch.mockReturnValueOnce(
    new Promise((done) => {
      resolveRefresh = done;
    }),
  );
  const chat = view.result.current.chat;
  let first: Promise<void>;
  await act(async () => {
    first = chat.sendMessage({ text: "first" });
  });
  await chunk({ type: "start", messageId: "first-assistant" });
  await chunk({ type: "text-start", id: "first-text" });
  await chunk({ type: "text-delta", id: "first-text", delta: "first answer" });
  await chunk({ type: "text-end", id: "first-text" });
  await chunk({ type: "finish" });
  await act(async () => {
    mocks.controller!.close();
    await first!;
  });

  await act(async () => {
    void chat.sendMessage({ text: "second" });
  });
  const hasSecondMessage = () =>
    chat.messages.some((message) => message.parts.some((part) => part.type === "text" && part.text === "second"));
  await waitFor(() => expect(hasSecondMessage()).toBe(true));
  await act(async () => {
    resolveRefresh({
      id: "one",
      interaction_bindings: [],
      revision: 1,
      attachments: [],
      active_run_id: null,
      messages: [
        {
          id: "first-user",
          role: "user",
          status: "ok",
          created_at: "2026-11-10T00:00:00Z",
          content: { version: 2, parts: [{ type: "text", text: "first" }] },
        },
      ],
    });
    await Promise.resolve();
  });

  expect(hasSecondMessage()).toBe(true);
});

test("history selection replaces the SDK snapshot without executing a run", async () => {
  mocks.fetch.mockResolvedValue({
    id: "one",
    interaction_bindings: [],
    title: "Conversation",
    revision: 3,
    messages: [],
    branches: [],
    attachments: [],
    active_run_id: null,
  });
  mocks.select.mockResolvedValue({
    id: "one",
    interaction_bindings: [],
    title: "Conversation",
    revision: 4,
    messages: [
      {
        id: "candidate",
        role: "assistant",
        status: "ok",
        created_at: "2026-11-10T00:00:00Z",
        content: { version: 2, parts: [{ type: "text", text: "candidate answer" }] },
      },
    ],
    branches: [],
    attachments: [],
    active_run_id: null,
  });
  const view = await mount();

  await act(async () => view.result.current.selectHistory("candidate-leaf"));

  expect(mocks.select).toHaveBeenCalledWith("one", { leaf_message_id: "candidate-leaf", expected_revision: 3 });
  expect(view.result.current.chat.messages[0]?.id).toBe("candidate");
  expect(mocks.controller).toBeNull();
});

test("a delayed history selection cannot overwrite a newer local run", async () => {
  mocks.fetch.mockResolvedValue({
    id: "one",
    interaction_bindings: [],
    title: "Conversation",
    revision: 3,
    messages: [],
    branches: [],
    attachments: [],
    active_run_id: null,
  });
  let resolveSelection!: (value: unknown) => void;
  mocks.select.mockReturnValue(
    new Promise((resolve) => {
      resolveSelection = resolve;
    }),
  );
  const view = await mount();
  let selection: Promise<void>;
  await act(async () => {
    selection = view.result.current.selectHistory("old-leaf");
    void view.result.current.chat.sendMessage({ text: "new operation" });
  });
  await act(async () => {
    resolveSelection({
      id: "one",
      interaction_bindings: [],
      revision: 4,
      messages: [],
      branches: [],
      attachments: [],
      active_run_id: null,
    });
    await selection!;
  });

  expect(
    view.result.current.chat.messages.some((message) =>
      message.parts.some((part) => part.type === "text" && part.text === "new operation"),
    ),
  ).toBe(true);
});

test("a pending history selection gates mutations and cannot replace a changed local snapshot", async () => {
  mocks.fetch.mockResolvedValue({
    id: "one",
    interaction_bindings: [],
    title: "Conversation",
    revision: 3,
    messages: [],
    branches: [],
    attachments: [],
    active_run_id: null,
  });
  let resolveSelection!: (value: unknown) => void;
  mocks.select.mockReturnValue(
    new Promise((resolve) => {
      resolveSelection = resolve;
    }),
  );
  const view = await mount();
  let selection!: Promise<void>;
  await act(async () => {
    selection = view.result.current.selectHistory("old-leaf");
  });
  expect(view.result.current.historyMutationPending).toBe(true);
  expect(view.result.current.canStartHistoryMutation()).toBe(false);
  view.result.current.chat.messages = [{ id: "local", role: "user", parts: [{ type: "text", text: "new" }] }];
  await act(async () => {
    resolveSelection({
      id: "one",
      interaction_bindings: [],
      revision: 4,
      messages: [],
      branches: [],
      attachments: [],
      active_run_id: null,
    });
    await selection;
  });
  expect(view.result.current.chat.messages[0]?.id).toBe("local");
  expect(view.result.current.historyMutationPending).toBe(false);
});

test.each([{ cancelled: false, status: "cancelling" }, { cancelled: false }])(
  "cancellation remains unconfirmed until the server confirms the stop (%j)",
  async (response) => {
    const view = await mount();
    mocks.fetch.mockResolvedValueOnce(runningDetail).mockResolvedValueOnce(runningDetail);
    mocks.cancel.mockResolvedValueOnce(response);
    await act(async () => view.result.current.stopRun());
    expect(view.result.current.issue?.kind).toBe("cancel");
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    await act(async () => view.result.current.stopRun());
    expect(view.result.current.issue).toBeNull();
    expect(mocks.cancel).toHaveBeenCalledTimes(2);
  },
);

test("concurrent Stop actions submit one cancellation and allow a retry after failure", async () => {
  const view = await mount();
  mocks.fetch.mockResolvedValueOnce(runningDetail).mockResolvedValueOnce(runningDetail);
  const pending = Promise.withResolvers<{ cancelled: boolean }>();
  mocks.cancel.mockReturnValueOnce(pending.promise);
  let attempts!: Promise<void[]>;
  await act(async () => {
    attempts = Promise.all([view.result.current.stopRun(), view.result.current.stopRun()]);
  });
  expect(mocks.cancel).toHaveBeenCalledOnce();
  await act(async () => {
    pending.resolve({ cancelled: false });
    await attempts;
  });
  expect(view.result.current.issue?.kind).toBe("cancel");
  await act(async () => view.result.current.stopRun());
  expect(mocks.cancel).toHaveBeenCalledTimes(2);
  expect(view.result.current.issue).toBeNull();
});

test("retrying an unconfirmed stop cannot cancel the next active Turn", async () => {
  mocks.fetch.mockResolvedValue({ ...runningDetail, active_run_id: "first" });
  const view = await mount();
  mocks.cancel.mockResolvedValueOnce({ cancelled: false, status: "cancelling" });
  await act(async () => view.result.current.stopRun());
  expect(mocks.cancel).toHaveBeenCalledWith("one", "first", { skipErrorNotify: true });
  mocks.fetch.mockResolvedValue({ ...runningDetail, revision: 2, active_run_id: "second" });
  await act(async () => view.result.current.stopRun());
  expect(mocks.cancel).toHaveBeenCalledOnce();
  expect(view.result.current.activeRunId).toBe("second");
  expect(mocks.reconnect).toHaveBeenCalledOnce();
  expect(view.result.current.issue).toBeNull();
});

test("Stop synchronizes a Turn that already finished without posting another cancellation", async () => {
  mocks.fetch.mockResolvedValueOnce(runningDetail);
  const view = await mount();
  mocks.fetch.mockResolvedValue({ ...runningDetail, revision: 2, active_run_id: null });
  await act(async () => view.result.current.stopRun());
  expect(mocks.cancel).not.toHaveBeenCalled();
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  expect(view.result.current.activeRunId).toBeNull();
});

test("a failed refresh after a confirmed stop only offers history recovery", async () => {
  mocks.fetch.mockResolvedValueOnce(runningDetail);
  const view = await mount();
  mocks.fetch.mockResolvedValueOnce(runningDetail).mockRejectedValueOnce(new Error("offline"));
  await act(async () => view.result.current.stopRun());
  expect(mocks.cancel).toHaveBeenCalledOnce();
  expect(view.result.current.issue?.kind).toBe("history");
  expect(view.result.current.activeRunId).toBeNull();
});

test("a malformed history refresh preserves the valid SDK message snapshot", async () => {
  const view = await mount();
  view.result.current.chat.messages = [{ id: "user", role: "user", parts: [{ type: "text", text: "keep me" }] }];
  mocks.fetch.mockResolvedValue({
    id: "one",
    interaction_bindings: [],
    revision: 0,
    messages: [{ id: "user", role: "user", content: { parts: [{ type: "text", text: 42 }] } }],
    attachments: [],
    active_run_id: null,
  });
  await act(async () => view.result.current.recover());
  expect(view.result.current.chat.messages[0]?.parts).toEqual([{ type: "text", text: "keep me" }]);
  expect(view.result.current.issue).not.toBeNull();
});

test("retry recovers an already claimed operation without sending another POST", async () => {
  const view = await mount();
  mocks.pending = { body: { expected_revision: 0, request_id: "original" }, messages: [] };
  mocks.fetch.mockResolvedValue({
    id: "one",
    interaction_bindings: [],
    revision: 1,
    active_run_id: null,
    messages: [{ id: "saved", role: "assistant", content: { parts: [{ type: "text", text: "saved answer" }] } }],
    attachments: [],
  });
  await act(async () => view.result.current.retryRequest());
  expect(mocks.retry).not.toHaveBeenCalled();
  expect(mocks.controller).toBeNull();
  expect(view.result.current.chat.messages[0]?.id).toBe("saved");
});

test("concurrent retry clicks consume one authoritative replay path", async () => {
  const view = await mount();
  mocks.pending = { body: { expected_revision: 0, request_id: "original" }, messages: [] };
  let resolveProbe!: (value: unknown) => void;
  mocks.fetch.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveProbe = resolve;
    }),
  );
  let first!: Promise<void>;
  let second!: Promise<void>;
  await act(async () => {
    first = view.result.current.retryRequest();
    second = view.result.current.retryRequest();
  });
  expect(view.result.current.canRetry).toBe(false);
  await act(async () => {
    resolveProbe({
      id: "one",
      interaction_bindings: [],
      revision: 1,
      active_run_id: "run",
      messages: [],
      attachments: [],
    });
    await Promise.all([first, second]);
  });
  expect(mocks.reconnect).toHaveBeenCalledOnce();
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
});

test("Stop aborts a live page tool after the SDK stream has already paused", async () => {
  const execute = vi.fn(
    (_name: string, _input: unknown, { signal }: { signal: AbortSignal }) =>
      new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
  );
  const view = renderHook(() => useConversationChat("one", execute), { wrapper: CanvasHost });
  await waitFor(() => expect(view.result.current.loading).toBe(false));
  let sent!: Promise<void>;
  await act(async () => {
    sent = view.result.current.chat.sendMessage({ text: "change it" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  await chunk({
    type: "tool-input-available",
    toolCallId: "update",
    toolName: "act",
    input: { steps: [] },
    toolMetadata: { agent: { execution: "client", uiKind: "agent-ui", effect: "write" } },
  });
  mocks.fetch.mockResolvedValueOnce({
    id: "one",
    revision: 2,
    active_run_id: null,
    messages: view.result.current.chat.messages.map(({ id, role, parts }) => ({ id, role, content: { parts } })),
    interaction_bindings: [
      {
        source_session_id: "session",
        assistant_message_id: "assistant",
        tool_call_id: "update",
        interaction_id: "interaction",
        subject_revision: 1,
        idempotency_key: "response",
        status: "open",
        request: { kind: "client-result", prompt: "Complete act in the client." },
      },
    ],
  });
  await chunk({ type: "finish", finishReason: "tool-calls" });
  await act(async () => {
    mocks.controller!.close();
    await sent;
  });
  expect(execute).toHaveBeenCalledOnce();
  await act(async () => {
    await view.result.current.stopRun();
  });
  expect(execute.mock.calls[0]?.[2].signal.aborted).toBe(true);
  expect(mocks.respond).not.toHaveBeenCalled();
  expect(mocks.send).toHaveBeenCalledOnce();
});

async function parkPageAction(revision: number, requireApproval = false) {
  const deferred = Promise.withResolvers<unknown>();
  const execute = vi.fn(async (name: string) => (name === "snapshot" ? [] : deferred.promise));
  const view = renderHook(() => useConversationChat("one", execute), { wrapper: CanvasHost });
  await waitFor(() => expect(view.result.current.loading).toBe(false));
  let sent!: Promise<void>;
  await act(async () => {
    sent = view.result.current.chat.sendMessage({ text: "change it" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  await chunk({
    type: "tool-input-available",
    toolCallId: "update",
    toolName: "act",
    input: { steps: [] },
    toolMetadata: { agent: { execution: "client", uiKind: "agent-ui", effect: "write" } },
  });
  if (requireApproval) {
    await chunk({ type: "tool-approval-request", toolCallId: "update", approvalId: "confirm" });
    expect(execute).not.toHaveBeenCalled();
    await chunk({ type: "tool-approval-response", approvalId: "confirm", approved: true });
    expect(execute).not.toHaveBeenCalled();
  }
  const request = { kind: "client-result", prompt: "Complete act in the client." };
  await chunk({
    type: "data-interaction-binding",
    transient: true,
    data: {
      sourceSessionId: "session",
      assistantMessageId: "assistant",
      toolCallId: "update",
      interactionId: "interaction",
      subjectRevision: 1,
      idempotencyKey: "response",
      status: "open",
      request,
    },
  });
  await waitFor(() => expect(execute).toHaveBeenCalledOnce());
  mocks.fetch.mockResolvedValueOnce({
    id: "one",
    revision: 2,
    active_run_id: "assistant",
    messages: view.result.current.chat.messages.map(({ id, role, parts }) => ({ id, role, content: { parts } })),
    interaction_bindings: [
      {
        source_session_id: "session",
        assistant_message_id: "assistant",
        tool_call_id: "update",
        interaction_id: "interaction",
        subject_revision: revision,
        idempotency_key: "response",
        status: "open",
        request: { ...request },
      },
    ],
  });
  await chunk({ type: "finish", finishReason: "tool-calls" });
  await act(async () => {
    mocks.controller!.close();
    await sent;
  });
  return { view, execute, deferred };
}

test.each([1, 2])(
  "a page action finishing after the stream closes submits only to its original Interaction revision (%s)",
  async (revision) => {
    const { execute, deferred } = await parkPageAction(revision);
    mocks.respond.mockResolvedValueOnce({ outcome: "applied" });
    await act(async () => {
      deferred.resolve({ ok: true, appeared: [], steps: [], values: {} });
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(mocks.respond).toHaveBeenCalledTimes(revision === 1 ? 1 : 0);
  },
);

test.each([
  ["detached", "snapshot"],
  ["truncated", "snapshot"],
  ["truncated", "act"],
])("only the submitting page runs a call parked after a %s stream (%s)", async (stream, tool) => {
  const actionResult = { ok: true, appeared: [], steps: [], values: {} };
  const { view, execute, deferred } = await parkPageAction(1);
  const parked = {
    id: "one",
    revision: 3,
    active_run_id: "assistant",
    messages: [
      {
        id: "assistant",
        role: "assistant",
        content: {
          parts: [
            {
              type: `tool-${tool}`,
              toolCallId: "next",
              state: "input-available",
              input: tool === "act" ? { steps: [] } : {},
              toolMetadata: {
                agent: { execution: "client", uiKind: "agent-ui", effect: tool === "act" ? "write" : "read" },
              },
            },
          ],
        },
      },
    ],
    interaction_bindings: [
      {
        source_session_id: "session",
        assistant_message_id: "assistant",
        tool_call_id: "next",
        interaction_id: "next-interaction",
        subject_revision: 1,
        idempotency_key: "next-response",
        status: "open",
        request: { kind: "client-result", prompt: `Complete ${tool} in the client.` },
      },
    ],
  };
  vi.useFakeTimers();
  mocks.respond.mockResolvedValue({ outcome: "applied" });
  mocks.fetch.mockResolvedValue(parked);
  if (stream === "truncated") {
    mocks.fetch.mockResolvedValueOnce({
      ...parked,
      active_attempt_epoch: "10",
      messages: [],
      interaction_bindings: [],
    });
    mocks.auth.mockResolvedValueOnce(
      new Response(null, {
        headers: { "x-agent-run-id": "assistant", "x-agent-attempt-epoch": "10" },
      }),
    );
  } else {
    mocks.auth.mockResolvedValueOnce(
      new Response(null, {
        status: 204,
        headers: { "x-agent-run-state": "active-detached", "x-agent-run-id": "assistant" },
      }),
    );
  }
  mocks.auth.mockResolvedValueOnce(new Response(null, { status: 204, headers: { "x-agent-run-state": "idle" } }));
  const probe = async () => {
    const response = await mocks.transportFetch!("/stream", { method: "GET" });
    if (response.status === 204) return null;
    return new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue({ type: "start", messageId: "assistant" });
        controller.enqueue({ type: "start-step" });
        controller.close();
      },
    });
  };
  mocks.reconnect.mockImplementationOnce(probe).mockImplementationOnce(probe);
  await act(async () => {
    deferred.resolve(actionResult);
  });
  expect(mocks.reconnect).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(view.result.current.issue).toBeNull();
  expect(view.result.current.chat.messages.at(-1)?.parts.at(-1)?.type).toBe(`tool-${tool}`);
  expect(execute.mock.calls.map(([name]) => name)).toEqual(["act", tool]);
  expect(mocks.respond).toHaveBeenLastCalledWith("one", "next-interaction", {
    source_session_id: "session",
    subject_revision: 1,
    idempotency_key: "next-response",
    value: { data: { ok: true, status: "completed", data: tool === "act" ? actionResult : [] } },
  });
  await act(async () => {
    await view.result.current.recover();
  });
  expect(execute).toHaveBeenCalledTimes(2);
  expect(mocks.respond).toHaveBeenCalledTimes(2);
  view.unmount();
  vi.useRealTimers();
  const observer = renderHook(() => useConversationChat("one", execute), { wrapper: CanvasHost });
  await waitFor(() => expect(observer.result.current.loading).toBe(false));
  expect(observer.result.current.detail?.bindings).toHaveLength(1);
  expect(observer.result.current.issue).toMatchObject({ kind: "page" });
  expect(mocks.send).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledTimes(2);
  expect(mocks.respond).toHaveBeenCalledTimes(2);
});

test("an approved page action still waits for client dispatch and returns its result once", async () => {
  const { execute, deferred } = await parkPageAction(1, true);
  mocks.respond.mockResolvedValueOnce({ outcome: "applied" });
  await act(async () => {
    deferred.resolve({ ok: true, steps: [], appeared: [], values: {} });
  });
  expect(execute).toHaveBeenCalledOnce();
  expect(mocks.respond).toHaveBeenCalledOnce();
  expect(mocks.respond).toHaveBeenCalledWith(
    "one",
    "interaction",
    expect.objectContaining({ idempotency_key: "response" }),
  );
});

test("canvas titles stay in the canvas and never publish Chat sidebar activity", async () => {
  const view = renderHook(() => useConversationChat("one"), { wrapper: CanvasHost });
  await waitFor(() => expect(view.result.current.loading).toBe(false));
  await act(async () => {
    void view.result.current.chat.sendMessage({ text: "画布创作" });
  });
  await chunk({ type: "start", messageId: "assistant" });
  await chunk({ type: "data-conversation-title", data: { title: "画布创作" }, transient: true });
  expect(view.result.current.detail?.title).toBe("画布创作");
  expect(mocks.activity).not.toHaveBeenCalled();
  await act(async () => {
    mocks.controller!.close();
  });
});

test("a missing product fails before any session request", () => {
  mocks.fetch.mockClear();
  expect(() => renderHook(() => useConversationChat("one"))).toThrow("Missing conversation product provider");
  expect(mocks.fetch).not.toHaveBeenCalled();
});
