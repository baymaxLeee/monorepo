import { ChatRuntimeStatus } from "@repo/ai-elements/conversation";
import type * as ConversationModule from "@repo/ai-elements/conversation";
import type { PromptInputRef, PromptInputValue } from "@repo/ai-elements/prompt-input";
import type { DesktopBridge, LocalEvent, LocalStream, LocalSessionSnapshot } from "@repo/shared/desktop";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render as renderReact, screen, waitFor } from "@testing-library/react";
import { type ReactElement, type ReactNode, type Ref, useEffect } from "react";
import { beforeEach, expect, test, vi } from "vitest";

import { useLocalArtifact } from "../../stores/useLocalArtifact";
import { LocalSession } from "./LocalSession";
import { type LocalChatSnapshot, LocalChatTransport } from "./transport";

function render(element: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderReact(element, {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
}

type InteractionController = NonNullable<
  Parameters<typeof ConversationModule.ConversationSessionView>[0]["interactionController"]
>;

const promptValue: PromptInputValue = {
  text: "创建文件",
  segments: [{ type: "text", text: "创建文件" }],
  tokens: [],
  files: {},
};
const promptApi = vi.hoisted(() => ({
  clear: vi.fn(),
  setValue: vi.fn(),
  getValue: vi.fn(() => ({
    text: "创建文件",
    segments: [{ type: "text" as const, text: "创建文件" }],
    tokens: [],
    files: {},
  })),
}));
const sessionViewApi = vi.hoisted(() => ({
  chat: null as {
    resumeStream(): Promise<void>;
    messages: Array<{ id: string; role: string; parts: unknown[] }>;
  } | null,
  runActive: false,
  interactionController: null as InteractionController | null,
}));

vi.mock("@repo/ai-elements", () => ({
  ContextUsage: ({ value }: { value?: LocalSessionSnapshot["contextUsage"] }) => (
    <span data-testid="local-context-usage">
      {value ? `${value.usedTokens}:${value.estimated ? "estimated" : "confirmed"}` : "empty"}
    </span>
  ),
}));
vi.mock("@repo/api/chat", () => ({
  getLocalInferenceConfig: vi.fn(async () => ({
    providerId: "provider",
    providerName: "comer",
    reasoningEffort: "medium",
    model: "test-model",
    contextWindow: 100_000,
    maxOutputTokens: 4000,
    instructions: "",
  })),
}));
vi.mock("@repo/api/ai-gateway", () => ({
  listProviders: vi.fn(async () => [{ id: "provider", model: "test-model", provider_kind: "chat", is_enabled: true }]),
}));
vi.mock("@repo/ai-elements/conversation", async (importOriginal) => ({
  ...(await importOriginal<typeof ConversationModule>()),
  ConversationSessionView: ({
    chat,
    composer,
    runtimeStatus,
    onOpenWorkspaceFile,
    interactionController,
    runActive,
    onPageToolCalls,
  }: {
    chat: {
      resumeStream(): Promise<void>;
      messages: Array<{ id: string; role: string; parts: unknown[] }>;
    };
    composer: (activePlan: null) => ReactNode;
    runtimeStatus: Parameters<typeof ConversationModule.ConversationSessionView>[0]["runtimeStatus"];
    onOpenWorkspaceFile?: (path: string) => void;
    interactionController?: InteractionController;
    runActive?: boolean;
    onPageToolCalls?: Parameters<typeof ConversationModule.ConversationSessionView>[0]["onPageToolCalls"];
  }) => {
    sessionViewApi.chat = chat;
    sessionViewApi.runActive = Boolean(runActive);
    sessionViewApi.interactionController = interactionController ?? null;
    useEffect(() => {
      const calls = chat.messages.flatMap((message) =>
        message.role === "assistant"
          ? message.parts.flatMap((value) => {
              const part = value as {
                type?: string;
                state?: string;
                providerExecuted?: boolean;
                toolCallId?: string;
                toolName?: string;
                input?: unknown;
                toolMetadata?: { agent?: { uiKind?: string } };
              };
              if (
                !part.type?.startsWith("tool-") ||
                part.state !== "input-available" ||
                part.providerExecuted ||
                part.toolMetadata?.agent?.uiKind !== "agent-ui" ||
                !part.toolCallId
              ) {
                return [];
              }
              return [
                {
                  assistantMessageId: message.id,
                  toolCallId: part.toolCallId,
                  toolName: part.toolName ?? part.type.slice("tool-".length),
                  input: part.input,
                },
              ];
            })
          : [],
      );
      onPageToolCalls?.(calls);
    }, [chat.messages, onPageToolCalls]);
    return (
      <div>
        <button disabled={!onOpenWorkspaceFile} onClick={() => onOpenWorkspaceFile?.("report.md")}>
          report.md
        </button>
        <ChatRuntimeStatus {...runtimeStatus} />
        {composer(null)}
        <button
          onClick={() => {
            const binding = interactionController?.bindingsFor("assistant", "shell")[0];
            if (interactionController && binding) void interactionController.submit(binding, { optionId: "allow" });
          }}
        >
          共享授权
        </button>
      </div>
    );
  },
  ChatPrompt: ({
    ref,
    placeholder,
    loading,
    submitWhileLoading,
    maxFiles,
    onSubmit,
    onStop,
    footerStartRender,
    footerEndRender,
  }: {
    ref: Ref<PromptInputRef>;
    placeholder: string;
    loading?: boolean;
    submitWhileLoading?: boolean;
    maxFiles: number;
    onSubmit: (value: PromptInputValue) => void;
    onStop?: () => void;
    footerStartRender: () => ReactNode;
    footerEndRender: () => ReactNode;
  }) => {
    const api = promptApi as unknown as PromptInputRef;
    if (typeof ref === "function") ref(api);
    else if (ref) ref.current = api;
    return (
      <div>
        <span>{placeholder}</span>
        <span data-testid="composer-loading">{String(Boolean(loading))}</span>
        <span data-testid="submit-while-loading">{String(Boolean(submitWhileLoading))}</span>
        {maxFiles > 0 && <button>添加附件</button>}
        {footerStartRender()}
        {footerEndRender()}
        <button onClick={() => onSubmit(promptValue)}>发送测试</button>
        <button onClick={onStop}>停止测试</button>
      </div>
    );
  },
  ChatComposerControls: ({
    disabled,
    models,
    onSelectModel,
    onReasoningEffortChange,
  }: {
    disabled?: boolean;
    models: Array<{ model: string }>;
    onSelectModel?: (providerId: string) => void;
    onReasoningEffortChange?: (effort: "high") => void;
  }) => (
    <span>
      模型 {models.map((model) => model.model).join(" / ") || "推理模型"}
      <button disabled={disabled} onClick={() => onSelectModel?.("provider-2")}>
        切换模型
      </button>
      <button disabled={disabled} onClick={() => onReasoningEffortChange?.("high")}>
        切换推理
      </button>
    </span>
  ),
  ExecutionPolicy: ({ disabled, onChange }: { disabled?: boolean; onChange?: (value: "full-access") => void }) => (
    <button disabled={disabled} onClick={() => onChange?.("full-access")}>
      切换权限
    </button>
  ),
}));

function fixture(status: LocalSessionSnapshot["status"] = "idle", segment: LocalStream["segment"] = null) {
  const sessionSnapshot: LocalChatSnapshot = {
    id: "local",
    mode: "local",
    title: "Local",
    workspace: "/project",
    providerId: "provider",
    reasoningEffort: "medium",
    authorizationMode: "ask-for-approval",
    pluginActivations: [],
    status,
    error: null,
    turnId: status === "idle" ? null : "turn",
    updatedAt: "",
    pendingInputs: [],
    contextUsage: null,
    interactionBindings: [],
    messages: [],
    branches: [],
    historyCursor: null,
  };
  const off = vi.fn();
  const listeners = new Set<(event: LocalEvent) => void>();
  const submitRunInput = vi.fn(async () => ({ admission: "accepted", turnId: "turn" }));
  const bridge = {
    subscribe: vi.fn((next) => {
      listeners.add(next);
      return () => {
        listeners.delete(next);
        off();
      };
    }),
    stop: vi.fn(async () => {}),
    submitInteractionResponse: vi.fn(async () => {}),
    send: vi.fn(async () => {
      sessionSnapshot.turnId = "turn";
      for (const [index, chunk] of [...(segment?.chunks ?? []), null].entries()) {
        for (const listener of listeners)
          listener({ type: "stream", sessionId: sessionSnapshot.id, segmentId: "admitted", index, chunk });
      }
      return "admitted";
    }),
    getSession: vi.fn(async () => sessionSnapshot),
    submitRunInput,
    setModelBinding: vi.fn(async () => {}),
    setAuthorizationMode: vi.fn(async () => {}),
    openStream: vi.fn(async () => ({ sessionSnapshot, segment })),
  } as unknown as DesktopBridge;
  const transport = new LocalChatTransport(bridge, sessionSnapshot.id);
  return {
    sessionSnapshot,
    submitRunInput,
    bridge,
    transport,
    off,
    emit: (event: LocalEvent) => listeners.forEach((next) => next(event)),
  };
}

beforeEach(() => {
  promptApi.clear.mockClear();
  promptApi.setValue.mockClear();
  sessionViewApi.chat = null;
  sessionViewApi.runActive = false;
  sessionViewApi.interactionController = null;
});

test("running, waiting and idle shell events preserve incrementally rendered messages", async () => {
  const f = fixture("idle", {
    id: "segment",
    nextIndex: 4,
    chunks: [
      { type: "start", messageId: "answer" },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "partial" },
      { type: "text-end", id: "text" },
    ],
  });
  render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);
  fireEvent.click(screen.getByText("发送测试"));
  await waitFor(() => expect(JSON.stringify(sessionViewApi.chat?.messages)).toContain("partial"));
  const messages = sessionViewApi.chat!.messages;
  const { messages: _messages, branches: _branches, historyCursor: _cursor, ...shell } = f.sessionSnapshot;
  for (const status of ["running", "waiting", "running", "idle"] as const) {
    act(() => f.emit({ type: "session-updated", sessionSnapshot: { ...shell, status } }));
    expect(sessionViewApi.chat!.messages).toBe(messages);
  }
});

test("keeps the transcript pending while the native runtime is active", () => {
  const f = fixture("running");
  render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);

  expect(sessionViewApi.runActive).toBe(true);
});

test("executes an Agent UI client tool and continues the waiting native turn", async () => {
  const f = fixture("idle", {
    id: "segment",
    nextIndex: 3,
    chunks: [
      { type: "start", messageId: "assistant" },
      {
        type: "tool-input-available",
        toolName: "snapshot",
        toolCallId: "snapshot-call",
        input: {},
        toolMetadata: { agent: { execution: "client", uiKind: "agent-ui" } },
      },
      {
        type: "data-interaction-binding",
        transient: true,
        data: {
          sourceSessionId: "local",
          assistantMessageId: "assistant",
          toolCallId: "snapshot-call",
          interactionId: "interaction",
          subjectRevision: 2,
          idempotencyKey: "response",
          status: "open",
          request: { kind: "client-result", prompt: "Run the requested client tool." },
        },
      },
      { type: "finish" },
    ],
  });
  const transport = new LocalChatTransport(f.bridge, f.sessionSnapshot.id, true);
  const execute = vi.fn(async () => []);
  const submitInteractionResponse = f.bridge.submitInteractionResponse;
  render(
    <LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={transport} clientToolExecutor={execute} />,
  );
  fireEvent.click(screen.getByText("发送测试"));
  await waitFor(() => expect(JSON.stringify(sessionViewApi.chat?.messages)).toContain("snapshot-call"));
  await waitFor(() => expect(execute).toHaveBeenCalledWith("snapshot", {}, expect.any(Object)));
  await waitFor(() =>
    expect(submitInteractionResponse).toHaveBeenCalledWith("local", {
      sourceSessionId: "local",
      interactionId: "interaction",
      subjectRevision: 2,
      idempotencyKey: "response",
      value: { data: { ok: true, status: "completed", data: [] } },
    }),
  );
});

test.each(["", "Summarization exceeded the available context budget", "任务被中断，请稍后再试。"])(
  "a failed session shows only the failure state and the exact host message %s",
  (message) => {
    const f = fixture("error");
    f.sessionSnapshot.error = message || null;
    render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("本次生成失败" + message);
    expect(screen.queryByRole("button", { name: "重试请求" })).toBeNull();
  },
);

test("a warning before any output restores the draft without surfacing a session failure", async () => {
  const notice = { level: "warning", code: "USER_TOKEN_QUOTA_EXCEEDED", message: "当前额度不足" };
  const f = fixture("idle", {
    id: "segment",
    nextIndex: 2,
    chunks: [
      { type: "start", messageId: "answer" },
      { type: "finish", finishReason: "other", messageMetadata: { notice } },
    ],
  });
  promptApi.getValue.mockReturnValueOnce({ text: "", tokens: [], files: {}, segments: [] });
  render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);
  fireEvent.click(screen.getByText("发送测试"));
  await waitFor(() => expect(promptApi.setValue).toHaveBeenCalledWith(promptValue));
  expect(sessionViewApi.chat?.messages.at(-1)).toMatchObject({ metadata: { notice } });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(f.bridge.send).toHaveBeenCalledOnce();
});

test("shows each model reconnect attempt and clears the hint after recovery", async () => {
  const f = fixture("running", {
    id: "segment",
    nextIndex: 1,
    chunks: [
      {
        type: "data-model-retry",
        data: { state: "retrying", attempt: 1, maxAttempts: 5, reason: "connection_reset" },
        transient: true,
      },
    ],
  });
  render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);

  act(() => {
    void sessionViewApi.chat?.resumeStream();
  });
  const status = await screen.findByRole("status");
  expect(status.textContent).toContain("连接被重置");
  expect(status.textContent).toContain("正在重连");
  fireEvent.click(screen.getByText("发送测试"));
  await waitFor(() => expect(f.submitRunInput).toHaveBeenCalledOnce());
  expect(screen.getByRole("status").textContent).toContain("1/5");

  act(() => {
    f.emit({
      type: "stream",
      sessionId: "local",
      segmentId: "segment",
      index: 1,
      chunk: {
        type: "data-model-retry",
        data: { state: "recovered", attempt: 1, maxAttempts: 5, reason: "connection_reset" },
        transient: true,
      },
    });
    f.emit({ type: "stream", sessionId: "local", segmentId: "segment", index: 2, chunk: null });
  });
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
});

test("shows automatic context compaction until the shared runtime completes it", async () => {
  const f = fixture("running", {
    id: "segment",
    nextIndex: 1,
    chunks: [
      {
        type: "data-context-compaction",
        data: { state: "started", phase: "history" },
        transient: true,
      },
    ],
  });
  render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);

  act(() => {
    void sessionViewApi.chat?.resumeStream();
  });
  expect((await screen.findByRole("status")).textContent).toContain("正在压缩历史消息");

  act(() => {
    f.emit({
      type: "stream",
      sessionId: "local",
      segmentId: "segment",
      index: 1,
      chunk: {
        type: "data-context-compaction",
        data: { state: "completed", phase: "history" },
        transient: true,
      },
    });
  });
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
});

test("hides the live session settings notice once the next model step captures them", async () => {
  const f = fixture("running", {
    id: "segment",
    nextIndex: 1,
    chunks: [
      {
        type: "data-session-settings",
        data: {
          providerId: "provider-2",
          reasoningEffort: "high",
          authorizationMode: "full-access",
          settingsRevision: "2",
          effectiveAt: "next-step",
        },
        transient: true,
      },
    ],
  });
  render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);

  act(() => {
    void sessionViewApi.chat?.resumeStream();
  });
  expect((await screen.findByRole("status")).textContent).toContain("配置已更新，将在下次模型调用时生效");

  act(() => {
    f.emit({
      type: "stream",
      sessionId: "local",
      segmentId: "segment",
      index: 1,
      chunk: {
        type: "data-session-settings",
        data: {
          providerId: "provider-2",
          reasoningEffort: "high",
          authorizationMode: "full-access",
          settingsRevision: "2",
          effectiveAt: "current-step",
        },
        transient: true,
      },
    });
  });
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
});

test("stacks pending settings and context compaction in the shared runtime status region", async () => {
  const f = fixture("running", {
    id: "segment",
    nextIndex: 2,
    chunks: [
      {
        type: "data-session-settings",
        data: {
          providerId: "provider-2",
          reasoningEffort: "high",
          authorizationMode: "full-access",
          settingsRevision: "2",
          effectiveAt: "next-step",
        },
        transient: true,
      },
      {
        type: "data-context-compaction",
        data: { state: "started", phase: "history" },
        transient: true,
      },
    ],
  });
  render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);

  act(() => {
    void sessionViewApi.chat?.resumeStream();
  });

  const status = await screen.findByRole("status");
  expect(status.textContent).toContain("配置已更新，将在下次模型调用时生效");
  expect(status.textContent).toContain("正在压缩历史消息");
  expect(status.querySelectorAll("p")).toHaveLength(2);
  fireEvent.click(screen.getByText("发送测试"));
  await waitFor(() => expect(f.submitRunInput).toHaveBeenCalledOnce());
  expect(status.textContent).toContain("正在压缩历史消息");
});

test("updates context usage from each shared context boundary", async () => {
  const f = fixture("running", {
    id: "segment",
    nextIndex: 1,
    chunks: [
      {
        type: "data-context-usage",
        data: {
          contextWindow: 100_000,
          autoCompactAt: 90_000,
          usedTokens: 40_000,
          estimated: true,
          compacted: false,
          categories: [{ id: "conversation", tokens: 40_000 }],
        },
        transient: true,
      },
    ],
  });
  render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);

  act(() => {
    void sessionViewApi.chat?.resumeStream();
  });
  expect(await screen.findByText("40000:estimated")).toBeTruthy();

  act(() => {
    f.emit({
      type: "stream",
      sessionId: "local",
      segmentId: "segment",
      index: 1,
      chunk: {
        type: "data-context-usage",
        data: {
          contextWindow: 100_000,
          autoCompactAt: 90_000,
          usedTokens: 42_000,
          estimated: true,
          compacted: false,
          categories: [{ id: "conversation", tokens: 42_000 }],
        },
        transient: true,
      },
    });
  });
  expect(await screen.findByText("42000:estimated")).toBeTruthy();
});

test("uses the shared session composer and sends native local message parts", async () => {
  const f = fixture();
  render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);

  expect(screen.getByText("发送消息或创建任务…")).toBeTruthy();
  expect(screen.getByTestId("local-context-usage")).toBeTruthy();
  expect(await screen.findByText("模型 test-model")).toBeTruthy();
  fireEvent.click(screen.getByText("发送测试"));

  await waitFor(() =>
    expect(f.bridge.send).toHaveBeenCalledWith("local", [{ type: "text", text: "创建文件" }], expect.any(String)),
  );
  expect(promptApi.clear).toHaveBeenCalledOnce();
});

test("running input is admitted as a follow-up without creating another turn", async () => {
  const f = fixture("running");
  render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);

  expect(screen.getByText("补充当前任务…")).toBeTruthy();
  expect(screen.getByTestId("composer-loading").textContent).toBe("true");
  expect(screen.getByTestId("submit-while-loading").textContent).toBe("true");
  fireEvent.click(screen.getByText("发送测试"));

  await waitFor(() =>
    expect(f.submitRunInput).toHaveBeenCalledWith(
      "local",
      "turn",
      [{ type: "text", text: "创建文件" }],
      expect.any(String),
      "follow-up",
    ),
  );
  expect(f.bridge.send).not.toHaveBeenCalled();
});

test.each(["idle", "running", "waiting"] as const)(
  "updates local settings through the bridge while %s",
  async (status) => {
    const f = fixture(status);
    render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);
    await screen.findByText(/模型 test-model/);
    expect(screen.getByRole("button", { name: "添加附件" })).toBeTruthy();

    fireEvent.click(screen.getByText("切换模型"));
    await waitFor(() => expect(f.bridge.setModelBinding).toHaveBeenCalledWith("local", "provider-2", "medium"));
    fireEvent.click(screen.getByText("切换推理"));
    await waitFor(() => expect(f.bridge.setModelBinding).toHaveBeenCalledWith("local", "provider-2", "high"));
    fireEvent.click(screen.getByText("切换权限"));
    await waitFor(() => expect(f.bridge.setAuthorizationMode).toHaveBeenCalledWith("local", "full-access"));
  },
);

test("coalesces same-cycle model settings into the latest complete intent", async () => {
  const f = fixture("idle");
  let resolve!: () => void;
  vi.mocked(f.bridge.setModelBinding).mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      }),
  );
  render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);
  await screen.findByText(/模型 test-model/);

  fireEvent.click(screen.getByText("切换模型"));
  fireEvent.click(screen.getByText("切换推理"));

  await waitFor(() => expect(f.bridge.setModelBinding).toHaveBeenCalledWith("local", "provider-2", "high"));
  expect(f.bridge.setModelBinding).toHaveBeenCalledTimes(1);
  resolve();
});

test("shared tool approval submits the projected interaction response", async () => {
  const f = fixture("waiting");
  f.sessionSnapshot.messages = [
    {
      id: "assistant",
      role: "assistant",
      parts: [
        {
          type: "tool-bash",
          toolCallId: "shell",
          state: "approval-requested",
          input: { command: "touch marker.txt" },
          approval: { id: "approval" },
        },
      ],
    },
  ];
  const submitInteractionResponse = f.bridge.submitInteractionResponse;
  f.sessionSnapshot.interactionBindings = [
    {
      sourceSessionId: "local",
      assistantMessageId: "assistant",
      toolCallId: "shell",
      interactionId: "interaction",
      subjectRevision: 4,
      idempotencyKey: "response",
      status: "open",
      request: {
        kind: "approval",
        prompt: "Allow touch marker.txt?",
        display: "confirmation",
      },
      approvalOptions: { acceptOptionId: "allow", declineOptionId: "deny" },
    },
  ];
  render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);
  fireEvent.click(screen.getByText("共享授权"));
  await waitFor(() =>
    expect(submitInteractionResponse).toHaveBeenCalledWith("local", {
      sourceSessionId: "local",
      interactionId: "interaction",
      subjectRevision: 4,
      idempotencyKey: "response",
      value: { optionId: "allow" },
    }),
  );
});

test("provides the shared interaction controller while the native turn is waiting", () => {
  const f = fixture("waiting");
  render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);

  expect(sessionViewApi.interactionController).not.toBeNull();
  expect(sessionViewApi.interactionController?.bindingsFor("assistant", "shell")).toEqual([]);
});

test("joins a peer turn in the open session without submitting or stopping it", async () => {
  const f = fixture();
  const view = render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);
  const calls = vi.mocked(f.bridge.openStream).mock.calls.length;
  act(() => f.emit({ type: "session-changed", sessionId: "another" }));
  expect(f.bridge.openStream).toHaveBeenCalledTimes(calls);

  vi.mocked(f.bridge.openStream).mockResolvedValueOnce({
    sessionSnapshot: { ...f.sessionSnapshot, status: "running", turnId: "peer-turn" },
    segment: { id: "peer", chunks: [], nextIndex: 0 },
  });
  act(() => f.emit({ type: "session-changed", sessionId: "local" }));
  await waitFor(() => expect(screen.getByTestId("composer-loading").textContent).toBe("true"));
  expect(f.bridge.openStream).toHaveBeenCalledTimes(calls + 1);
  view.unmount();
  expect(f.bridge.send).not.toHaveBeenCalled();
  expect(f.bridge.stop).not.toHaveBeenCalled();
});

test("runtime recovery reloads persisted state and navigation only detaches", async () => {
  const f = fixture();
  const view = render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);

  act(() => f.emit({ type: "runtime-error", message: "正在恢复" }));
  expect(screen.getByRole("alert").textContent).toContain("正在恢复");
  act(() => f.emit({ type: "runtime-ready" }));
  await waitFor(() => expect(f.bridge.openStream).toHaveBeenCalledWith("local"));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());

  view.unmount();
  expect(f.off).toHaveBeenCalled();
  expect(f.bridge.stop).not.toHaveBeenCalled();
});

test("enables published workspace files in a local session", async () => {
  const f = fixture("running");
  render(<LocalSession bridge={f.bridge} initial={f.sessionSnapshot} transport={f.transport} />);
  fireEvent.click(screen.getByRole("button", { name: "report.md" }));
  await waitFor(() =>
    expect(useLocalArtifact.getState().selected).toEqual({ sessionId: f.sessionSnapshot.id, path: "report.md" }),
  );
});

test("stopping the native turn also aborts its page permission and suppresses continuation", async () => {
  const f = fixture("idle", {
    id: "segment",
    nextIndex: 3,
    chunks: [
      { type: "start", messageId: "assistant" },
      {
        type: "tool-input-available",
        toolName: "act",
        toolCallId: "write",
        input: { steps: [] },
        toolMetadata: { agent: { execution: "client", uiKind: "agent-ui" } },
      },
      {
        type: "data-interaction-binding",
        transient: true,
        data: {
          sourceSessionId: "local",
          assistantMessageId: "assistant",
          toolCallId: "write",
          interactionId: "interaction",
          subjectRevision: 1,
          idempotencyKey: "response",
          status: "open",
          request: { kind: "client-result", prompt: "Run the requested browser action." },
        },
      },
      { type: "finish" },
    ],
  });
  const execute = vi.fn(
    (_name: string, _input: unknown, { signal }: { signal: AbortSignal }) =>
      new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
  );
  const submitInteractionResponse = f.bridge.submitInteractionResponse;
  render(
    <LocalSession
      bridge={f.bridge}
      initial={f.sessionSnapshot}
      transport={new LocalChatTransport(f.bridge, f.sessionSnapshot.id, true)}
      clientToolExecutor={execute}
    />,
  );
  fireEvent.click(screen.getByText("发送测试"));
  await waitFor(() => expect(execute).toHaveBeenCalledOnce());
  act(() =>
    f.emit({ type: "session-updated", sessionSnapshot: { ...f.sessionSnapshot, status: "waiting", turnId: "turn" } }),
  );
  fireEvent.click(screen.getByText("停止测试"));
  expect(execute.mock.calls[0]?.[2].signal.aborted).toBe(true);
  expect(f.bridge.stop).toHaveBeenCalledWith(f.sessionSnapshot.id, "turn");
  expect(submitInteractionResponse).not.toHaveBeenCalled();
});

test("an approval opened after load but before mount is actionable from the buffered SDK stream alone", async () => {
  const f = fixture("running", { id: "segment", nextIndex: 1, chunks: [{ type: "start", messageId: "assistant" }] });
  const session = await f.transport.load();
  const binding = {
    sourceSessionId: "local",
    assistantMessageId: "assistant",
    toolCallId: "shell",
    interactionId: "open",
    subjectRevision: 2,
    idempotencyKey: "response",
    request: { kind: "approval", prompt: "Continue?" },
    approvalOptions: { acceptOptionId: "allow", declineOptionId: "deny" },
  } as const;
  const emit = (index: number, status: "open" | "settled") =>
    f.emit({
      type: "stream",
      sessionId: "local",
      segmentId: "segment",
      index,
      chunk: { type: "data-interaction-binding", transient: true, data: { ...binding, status } },
    });
  emit(1, "open");
  render(<LocalSession bridge={f.bridge} initial={session} transport={f.transport} />);
  act(() => {
    void sessionViewApi.chat!.resumeStream();
  });
  await waitFor(() => expect(sessionViewApi.interactionController?.bindingsFor("assistant", "shell")).toHaveLength(1));
  fireEvent.click(screen.getByText("共享授权"));
  await waitFor(() =>
    expect(f.bridge.submitInteractionResponse).toHaveBeenCalledWith("local", {
      sourceSessionId: "local",
      interactionId: "open",
      subjectRevision: 2,
      idempotencyKey: "response",
      value: { optionId: "allow" },
    }),
  );
  act(() => emit(2, "settled"));
  await waitFor(() => expect(sessionViewApi.interactionController?.bindingsFor("assistant", "shell")).toEqual([]));
  expect(f.bridge.submitInteractionResponse).toHaveBeenCalledTimes(1);
});
