import type * as AIElements from "@repo/ai-elements";
import type { PromptInputValue } from "@repo/ai-elements/prompt-input";
import type * as Api from "@repo/api";
import * as canvas from "@repo/api/canvas";
import { getConversation, type InteractionPresentationBinding } from "@repo/api/chat";
import type * as DesignSystem from "@repo/design-system";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render as renderUI, screen, waitFor } from "@testing-library/react";
import { isToolUIPart, type UIMessage } from "ai";
import type { ReactElement } from "react";
import { Suspense, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { ChatComposerControlsProps } from "../../components/ChatComposerControls";
import type { ChatMessageViewProps } from "../../components/ChatMessageView";
import { ChatToolPart } from "../../components/ChatToolPart";
import type * as ConversationModule from "../../hooks/useConversationChat";
import type { InteractionResponseController } from "../../hooks/useInteractionResponseController";
import { ConversationProductContext } from "../../lib/product";
import { ChatTestHost } from "../../test/render";
import { ChatSession } from "./Chat";

const state = vi.hoisted(() => ({
  messages: [] as UIMessage[],
  status: "streaming",
  composerRenders: 0,
  sessionRenders: 0,
  listeners: new Set<() => void>(),
  messageRenders: [] as string[],
  sendMessage: vi.fn(),
  editMessage: undefined as ChatMessageViewProps["onEditMessage"],
  setMessages: vi.fn(),
  stop: vi.fn(),
  resumeStream: vi.fn(),
  respond: vi.fn(),
  bindings: [] as InteractionPresentationBinding[],
  cancel: vi.fn(),
  submitInput: vi.fn(),
  getInput: vi.fn(),
  listInputs: vi.fn(),
  promptClear: vi.fn(),
  action: vi.fn(),
  listProviders: vi.fn(),
  updateModel: vi.fn(),
  updatePolicy: vi.fn(),
  attachments: [] as unknown[],
  suspendedText: null as string | null,
  pendingRender: new Promise<void>(() => {}),
  serverActiveRunId: "run" as string | null,
}));

vi.mock("@ai-sdk/react", async () => {
  const { useEffect, useReducer } = await import("react");
  return {
    Chat: vi.fn(function () {
      return state;
    }),
    useChat: () => {
      const [, redraw] = useReducer((count: number) => count + 1, 0);
      useEffect(() => {
        state.listeners.add(redraw);
        return () => {
          state.listeners.delete(redraw);
        };
      }, []);
      return { messages: state.messages, status: state.status };
    },
  };
});
vi.mock("../../hooks/useConversationChat", async (importOriginal) => {
  const actual = await importOriginal<typeof ConversationModule>();
  return {
    useConversationChat: (...args: Parameters<typeof actual.useConversationChat>) => {
      state.sessionRenders++;
      return actual.useConversationChat(...args);
    },
  };
});
vi.mock("@repo/api", async (original) => ({
  ...(await original<typeof Api>()),
  authFetch: vi.fn(),
}));
vi.mock("@repo/api/canvas", () => import("@repo/api/chat"));
vi.mock("@repo/api/chat", () => ({
  listMessageFeedback: async () => ({ ratings: {} }),
  cancelConversationAgentRun: state.cancel,
  submitConversationAgentRunInput: state.submitInput,
  getConversationAgentRunInput: state.getInput,
  listConversationAgentRunInputs: state.listInputs,
  respondToConversationInteraction: state.respond,
  getConversation: vi.fn(async () => ({
    interaction_bindings: state.bindings,
    id: "conversation",
    title: "Test",
    revision: 0,
    active_run_id: state.serverActiveRunId,
    active_attempt_epoch: state.serverActiveRunId ? "1" : null,
    latest_run_id: "run",
    provider_id: "provider",
    model: "model",
    reasoning_effort: "medium",
    authorization_mode: "ask-for-approval",
    attachments: state.attachments,
    messages: state.messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: { parts: message.parts },
    })),
  })),
  updateConversationModel: state.updateModel,
  updateConversationAuthorizationMode: state.updatePolicy,
}));
vi.mock("@repo/api/admin", () => ({
  listSkills: vi.fn(async () => []),
}));
vi.mock("@repo/api/ai-gateway", () => ({
  listProviders: state.listProviders,
}));
vi.mock("../../lib/transport", () => ({ createConversationTransport: vi.fn(() => ({})) }));
vi.mock("../../store/useChatStore", () => {
  const store = {
    traceRefreshKey: 0,
    traceRunId: "run",
    setTraceRun: state.action,
    clearTraceRun: state.action,
    bumpTraceRefresh: state.action,
    openArtifactPreview: state.action,
    openFilePreview: state.action,
    closeArtifactPreview: state.action,
    closeImagePreview: state.action,
    applyConversationSummary: state.action,
  };
  return {
    useChatStore: Object.assign((select: (value: typeof store) => unknown) => select(store), { getState: () => store }),
  };
});
vi.mock("@repo/ai-elements", async (original) => ({
  ...(await original<typeof AIElements>()),
  Plan: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  PlanContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PlanHeader: ({ title }: { title: ReactNode }) => <button>{title}</button>,
  Task: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  TaskTitle: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("@repo/design-system", async (original) => ({
  ...(await original<typeof DesignSystem>()),
  Button: ({ children, onClick }: { children: ReactNode; onClick: () => void }) => (
    <button onClick={onClick}>{children}</button>
  ),
  Spinner: () => null,
  toast: { add: vi.fn() },
}));
vi.mock("../../components/ChatMessageView", () => ({
  ChatMessageView: ({
    message,
    interactionController,
    busy,
    onEditMessage,
  }: {
    message: UIMessage;
    interactionController?: InteractionResponseController;
    busy: boolean;
    onEditMessage: ChatMessageViewProps["onEditMessage"];
  }) => {
    state.editMessage = onEditMessage;
    state.messageRenders.push(message.id);
    const text = message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    if (text === state.suspendedText) throw state.pendingRender;
    return (
      <div data-testid={message.id} data-busy={busy}>
        {text}
        {message.parts
          .filter(isToolUIPart)
          .filter((part) => part.state === "input-available" || part.state === "approval-requested")
          .map((part) => (
            <ChatToolPart
              key={part.toolCallId}
              part={part}
              interactionController={interactionController}
              interactionBindings={interactionController?.bindingsFor(message.id, part.toolCallId)}
              interactionResponseState={interactionController?.responseStateFor(message.id, part.toolCallId)}
            />
          ))}
      </div>
    );
  },
}));
vi.mock("../../components/ChatImagePreview", () => ({ ChatImagePreview: () => null }));
vi.mock("../../components/ChatComposerControls", () => ({
  ChatComposerControls: ({ models, disabled, onSelectModel, onReasoningEffortChange }: ChatComposerControlsProps) => (
    <>
      <button disabled={disabled || models.length === 0} onClick={() => onSelectModel?.("new-provider")}>
        选择模型
      </button>
      <button disabled={disabled} onClick={() => onReasoningEffortChange?.("high")}>
        选择推理
      </button>
    </>
  ),
}));
vi.mock("../../components/ChatContextUsage", () => ({ ChatContextUsage: () => null }));
vi.mock("../../components/ExecutionPolicy", () => ({
  ExecutionPolicy: ({
    disabled,
    onChange,
  }: {
    disabled?: boolean;
    onChange: (value: "risk-based-approval") => void;
  }) => (
    <button disabled={disabled} onClick={() => onChange("risk-based-approval")}>
      选择授权
    </button>
  ),
}));
vi.mock("@repo/ai-elements/prompt-input", () => ({
  PromptInput: ({
    ref,
    onStop,
    onSubmit,
    loading,
    submitWhileLoading,
    headerRender,
    footerStartRender,
    footerEndRender,
  }: {
    ref?: { current: unknown };
    onStop: () => void;
    onSubmit: (value: PromptInputValue) => void;
    loading: boolean;
    submitWhileLoading?: boolean;
    headerRender?: (api: unknown) => ReactNode;
    footerStartRender: () => ReactNode;
    footerEndRender: () => ReactNode;
  }) => {
    state.composerRenders++;
    const api = {
      clear: state.promptClear,
      setValue: vi.fn(),
      getValue: () => ({ text: "补充输入", segments: [], tokens: [], files: {} }),
    };
    if (ref) ref.current = api;
    return (
      <>
        {headerRender?.(api)}
        <input aria-label="下一条消息" data-loading={loading} data-submit-while-loading={submitWhileLoading} />
        <button
          onClick={() =>
            onSubmit({
              text: "补充输入",
              segments: [{ type: "text", text: "补充输入" }],
              tokens: [],
              files: {},
            })
          }
        >
          发送补充
        </button>
        {["", "解释这个文件，然后继续"].map((text) => (
          <button
            key={text}
            onClick={() => {
              const token = {
                id: "token",
                kind: "file",
                label: "brief.md",
                mime: "text/markdown",
                meta: { fileId: "upload" },
              };
              onSubmit({
                text: `[[token]]${text}`,
                segments: [
                  { type: "token", token },
                  { type: "text", text },
                ],
                tokens: [token],
                files: {},
              });
            }}
          >
            {text || "发送已有会话附件"}
          </button>
        ))}
        <button onClick={onStop}>停止</button>
        {footerStartRender()}
        {footerEndRender()}
      </>
    );
  },
}));

beforeEach(() => {
  state.bindings = [];
  state.respond.mockReset().mockResolvedValue({ outcome: "applied", revision: 1 });
  state.cancel.mockReset().mockResolvedValue({ cancelled: true, status: "cancelled" });
  state.resumeStream.mockReset();
  state.messages = [{ id: "live", role: "assistant", parts: [{ type: "text", text: "输出" }] }];
  state.status = "streaming";
  state.composerRenders = 0;
  state.messageRenders = [];
  state.suspendedText = null;
  state.editMessage = undefined;
  state.submitInput.mockReset();
  state.getInput.mockReset();
  state.listInputs.mockReset();
  state.listInputs.mockResolvedValue([]);
  state.promptClear.mockReset();
  state.listProviders.mockReset().mockResolvedValue([
    { id: "provider", model: "model", provider_kind: "chat", is_enabled: true },
    { id: "new-provider", model: "new-model", provider_kind: "chat", is_enabled: true },
  ]);
  state.sendMessage.mockReset();
  state.sendMessage.mockResolvedValue(undefined);
  state.updateModel.mockReset();
  state.updatePolicy.mockReset();
  state.serverActiveRunId = "run";
});

afterEach(() => vi.unstubAllGlobals());

async function mount() {
  const view = render(
    <MemoryRouter>
      <ChatSession conversationId="conversation" />
    </MemoryRouter>,
  );
  await waitFor(() => expect(screen.getByText("Test")).toBeTruthy());
  const viewport = view.container.querySelector<HTMLElement>('[data-slot="conversation-virtual-viewport"]');
  if (viewport) {
    viewport.scrollTop = Number.MAX_SAFE_INTEGER;
    fireEvent.scroll(viewport);
  }
  await waitFor(() => expect(screen.getByTestId(state.messages.at(-1)!.id)).toBeTruthy());
  state.composerRenders = 0;
  state.messageRenders = [];
  state.sessionRenders = 0;
  return view;
}

function render(element: ReactElement) {
  const client = new QueryClient();
  return renderUI(element, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <ChatTestHost>{children}</ChatTestHost>
      </QueryClientProvider>
    ),
  });
}

test("a submitted cloud request waits for the confirmed run before enabling steering", async () => {
  state.status = "submitted";
  state.serverActiveRunId = null;
  await mount();
  expect(screen.getByRole("textbox").getAttribute("data-submit-while-loading")).toBe("pending");
  expect(state.submitInput).not.toHaveBeenCalled();
});

test.each(["streaming", "ready"])("a follow-up resumes only a disconnected active run (%s)", async (status) => {
  state.status = status;
  state.submitInput.mockImplementation(async (_id, runId, input) => ({
    clientMessageId: input.client_message_id,
    runId,
    text: "brief.md",
    mode: input.mode,
    state: "accepted",
  }));
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "发送已有会话附件" }));
  await waitFor(() =>
    expect(state.submitInput).toHaveBeenCalledWith(
      "conversation",
      "run",
      expect.objectContaining({
        parts: [
          expect.objectContaining({
            type: "file",
            filename: "brief.md",
            url: "/api/chat-server/conversations/conversation/files/upload/content",
          }),
          { type: "text", text: "请阅读并处理我附加的文件。" },
        ],
      }),
      expect.anything(),
    ),
  );
  expect(state.resumeStream).toHaveBeenCalledTimes(status === "ready" ? 1 : 0);
  expect(state.sendMessage).not.toHaveBeenCalled();
});

test("a retried mixed supplement keeps its message ID and its file before the instruction", async () => {
  state.submitInput.mockRejectedValueOnce(new Error("lost acknowledgement")).mockResolvedValue({
    clientMessageId: "accepted",
    runId: "run",
    text: "brief.md 解释这个文件，然后继续",
    mode: "follow-up",
    state: "accepted",
  });
  await mount();
  const submit = screen.getByRole("button", { name: "解释这个文件，然后继续" });
  fireEvent.click(submit);
  await waitFor(() => expect(state.submitInput).toHaveBeenCalledTimes(1));
  fireEvent.click(submit);
  await waitFor(() => expect(state.submitInput).toHaveBeenCalledTimes(2));
  const first = state.submitInput.mock.calls[0]![2];
  expect(state.submitInput.mock.calls[1]![2]).toEqual(first);
  expect(first.parts).toEqual([
    expect.objectContaining({ type: "file", filename: "brief.md" }),
    { type: "text", text: "解释这个文件，然后继续" },
  ]);
  expect(state.sendMessage).not.toHaveBeenCalled();
});

test("an attachment-only follow-up sends the uploaded document from the current conversation", async () => {
  state.status = "ready";
  state.serverActiveRunId = null;
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "发送已有会话附件" }));
  await waitFor(() =>
    expect(state.sendMessage).toHaveBeenCalledWith({
      parts: [
        {
          type: "file",
          mediaType: "text/markdown",
          filename: "brief.md",
          url: "/api/chat-server/conversations/conversation/files/upload/content",
        },
        { type: "text", text: "请阅读并处理我附加的文件。" },
      ],
    }),
  );
});

test("first request preserves composer parts after conversation creation", async () => {
  state.status = "ready";
  state.serverActiveRunId = null;
  const parts = [
    { type: "file" as const, mediaType: "text/markdown", filename: "brief.md", url: "/brief.md" },
    { type: "text" as const, text: "summarize" },
  ];

  render(
    <MemoryRouter>
      <ChatSession conversationId="conversation" externalRequest={{ id: "initial-request", parts }} />
    </MemoryRouter>,
  );

  await waitFor(() => expect(state.sendMessage).toHaveBeenCalledWith({ parts }));
});

test("hydrating an advertised UI tool never executes an action or submits a result", async () => {
  const executor = vi.fn(async () => []);
  render(
    <MemoryRouter>
      <ConversationProductContext.Provider value={{ api: canvas, product: "canvas" }}>
        <ChatSession conversationId="conversation" clientToolExecutor={executor} />
      </ConversationProductContext.Provider>
    </MemoryRouter>,
  );
  await waitFor(() => expect(screen.getByText("Test")).toBeTruthy());
  state.messages = [
    {
      id: "ui-tool",
      role: "assistant",
      parts: [
        {
          type: "tool-snapshot",
          toolCallId: "snapshot-one",
          state: "input-available",
          input: {},
          toolMetadata: { agent: { execution: "client", uiKind: "agent-ui" } },
        },
      ],
    } as UIMessage,
  ];
  await publish();
  expect(executor).not.toHaveBeenCalled();
});

test.each([
  { call: "ask", button: "提交", value: { data: { answers: { scope: { answers: ["云端"] } } } } },
  { call: "approval", button: "允许一次", value: { optionId: "accept-once" } },
])(
  "Cloud submits the projected $call binding and attaches to the replacement attempt",
  async ({ call, button, value }) => {
    state.status = "ready";
    state.serverActiveRunId = null;
    state.messages = [
      {
        id: "live",
        role: "assistant",
        parts: [
          call === "ask"
            ? {
                type: "tool-ask_user",
                toolCallId: call,
                state: "input-available",
                input: {
                  questions: [
                    {
                      id: "scope",
                      header: "部署",
                      question: "选择环境",
                      options: [{ label: "云端", description: "托管" }],
                    },
                  ],
                },
                toolMetadata: { agent: { execution: "client", uiKind: "ask-user" } },
              }
            : {
                type: "tool-bash",
                toolCallId: call,
                state: "approval-requested",
                input: {},
                approval: { id: "interaction" },
              },
        ],
      },
    ];
    state.bindings = [
      {
        source_session_id: "session",
        assistant_message_id: "live",
        tool_call_id: call,
        interaction_id: "interaction",
        subject_revision: 2,
        idempotency_key: "response-key",
        status: "open",
        request: { kind: call === "approval" ? "approval" : "question", prompt: "Continue?" },
        ...(call === "approval" && {
          approval_options: { accept_option_id: "accept-once", decline_option_id: "reject-once" },
        }),
      },
    ];
    await mount();
    if (call === "ask") fireEvent.click(screen.getByRole("radio", { name: /云端/ }));
    fireEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() =>
      expect(state.respond).toHaveBeenCalledWith("conversation", "interaction", {
        source_session_id: "session",
        subject_revision: 2,
        idempotency_key: "response-key",
        value,
      }),
    );
    expect(state.resumeStream).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: button })).toBeNull();
    expect(screen.queryByRole("status", { name: "正在加载问题" })).toBeNull();
    expect(
      screen
        .getByRole("button", { name: call === "ask" ? /ask_user\s*已回答/ : /bash\s*已处理/ })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(screen.queryByText("当前客户端不能处理此工具授权。")).toBeNull();
    expect(state.respond).toHaveBeenCalledOnce();
  },
);

test("editing a message on HTTP preserves its target and generates a new message id", async () => {
  vi.stubGlobal("crypto", { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) });
  state.status = "ready";
  state.messages = [{ id: "original-user", role: "user", parts: [{ type: "text", text: "original" }] }];
  await mount();
  const parts = [{ type: "text" as const, text: "edited" }];
  await act(async () => state.editMessage!("original-user", parts));
  expect(state.sendMessage).toHaveBeenCalledWith({
    id: expect.stringMatching(/^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/),
    messageId: "original-user",
    parts,
  });
});

test("text deltas do not rerender the composer, and typing/stop remain available", async () => {
  await mount();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "正在编辑的下一条消息" } });
  for (let i = 0; i < 20; i++) {
    state.messages = [{ id: "live", role: "assistant", parts: [{ type: "text", text: `输出 ${i}` }] }];
    await publish();
  }
  expect(screen.getByText("输出 19")).toBeTruthy();
  expect(state.composerRenders).toBe(0);
  expect(state.sessionRenders).toBe(0);
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("正在编辑的下一条消息");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "停止" })));
  expect(state.stop).toHaveBeenCalledOnce();
  expect(state.cancel).toHaveBeenCalledWith("conversation", "run", { skipErrorNotify: true });
});

test("a confirmed Stop clears the busy composer when the history read fails", async () => {
  state.status = "ready";
  await mount();
  expect(screen.getByRole("textbox").getAttribute("data-loading")).toBe("true");
  state.cancel.mockImplementationOnce(async () => {
    vi.mocked(getConversation).mockRejectedValueOnce(new Error("offline"));
    return { cancelled: true, status: "cancelled" };
  });
  fireEvent.click(screen.getByRole("button", { name: "停止" }));
  expect(await screen.findByRole("button", { name: "恢复与同步" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "重试停止" })).toBeNull();
  expect(screen.getByRole("textbox").getAttribute("data-loading")).toBe("false");
});

test("the latest plan snapshot stays inside the composer above its input while its successor streams", async () => {
  const plan = (toolCallId: string, step: string, status: "pending" | "in_progress" | "completed") => ({
    type: "tool-update_plan" as const,
    toolCallId,
    toolMetadata: { agent: { uiKind: "todo-list" } },
    state: "output-available" as const,
    input: {},
    output: { ok: true, status: "completed", data: { plan: [{ step, status }] } },
  });
  state.messages = [
    { id: "first-plan", role: "assistant", parts: [plan("first", "旧计划", "completed")] },
    { id: "next-request", role: "user", parts: [{ type: "text", text: "继续" }] },
    {
      id: "latest-plan",
      role: "assistant",
      parts: [
        plan("latest", "当前任务", "in_progress"),
        {
          type: "tool-update_plan",
          toolCallId: "streaming-successor",
          toolMetadata: { agent: { uiKind: "todo-list" } },
          state: "input-streaming",
          input: {},
        },
      ],
    },
  ] as UIMessage[];

  await mount();

  const progress = await screen.findByLabelText("任务进度");
  expect(progress.textContent).toContain("当前任务");
  expect(progress.textContent).not.toContain("旧计划");
  expect(progress.closest("footer")).toBeTruthy();
  expect(progress.compareDocumentPosition(screen.getByRole("textbox")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("the composer clears a completed turn plan when the next assistant turn starts", async () => {
  const oldReply = {
    id: "old-reply",
    role: "assistant" as const,
    parts: [
      {
        type: "tool-update_plan" as const,
        toolCallId: "old-plan",
        toolMetadata: { agent: { uiKind: "todo-list" } },
        state: "output-available" as const,
        input: {},
        output: { ok: true, status: "completed", data: { plan: [{ step: "旧任务", status: "completed" }] } },
      },
    ],
  };
  state.messages = [oldReply];
  await mount();
  expect((await screen.findByLabelText("任务进度")).textContent).toContain("旧任务");

  state.messages = [
    oldReply,
    { id: "next-request", role: "user", parts: [{ type: "text", text: "新任务" }] },
    { id: "new-reply", role: "assistant", parts: [] },
  ];
  await publish();

  await waitFor(() => expect(screen.queryByLabelText("任务进度")).toBeNull());
});

test("a published text delta is deferred outside the transport commit", async () => {
  await mount();
  state.messages = [{ id: "live", role: "assistant", parts: [{ type: "text", text: "实时增量" }] }];
  flushSync(() => state.listeners.forEach((notify) => notify()));
  expect(screen.queryByText("实时增量")).toBeNull();
  expect(await screen.findByText("实时增量")).toBeTruthy();
});

test("a running submission clears only after durable admission and renders in the transcript", async () => {
  let admit: (value: unknown) => void = () => {};
  state.submitInput.mockReturnValue(
    new Promise((resolve) => {
      admit = resolve;
    }),
  );
  state.getInput.mockResolvedValue({
    clientMessageId: "client-message",
    runId: "run",
    mode: "follow-up",
    text: "补充输入",
    state: "accepted",
    stepNumber: null,
    reason: null,
  });
  await mount();
  expect(screen.getByRole("textbox").hasAttribute("disabled")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "发送补充" }));
  await waitFor(() => expect(state.submitInput).toHaveBeenCalledOnce());
  expect(state.promptClear).not.toHaveBeenCalled();
  admit({
    clientMessageId: "client-message",
    runId: "run",
    mode: "follow-up",
    text: "补充输入",
    state: "accepted",
    stepNumber: null,
    reason: null,
  });
  await waitFor(() => expect(state.promptClear).toHaveBeenCalledOnce());
  expect(screen.getByLabelText("待发送消息").textContent).toContain("补充输入");
  expect(screen.getByLabelText("待发送消息").textContent).toContain("等待当前步骤结束后加入");
  expect(screen.getByRole("textbox").getAttribute("data-submit-while-loading")).toBe("true");
  expect(state.submitInput).toHaveBeenCalledWith(
    "conversation",
    "run",
    {
      expected_run_id: "run",
      client_message_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      parts: [{ type: "text", text: "补充输入" }],
      mode: "follow-up",
    },
    { skipErrorNotify: true },
  );

  state.messages = [
    {
      id: "assistant",
      role: "assistant",
      parts: [
        {
          type: "steering-message",
          id: "client-message",
          parts: [{ type: "text", text: "补充输入" }],
        },
      ],
    },
  ];
  await publish();
  expect(screen.queryByLabelText("待发送消息")).toBeNull();
});

test.each(["submit", "restore"])(
  "a late %s receipt cannot requeue a supplement already in the transcript",
  async (source) => {
    const receipt = {
      clientMessageId: "early-steer",
      runId: "run",
      mode: "follow-up",
      text: "补充输入",
      state: "accepted",
      stepNumber: null,
      reason: null,
    };
    let release!: () => void;
    const delay = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (source === "submit") state.submitInput.mockReturnValue(delay.then(() => receipt));
    else state.listInputs.mockReturnValue(delay.then(() => [receipt]));
    await mount();
    if (source === "submit") {
      fireEvent.click(screen.getByRole("button", { name: "发送补充" }));
      await waitFor(() => expect(state.submitInput).toHaveBeenCalledOnce());
    }
    state.messages = [
      {
        id: "assistant",
        role: "assistant",
        parts: [
          { type: "steering-message", id: receipt.clientMessageId, parts: [{ type: "text", text: receipt.text }] },
        ],
      },
    ];
    await publish();
    await act(async () => release());
    expect(screen.queryByLabelText("待发送消息")).toBeNull();
  },
);

test("keeps checking an unchanged pending receipt until delivery is confirmed", async () => {
  const pending = {
    clientMessageId: "queued",
    runId: "run",
    text: "仍在等待",
    mode: "follow-up",
    state: "accepted",
    stepNumber: null,
    reason: null,
  };
  state.listInputs.mockResolvedValue([pending]);
  state.getInput.mockResolvedValueOnce(pending).mockResolvedValue({ ...pending, state: "delivered", stepNumber: 1 });
  await mount();
  await screen.findByLabelText("待发送消息");
  await waitFor(() => expect(screen.queryByLabelText("待发送消息")).toBeNull(), { timeout: 3000 });
  expect(state.getInput).toHaveBeenCalledTimes(2);
});

test("a recovered failed supplement is available in history without pinning a pending bubble", async () => {
  state.status = "ready";
  state.serverActiveRunId = null;
  state.listInputs.mockResolvedValue([
    {
      clientMessageId: "client-message",
      runId: "run",
      mode: "follow-up",
      text: "恢复后的补充",
      state: "not_delivered",
      stepNumber: null,
      reason: "finished",
    },
  ]);
  await mount();
  const receipt = await screen.findByText("恢复后的补充");
  expect(receipt.closest("details")?.open).toBe(false);
  expect(receipt.closest("details")?.textContent).toContain("未加入当前任务");
  expect(screen.queryByLabelText("待发送消息")).toBeNull();
  expect(state.sendMessage).not.toHaveBeenCalled();
});

test("a live text delta does not render unchanged historical messages", async () => {
  const history: UIMessage[] = Array.from({ length: 30 }, (_, i) => ({
    id: `history-${i}`,
    role: "assistant",
    parts: [{ type: "text", text: `历史 ${i}` }],
  }));
  state.messages = [...history, ...state.messages];
  await mount();
  // Let conversation hydration and composer-side model discovery settle, then
  // measure only the render caused by the live SDK snapshot below.
  await publish();
  state.messageRenders = [];
  state.messages = [
    ...state.messages.slice(0, -1),
    { id: "live", role: "assistant", parts: [{ type: "text", text: "新内容" }] },
  ];
  await publish();
  expect(screen.getByText("新内容")).toBeTruthy();
  expect(state.messageRenders).toEqual(["live"]);
});

test("ready status reaches memoized controls", async () => {
  state.serverActiveRunId = null;
  await mount();
  expect(screen.queryByText("云端")).toBeNull();
  expect(screen.getByRole("textbox").getAttribute("data-loading")).toBe("true");
  state.status = "ready";
  await publish();
  expect(screen.getByRole("textbox").getAttribute("data-loading")).toBe("false");
  expect(screen.getByTestId("live").getAttribute("data-busy")).toBe("false");
});

test("a suspended transcript update does not block edits or cancellation", async () => {
  render(
    <MemoryRouter>
      <Suspense fallback={<div>正文加载中</div>}>
        <ChatSession conversationId="conversation" />
      </Suspense>
    </MemoryRouter>,
  );
  await waitFor(() => expect(screen.getByText("Test")).toBeTruthy());
  state.suspendedText = "尚未渲染的增量";
  state.messages = [{ id: "live", role: "assistant", parts: [{ type: "text", text: state.suspendedText }] }];
  await publish();
  expect(screen.queryByText("正文加载中")).toBeNull();
  expect(screen.getByText("输出")).toBeTruthy();
  expect(screen.queryByText("正在更新消息…")).toBeNull();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "仍然可以编辑" } });
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("仍然可以编辑");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "停止" })));
  expect(state.cancel).toHaveBeenCalledWith("conversation", "run", { skipErrorNotify: true });
});

async function publish() {
  await act(async () => {
    state.listeners.forEach((notify) => notify());
  });
}

test("the virtual window bounds mounted history and appending retains the reading anchor", async () => {
  state.messages = Array.from({ length: 100 }, (_, index) => ({
    id: `history-${index}`,
    role: "assistant",
    parts: [{ type: "text", text: `row ${index}` }],
  }));
  const view = await mount();
  expect(screen.getByTestId("history-99")).toBeTruthy();
  expect(screen.queryByTestId("history-0")).toBeNull();
  expect(view.container.querySelectorAll("[data-index]").length).toBeLessThan(20);
  const viewport = view.container.querySelector<HTMLElement>('[data-slot="conversation-virtual-viewport"]')!;
  viewport.scrollTop = 2_400;
  fireEvent.scroll(viewport);
  await waitFor(() => expect(screen.getByTestId("history-20")).toBeTruthy());
  state.messages = [...state.messages, { id: "new-turn", role: "user", parts: [{ type: "text", text: "next" }] }];
  await publish();
  expect(screen.getByTestId("history-20")).toBeTruthy();
  expect(screen.queryByTestId("new-turn")).toBeNull();
});

test("sends one conversation settings request per change while streaming", async () => {
  state.updateModel.mockResolvedValue(undefined);
  state.updatePolicy.mockResolvedValue(undefined);
  await mount();
  await waitFor(() => expect((screen.getByText("选择模型") as HTMLButtonElement).disabled).toBe(false));
  expect(state.listProviders).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ signal: expect.any(AbortSignal), skipErrorNotify: true }),
  );
  fireEvent.click(screen.getByText("选择模型"));
  await waitFor(() =>
    expect(state.updateModel).toHaveBeenNthCalledWith(1, "conversation", {
      provider_id: "new-provider",
      reasoning_effort: "medium",
    }),
  );
  await waitFor(() => expect((screen.getByText("选择推理") as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByText("选择推理"));
  fireEvent.click(screen.getByText("选择授权"));
  await waitFor(() =>
    expect(state.updateModel).toHaveBeenNthCalledWith(2, "conversation", {
      provider_id: "new-provider",
      reasoning_effort: "high",
    }),
  );
  expect(state.updatePolicy).toHaveBeenCalledExactlyOnceWith("conversation", {
    authorization_mode: "risk-based-approval",
  });
  expect(state.updateModel).toHaveBeenCalledTimes(2);
  expect(state.sendMessage).not.toHaveBeenCalled();
});
