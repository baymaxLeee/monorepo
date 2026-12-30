import { act, fireEvent, screen, within, render as renderRoot } from "@testing-library/react";
import { Profiler, StrictMode, type ComponentProps, type ReactElement } from "react";
import { beforeEach, expect, test, vi } from "vitest";

import type { InteractionPresentationBinding } from "../hooks/useInteractionResponseController";
import type { ChatUIMessage } from "../lib/chat-message";
import { followCloudAgentTree, type DelegatedTaskStreamFrame } from "../lib/delegated-task-stream";
import { ConversationHostContext, type ConversationHost } from "../lib/session-host";
import { ChatTestHost, renderConversation as render } from "../test/render";
import { AgentTreeProvider, AgentTreeObserver } from "./AgentTreeView";
import { ChatMessageView } from "./ChatMessageView";
import { ChatPrompt } from "./ChatPrompt";
import { ChatSubagents } from "./ChatSubagents";

vi.mock("@repo/ai-elements/prompt-input", () => ({ PromptInput: () => null }));

const bridge: Extract<ConversationHost, { kind: "local" }>["bridge"] = {
  openDelegatedTaskStream: vi.fn(),
  closeDelegatedTaskStream: vi.fn(),
  subscribe: vi.fn(),
};

let publish: ((frame: DelegatedTaskStreamFrame) => void) | undefined;
const streamCalls: Array<{
  conversationId: string;
  taskId: string;
  parentSessionId: string | undefined;
  publish: (frame: DelegatedTaskStreamFrame) => void;
  signal: AbortSignal;
}> = [];
vi.mock("../lib/delegated-task-stream", () => ({
  followCloudAgentTree: vi.fn(),
  followDelegatedTaskStream: vi.fn(
    async (
      _host: unknown,
      conversationId: string,
      taskId: string,
      parentSessionId: string | undefined,
      onFrame: (frame: DelegatedTaskStreamFrame) => void,
      signal: AbortSignal,
    ) => {
      publish = onFrame;
      streamCalls.push({ conversationId, taskId, parentSessionId, publish: onFrame, signal });
    },
  ),
}));

function TestConversation({
  value,
  children,
  showCard = true,
}: {
  value: Pick<ConversationHost, "submitInteractionResponse">;
  children: ReactElement<ComponentProps<typeof ChatSubagents>>;
  showCard?: boolean;
}) {
  const conversationId = children.props.conversationId!;
  const messages: ChatUIMessage[] = [{ id: "root-turn", role: "assistant", parts: [children.props.part] }];
  return (
    <ConversationHostContext.Provider value={{ kind: "local", bridge, ...value }}>
      <AgentTreeProvider conversationId={conversationId} rootMessages={messages}>
        <AgentTreeObserver messages={messages} />
        <ChatPrompt />
        {showCard && children}
      </AgentTreeProvider>
    </ConversationHostContext.Provider>
  );
}

beforeEach(() => {
  publish = undefined;
  streamCalls.length = 0;
});

const worker = {
  type: "tool-spawn_agent",
  toolCallId: "start",
  state: "output-available",
  input: { task_name: "budget", message: "核算四人露营的费用。" },
  output: { taskId: "one", name: "budget" },
} as const;

function runningFrame(cursor: number): DelegatedTaskStreamFrame {
  return {
    childSessionId: "session",
    cursor,
    status: "working",
    interactionBindings: [],
    messages: [
      {
        id: "reply",
        role: "assistant",
        metadata: { status: "streaming" },
        parts: [{ type: "text", text: `预算进度 ${cursor}`, state: "streaming" }],
      },
    ],
  };
}

function parentBubble(text: string) {
  const message = screen.getByText(text);
  const bubble = message.closest('[data-slot="bubble"]');
  expect(bubble?.getAttribute("data-align")).toBe("end");
  expect(bubble?.closest('[data-slot="message"]')?.getAttribute("data-align")).toBe("end");
  return message;
}

test("the child starts with one visible parent bubble that stays stable across snapshots", async () => {
  render(
    <TestConversation value={{ submitInteractionResponse: vi.fn(async () => {}) }}>
      <ChatSubagents conversationId="root" part={worker} />
    </TestConversation>,
  );
  await act(async () => publish?.(runningFrame(1)));
  expect(screen.getByText("预算进度 1")).toBeTruthy();
  const assignment = parentBubble(worker.input.message);
  expect(screen.queryByRole("button", { name: /任务说明/ })).toBeNull();
  await act(async () => publish?.(runningFrame(2)));
  expect(parentBubble(worker.input.message)).toBe(assignment);
  const card = screen.getByRole("button", { name: /budget.*运行中/ });
  expect(card.getAttribute("aria-expanded")).toBe("true");
});

test("a workflow in a subagent keeps child approvals at the composer without adding tool rows", async () => {
  const submit = vi.fn(async () => true);
  render(
    <TestConversation value={{ submitInteractionResponse: submit }}>
      <ChatSubagents conversationId="root" part={worker} />
    </TestConversation>,
  );
  const frame = approvalFrame("child");
  frame.messages[0].parts = [
    { type: "tool-workflow", toolCallId: "batch", state: "input-available", input: { js: "return 1" } },
    {
      type: "tool-bash",
      toolCallId: "bash",
      toolMetadata: { agent: { parentCallId: "batch" } },
      input: { command: "ls" },
      state: "approval-requested",
      approval: { id: "approval" },
    },
  ];
  await act(async () => publish?.(frame));
  const trigger = await screen.findByRole("button", { name: /^workflow\s*执行中$/ });
  fireEvent.click(trigger);
  expect(screen.getByText("return 1")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /bash.*等待授权/ })).toBeNull();
  const approval = screen.getByRole("region", { name: "会话审批" });
  expect(within(approval).getByText("ls")).toBeTruthy();
  expect(submit).not.toHaveBeenCalled();
});

test("a failed start preserves the original assignment and failure without a phantom reply", async () => {
  render(
    <TestConversation value={{ submitInteractionResponse: vi.fn(async () => {}) }}>
      <ChatSubagents conversationId="root" part={worker} />
    </TestConversation>,
  );
  await act(async () => publish?.({ ...runningFrame(1), status: "failed", messages: [] }));
  expect(screen.getByRole("button", { name: /失败/ })).toBeTruthy();
  parentBubble(worker.input.message);
  expect(screen.queryByRole("button", { name: /运行中/ })).toBeNull();
});

test("a long expanded child keeps every row and its interaction state inside the shared viewport", async () => {
  const childMessages: ChatUIMessage[] = Array.from({ length: 80 }, (_, index) => ({
    id: `child-${index}`,
    role: "assistant",
    parts: [{ type: "text", text: `child row ${index}` }],
  }));
  const view = render(
    <div data-slot="conversation-virtual-viewport" style={{ height: 800, overflowY: "auto" }}>
      <TestConversation value={{ submitInteractionResponse: vi.fn(async () => {}) }}>
        <ChatSubagents conversationId="root" part={worker} />
      </TestConversation>
    </div>,
  );
  await act(async () =>
    publish?.({
      ...runningFrame(1),
      messages: childMessages,
    }),
  );
  expect(screen.getByText("child row 0")).toBeTruthy();
  const focused = screen.getByText("child row 40");
  focused.tabIndex = 0;
  focused.focus();
  expect(document.activeElement).toBe(focused);
  await act(async () =>
    publish?.({
      ...runningFrame(2),
      messages: [
        ...childMessages,
        { id: "child-80", role: "assistant", parts: [{ type: "text", text: "child row 80" }] },
      ],
    }),
  );
  expect(view.container.querySelector('[data-slot="delegated-transcript"]')).toBeNull();
  expect(screen.getByText("child row 80")).toBeTruthy();
  expect(screen.getByText("child row 40")).toBe(focused);
  expect(document.activeElement).toBe(focused);
});

test("a running child receives one parent supplement after reporting and keeps it on replay", async () => {
  const follow = vi.mocked(followCloudAgentTree);
  follow.mockResolvedValueOnce(undefined);
  const messages: ChatUIMessage[] = [{ id: "root", role: "assistant", parts: [worker] }];
  render(
    <AgentTreeProvider conversationId="root">
      <AgentTreeObserver messages={messages} />
      <ChatSubagents conversationId="root" part={worker} />
    </AgentTreeProvider>,
  );
  const send = follow.mock.calls[0][1];
  const publishFrame = async (cursor: number, parts: ChatUIMessage["parts"], completed = false) => {
    const frame: DelegatedTaskStreamFrame = {
      childSessionId: "session",
      cursor,
      status: completed ? "completed" : "working",
      interactionBindings: [],
      messages: [
        { id: "reply", role: "assistant", metadata: { status: completed ? "completed" : "streaming" }, parts },
      ],
    };
    await act(async () => send({ taskId: "one", name: "budget", frame }));
  };
  const report: ChatUIMessage["parts"] = [
    { type: "text", text: "四人两天共 400 元。" },
    {
      type: "tool-send_message",
      toolCallId: "report",
      state: "output-available",
      input: { target: "parent", message: "餐费 400 元。" },
      output: { status: "queued" },
      toolMetadata: { agent: { uiKind: "subagent" } },
    },
  ];
  await publishFrame(6, report);
  const receipt = await screen.findByRole("button", { name: "send_message parent · 已入队" });
  expect(screen.queryByRole("complementary")).toBeNull();

  const delivered: ChatUIMessage["parts"] = [
    ...report,
    { type: "steering-message", id: "agent-message-parent:water", parts: [{ type: "text", text: "加上饮用水费。" }] },
  ];
  await publishFrame(7, delivered);
  const note = await screen.findByRole("complementary", { name: "主 Agent 补充" });
  expect(within(note).getByText("加上饮用水费。")).toBeTruthy();
  expect(note.closest('[data-slot="message"]')?.getAttribute("data-align")).toBe("start");
  expect(receipt.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  await publishFrame(6, report);
  expect(screen.getByRole("complementary")).toBe(note);
  await publishFrame(8, [...delivered, { type: "step-start" }, { type: "text", text: "合计 440 元。" }], true);
  fireEvent.click(screen.getByRole("button", { name: /budget.*已完成/ }));
  const replayed = screen.getByRole("complementary", { name: "主 Agent 补充" });
  expect(within(replayed).getByText("加上饮用水费。")).toBeTruthy();
  expect(
    replayed.compareDocumentPosition(screen.getByText("合计 440 元。")) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

test("text frames leave the composer, sibling and folded task idle and reopening reads the latest cursor", async () => {
  const other = { ...worker, toolCallId: "start-two", input: { task_name: "packing" }, output: { taskId: "two" } };
  const messages: ChatUIMessage[] = [{ id: "root-turn", role: "assistant", parts: [worker, other] }];
  const composer = vi.fn();
  const sibling = vi.fn();
  const task = vi.fn();
  render(
    <ConversationHostContext.Provider
      value={{ kind: "local", bridge, submitInteractionResponse: vi.fn(async () => {}) }}
    >
      <AgentTreeProvider conversationId="root" rootMessages={messages}>
        <AgentTreeObserver messages={messages} />
        <Profiler id="composer" onRender={composer}>
          <ChatPrompt />
        </Profiler>
        <Profiler id="budget" onRender={task}>
          <ChatSubagents conversationId="root" part={worker} />
        </Profiler>
        <Profiler id="packing" onRender={sibling}>
          <ChatSubagents conversationId="root" part={other} />
        </Profiler>
      </AgentTreeProvider>
    </ConversationHostContext.Provider>,
  );
  const stream = streamCalls[0];
  await act(async () => stream.publish(runningFrame(1)));
  const card = screen.getByRole("button", { name: /budget.*运行中/ });
  fireEvent.click(card);
  composer.mockClear();
  sibling.mockClear();
  task.mockClear();
  for (let cursor = 2; cursor <= 21; cursor++) await act(async () => stream.publish(runningFrame(cursor)));
  expect([composer.mock.calls.length, sibling.mock.calls.length, task.mock.calls.length]).toEqual([0, 0, 0]);
  expect(screen.queryByText("预算进度 21")).toBeNull();
  fireEvent.click(card);
  expect(screen.getByText("预算进度 21")).toBeTruthy();
  await act(async () => stream.publish({ ...runningFrame(22), status: "completed" }));
  expect(screen.getByRole("button", { name: /budget.*已完成/ }).getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("预算进度 22")).toBeTruthy();
  expect(streamCalls).toHaveLength(2);
  expect(stream.signal.aborted).toBe(false);
});

test("a cloud disconnect and retry keep the open task and its partial text in place", async () => {
  const follow = vi.mocked(followCloudAgentTree);
  const active = Promise.withResolvers<void>();
  follow.mockReturnValueOnce(active.promise).mockResolvedValueOnce(undefined);
  const messages: ChatUIMessage[] = [{ id: "msg", role: "assistant", parts: [worker] }];
  const longFrame = {
    ...runningFrame(2),
    messages: [
      ...Array.from(
        { length: 25 },
        (_, index): ChatUIMessage => ({
          id: `progress-${index}`,
          role: "assistant",
          parts: [{ type: "text", text: `长任务进度 ${index}` }],
        }),
      ),
      ...runningFrame(2).messages,
    ],
  };
  render(
    <AgentTreeProvider conversationId="root">
      <AgentTreeObserver messages={messages} />
      <ChatSubagents conversationId="root" part={worker} />
      <ChatPrompt />
    </AgentTreeProvider>,
  );
  await act(async () => follow.mock.calls[0][1]({ taskId: "one", name: "budget", frame: longFrame }));
  const partial = await screen.findByText("预算进度 2");
  await act(async () => active.reject(new Error("连接失败")));
  expect(screen.getByRole("button", { name: "budget · 连接中断" }).getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("预算进度 2")).toBe(partial);
  fireEvent.click(screen.getByRole("button", { name: "重新连接" }));
  expect(screen.getByText("预算进度 2")).toBe(partial);
  await act(async () => follow.mock.calls[1][1]({ taskId: "one", name: "budget", frame: runningFrame(3) }));
  expect(await screen.findByText("预算进度 3")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("one shared cloud error offers one retry even with several folded or virtualized cards", async () => {
  const follow = vi.mocked(followCloudAgentTree);
  follow.mockRejectedValueOnce(new Error("子任务消息流连接失败（403）")).mockResolvedValueOnce(undefined);
  const other = { ...worker, toolCallId: "two", input: { task_name: "packing" }, output: { taskId: "two" } };
  const messages: ChatUIMessage[] = [{ id: "msg", role: "assistant", parts: [worker, other] }];
  const view = render(
    <AgentTreeProvider conversationId="root">
      <AgentTreeObserver messages={messages} />
      <ChatSubagents conversationId="root" part={worker} />
      <ChatSubagents conversationId="root" part={other} />
      <ChatPrompt />
    </AgentTreeProvider>,
  );
  await screen.findAllByRole("button", { name: /连接中断/ });
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(follow).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "重新连接" }));
  expect(follow).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
  const [, receive, signal] = follow.mock.calls[1];
  await act(async () => receive({ taskId: "one", name: "budget", frame: runningFrame(3) }));
  expect(screen.getByText("预算进度 3")).toBeTruthy();
  view.unmount();
  expect(signal.aborted).toBe(true);
});

test("StrictMode reinstalls observation and ignores frames from the disposed subscription", async () => {
  const child = (
    <ChatSubagents
      conversationId="root"
      part={{
        type: "tool-spawn_agent",
        toolCallId: "spawn",
        state: "output-available",
        input: { task_name: "child" },
        output: { taskId: "task" },
      }}
    />
  );
  const view = renderRoot(
    <StrictMode>
      <ChatTestHost>
        <TestConversation value={{ submitInteractionResponse: vi.fn(async () => {}) }}>{child}</TestConversation>
      </ChatTestHost>
    </StrictMode>,
  );
  expect(streamCalls).toHaveLength(2);
  expect(streamCalls[0].signal.aborted).toBe(true);
  expect(streamCalls[1].signal.aborted).toBe(false);
  await act(async () => streamCalls[0].publish(approvalFrame("obsolete-child")));
  expect(screen.queryByRole("region", { name: "会话审批" })).toBeNull();
  await act(async () => streamCalls[1].publish(approvalFrame("child")));
  expect(screen.getByRole("region", { name: "会话审批" })).toBeTruthy();
  view.unmount();
  expect(streamCalls.every(({ signal }) => signal.aborted)).toBe(true);
});

test("a followup receipt restores the existing child when spawn is outside the history page", async () => {
  const followup: ChatUIMessage = {
    id: "later",
    role: "assistant",
    parts: [
      {
        type: "tool-followup_task",
        toolCallId: "continue",
        state: "output-available",
        input: { target: "child", message: "继续" },
        output: { taskId: "task" },
      },
    ],
  };
  const tree = (messages: ChatUIMessage[]) => (
    <ConversationHostContext.Provider
      value={{ kind: "local", bridge, submitInteractionResponse: vi.fn(async () => {}) }}
    >
      <AgentTreeProvider conversationId="root">
        <AgentTreeObserver messages={messages} />
        <ChatPrompt />
      </AgentTreeProvider>
    </ConversationHostContext.Provider>
  );
  const view = render(tree([followup]));
  expect(streamCalls).toHaveLength(1);
  await act(async () => streamCalls[0].publish(approvalFrame("child")));
  expect(screen.getByRole("region", { name: "会话审批" })).toBeTruthy();
  view.rerender(
    tree([
      {
        id: "earlier",
        role: "assistant",
        parts: [
          {
            type: "tool-spawn_agent",
            toolCallId: "spawn",
            state: "output-available",
            input: { task_name: "child" },
            output: { taskId: "task" },
          },
        ],
      },
      followup,
    ]),
  );
  expect(streamCalls).toHaveLength(1);
});

test("a parent rerender with an equivalent Cloud host does not restart the child stream", () => {
  const submitInteractionResponse = vi.fn(async () => {});
  const child = (
    <ChatSubagents
      conversationId="root-conversation"
      part={{
        type: "tool-spawn_agent",
        toolCallId: "spawn",
        state: "output-available",
        preliminary: true,
        input: { task_name: "child", message: "inspect" },
        output: { taskId: "child-task" },
      }}
    />
  );
  const view = render(<TestConversation value={{ submitInteractionResponse }}>{child}</TestConversation>);
  expect(streamCalls).toHaveLength(1);
  view.rerender(<TestConversation value={{ submitInteractionResponse }}>{child}</TestConversation>);
  expect(streamCalls).toHaveLength(1);
});

test("a nested Subagent keeps the root conversation route and authorizes through its direct parent ChildSession", async () => {
  render(
    <TestConversation value={{ submitInteractionResponse: vi.fn(async () => {}) }}>
      <ChatSubagents
        conversationId="root-conversation"
        part={{
          type: "tool-spawn_agent",
          toolCallId: "spawn",
          state: "output-available",
          preliminary: true,
          input: { task_name: "child", message: "inspect" },
          output: { taskId: "child-task" },
        }}
      />
    </TestConversation>,
  );
  expect(streamCalls[0]).toMatchObject({
    conversationId: "root-conversation",
    taskId: "child-task",
    parentSessionId: undefined,
  });
  await act(async () => {
    streamCalls[0]?.publish({
      childSessionId: "child-session",
      cursor: 3,
      status: "working",
      interactionBindings: [],
      messages: [
        {
          id: "child-turn",
          role: "assistant",
          metadata: { status: "streaming" },
          parts: [
            {
              type: "tool-spawn_agent",
              toolCallId: "grandchild-spawn",
              state: "output-available",
              preliminary: true,
              input: { task_name: "grandchild", message: "inspect deeper" },
              output: { taskId: "grandchild-task" },
              toolMetadata: { agent: { uiKind: "subagent" } },
            },
          ],
        },
      ],
    });
  });
  expect(await screen.findByRole("button", { name: "grandchild · 已派发" })).toBeTruthy();
  expect(streamCalls[1]).toMatchObject({
    conversationId: "root-conversation",
    taskId: "grandchild-task",
    parentSessionId: "child-session",
  });
  fireEvent.click(screen.getByRole("button", { name: "grandchild · 已派发" }));
  const initial = parentBubble("inspect deeper");
  await act(async () => streamCalls[1].publish(runningFrame(4)));
  const reads: ChatUIMessage["parts"] = ["a.ts", "b.ts"].map((path) => ({
    type: "tool-read_file",
    toolCallId: path,
    state: "output-available",
    input: { path },
    output: path,
  }));
  const progress = (done: boolean): ChatUIMessage => ({
    id: "reply",
    role: "assistant",
    metadata: done
      ? { status: "completed", durationMs: 42000 }
      : { status: "streaming", startedAt: new Date(Date.now() - 41000).toISOString() },
    parts: [
      { type: "step-start" },
      { type: "text", text: "核对文件" },
      ...reads,
      ...(done ? [{ type: "text" as const, text: "核对完成" }] : []),
    ],
  });
  await act(async () => streamCalls[1].publish({ ...runningFrame(5), messages: [progress(false)] }));
  const turn = await screen.findByRole("button", { name: /处理中，已用时/ });
  const group = screen.getByRole("button", { name: /read_file a.ts、b.ts · 2 次调用/ });
  expect(group.querySelector(".lucide-chevron-right")).toBeTruthy();
  fireEvent.click(group);
  expect(group.querySelector(".lucide-chevron-down")).toBeTruthy();
  const first = screen.getByRole("button", { name: /read_file a.ts\s*已完成/ }).closest('[data-slot="message"]');
  const last = screen.getByRole("button", { name: /read_file b.ts\s*已完成/ }).closest('[data-slot="message"]');
  expect(first?.nextElementSibling).toBe(last);
  expect(first?.classList.contains("pb-3")).toBe(false);
  await act(async () =>
    streamCalls[1].publish({ ...runningFrame(6), status: "completed", messages: [progress(true)] }),
  );
  expect(await screen.findByRole("button", { name: "用时 42 秒" })).toBe(turn);
  expect(turn.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByText("核对完成")).toBeTruthy();
  fireEvent.click(turn);
  expect(screen.getByRole("button", { name: /read_file a.ts、b.ts · 2 次调用/ }).getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(parentBubble("inspect deeper")).toBe(initial);
  expect(screen.queryByText(/agent_assignment|父会话的历史/)).toBeNull();
});

test.each([
  ["tool-wait_agent", "wait_agent"],
  ["tool-list_agents", "list_agents"],
] as const)("%s has no empty disclosure while waiting for the first snapshot", (type, title) => {
  render(<ChatSubagents part={{ type, toolCallId: "pending", input: {}, state: "input-available" }} />);
  expect(screen.getByText(title)).toBeTruthy();
  expect(screen.getByText("进行中")).toBeTruthy();
  expect(screen.getByRole("button").hasAttribute("disabled")).toBe(true);
});

test("spawn is pending until the child starts", () => {
  render(
    <ChatSubagents
      part={{
        type: "tool-spawn_agent",
        toolCallId: "spawn",
        input: { task_name: "research", message: "汇总资料" },
        state: "input-available",
      }}
    />,
  );
  const trigger = screen.getByRole("button", { name: "spawn_agent research · 启动中" });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);
  expect(screen.getByText("汇总资料")).toBeTruthy();
});

test("a successful empty list of tasks completes", () => {
  render(
    <ChatSubagents
      part={{
        type: "tool-list_agents",
        toolCallId: "list",
        input: {},
        state: "output-available",
        output: { ok: true, status: "completed", data: { tasks: [] } },
      }}
    />,
  );
  expect(screen.getByRole("button", { name: "list_agents · 已完成" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /list_agents/ }));
  expect(screen.getByText("当时没有子任务")).toBeTruthy();
});

test("list_agents shows an idle task without marking its latest Turn successful", () => {
  const view = render(
    <ChatSubagents
      part={{
        type: "tool-list_agents",
        toolCallId: "list",
        input: {},
        state: "output-available",
        output: {
          ok: true,
          status: "completed",
          data: { tasks: [{ taskId: "task", name: "worker", status: "idle" }] },
        },
      }}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: /list_agents/ }));
  expect(screen.getByText("worker · 空闲")).toBeTruthy();
  expect(screen.getByRole("button", { name: "list_agents · 已完成" })).toBeTruthy();
  expect(view.container.querySelector(".lucide-users")).toBeTruthy();
  expect(view.container.querySelector(".lucide-check")).toBeNull();
});

test.each([
  ["timeout", "等待超时"],
  ["activity", "收到更新"],
  ["input", "收到新输入"],
])("wait_agent exposes the actual %s result and the contemporaneous task states", (status, label) => {
  render(
    <ChatSubagents
      part={{
        type: "tool-wait_agent",
        toolCallId: "wait",
        state: "output-available",
        input: {},
        output: {
          ok: true,
          status: "completed",
          data: { status, tasks: [{ taskId: "t", name: "packing", status: "working" }] },
        },
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: `wait_agent · ${label}` }));
  const snapshot = screen.getByRole("list", { name: "当时的任务状态" });
  expect(within(snapshot).getByText("packing · 运行中")).toBeTruthy();
  expect(snapshot.querySelector('[data-status="running"], .animate-spin')).toBeNull();
});

test("a failed delegation result does not look like a successful wait", () => {
  render(
    <ChatSubagents
      part={{
        type: "tool-wait_agent",
        toolCallId: "wait",
        state: "output-available",
        input: {},
        output: {
          ok: false,
          status: "failed",
          error: { code: "unavailable", message: "子任务不可用", retryable: true },
        },
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "wait_agent · 失败" }));
  expect(screen.getByRole("alert").textContent).toContain("子任务不可用");
});

test("send_message stays a regular tool card in the sender transcript", () => {
  render(
    <ChatSubagents
      part={{
        type: "tool-send_message",
        toolCallId: "send",
        input: { target: "child-task", message: "请先核对成本口径。" },
        state: "output-available",
        output: { taskId: "child-task", status: "queued" },
      }}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "send_message · 已入队" }));
  expect(screen.getByText("请先核对成本口径。")).toBeTruthy();
  expect(screen.queryByText(/child-task/)).toBeNull();
  expect(screen.queryByRole("complementary", { name: "主 Agent 补充" })).toBeNull();
});

test.each([
  ["completed", "已完成"],
  ["failed", "失败"],
  ["cancelled", "已取消"],
] as const)("a child with status %s displays %s and only success permits follow-up", async (status, label) => {
  render(
    <TestConversation value={{ submitInteractionResponse: vi.fn(async () => {}) }}>
      <ChatSubagents
        conversationId="parent"
        part={{
          type: "tool-spawn_agent",
          toolCallId: "spawn",
          state: "output-available",
          input: { task_name: "worker" },
          output: { taskId: "task" },
        }}
      />
    </TestConversation>,
  );
  const frame = {
    ...approvalFrame("child"),
    status,
    messages: [],
    interactionBindings: [],
  };
  await act(async () => publish?.(frame));
  expect(screen.getByRole("button", { name: `worker · ${label}` })).toBeTruthy();

  if (status === "completed") {
    await act(async () => publish?.({ ...frame, cursor: 2, status: "working" }));
    expect(screen.getByRole("button", { name: "worker · 运行中" })).toBeTruthy();
  }
});

test("child thinking is a transient status in the same Subagent card across Turns", async () => {
  render(
    <TestConversation value={{ submitInteractionResponse: vi.fn(async () => {}) }}>
      <ChatSubagents
        conversationId="parent"
        part={{
          type: "tool-spawn_agent",
          toolCallId: "spawn",
          state: "output-available",
          preliminary: true,
          input: { task_name: "worker", message: "inspect" },
          output: { taskId: "task" },
        }}
      />
    </TestConversation>,
  );
  expect(await screen.findByRole("button", { name: "worker · 已派发" })).toBeTruthy();
  await act(async () => {
    publish?.({
      childSessionId: "child",
      cursor: 4,
      status: "completed",
      interactionBindings: [],
      messages: [
        {
          id: "turn-1",
          role: "assistant",
          metadata: { status: "completed" },
          parts: [{ type: "text", text: "需要主 Agent 决策" }],
        },
      ],
    });
  });
  fireEvent.click(screen.getByRole("button", { name: "worker · 已完成" }));
  expect(screen.getByText("需要主 Agent 决策")).toBeTruthy();
  const update = (cursor: number, parts: ChatUIMessage["parts"]) =>
    act(async () => {
      publish?.({
        childSessionId: "child",
        cursor,
        status: "working",
        interactionBindings: [],
        messages: [
          {
            id: "turn-1",
            role: "assistant",
            metadata: { status: "completed" },
            parts: [{ type: "text", text: "需要主 Agent 决策" }],
          },
          {
            id: "agent-message_parent_followup",
            role: "user",
            parts: [{ type: "text", text: "预算按三年口径继续。" }],
          },
          {
            id: "turn-2",
            role: "assistant",
            metadata: { status: "streaming" },
            parts,
          },
        ],
      });
    });
  const live = { type: "reasoning", text: "收到回复后继续", state: "streaming" } as const;
  await update(9, [live]);
  expect(screen.getByRole("button", { name: "worker · 运行中" })).toBeTruthy();
  expect(screen.getByText("正在思考").closest("button")).toBeNull();
  expect(screen.queryByText(live.text)).toBeNull();
  const summary = { ...live, id: "r1", text: "**核对三年预算**" };
  await update(10, [summary]);
  expect(await screen.findByText(/核对三年预算/)).toBeTruthy();
  const thinking = screen.getByText("正在思考").closest('[role="status"]');
  expect(thinking?.querySelector(".lucide-brain")).toBeTruthy();
  expect(thinking?.textContent).toBe("正在思考 · 核对三年预算");
  await update(11, [summary, { type: "text", text: "正在执行新 Turn", state: "streaming" }]);
  expect(await screen.findByText("正在执行新 Turn")).toBeTruthy();
  expect(screen.queryByText("正在思考")).toBeNull();
  expect(screen.queryByText(/核对三年预算/)).toBeNull();
  expect(screen.queryByText(live.text)).toBeNull();
  parentBubble("预算按三年口径继续。");
  expect(screen.queryByRole("button", { name: "主 Agent 追加说明" })).toBeNull();
  expect(screen.getAllByText("需要主 Agent 决策")).toHaveLength(1);
});

test("a follow-up shows which task received the dispatch without duplicating its transcript", () => {
  render(
    <ChatSubagents
      part={{
        type: "tool-followup_task",
        toolCallId: "again",
        state: "output-available",
        input: { target: "budget", message: "改成五人" },
        output: { taskId: "opaque-id" },
      }}
    />,
  );
  const receipt = screen.getByRole("button", { name: "followup_task budget · 已派发" });
  expect(receipt.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(receipt);
  expect(screen.getByText("改成五人")).toBeTruthy();
  expect(screen.queryByText(/opaque-id/)).toBeNull();
});

const approvalBinding = (sourceSessionId: string): InteractionPresentationBinding => ({
  sourceSessionId,
  assistantMessageId: "turn",
  toolCallId: "bash",
  interactionId: "approval",
  subjectRevision: 1,
  idempotencyKey: "answer",
  status: "open",
  request: { kind: "approval", prompt: "Run command?" },
  approvalOptions: { acceptOptionId: "accept", declineOptionId: "decline", sessionOptionId: "approve-for-session" },
});
const approvalFrame = (sourceSessionId: string): DelegatedTaskStreamFrame => ({
  childSessionId: sourceSessionId,
  cursor: 1,
  status: "working",
  interactionBindings: [approvalBinding(sourceSessionId)],
  messages: [
    {
      id: "turn",
      role: "assistant",
      parts: [
        {
          type: "tool-bash",
          toolCallId: "bash",
          input: { command: "ls" },
          state: "approval-requested",
          approval: { id: "approval" },
        },
      ],
    },
  ],
});

test("unrelated tokens preserve an open approval but a changed command reaches its preview", async () => {
  const composer = vi.fn();
  const messages: ChatUIMessage[] = [{ id: "msg", role: "assistant", parts: [worker] }];
  render(
    <ConversationHostContext.Provider
      value={{ kind: "local", bridge, submitInteractionResponse: vi.fn(async () => true) }}
    >
      <AgentTreeProvider conversationId="root">
        <AgentTreeObserver messages={messages} />
        <Profiler id="composer" onRender={composer}>
          <ChatPrompt />
        </Profiler>
      </AgentTreeProvider>
    </ConversationHostContext.Provider>,
  );
  await act(async () => publish?.(approvalFrame("child")));
  const original = screen.getByText("ls");
  composer.mockClear();
  for (let cursor = 2; cursor < 8; cursor++) {
    const frame = approvalFrame("child");
    await act(async () =>
      publish?.({ ...frame, cursor, messages: [...frame.messages, ...runningFrame(cursor).messages] }),
    );
  }
  expect(composer).not.toHaveBeenCalled();
  expect(screen.getByText("ls")).toBe(original);
  const changed = approvalFrame("child");
  const tool = changed.messages[0].parts[0];
  if ("input" in tool) tool.input = { command: "pwd" };
  await act(async () => publish?.({ ...changed, cursor: 8 }));
  expect(screen.getByText("pwd")).toBeTruthy();
  expect(screen.queryByText("ls")).toBeNull();
});

test("collapsed/unmounted child cards still expose descendant approvals only at the root and route exact responses", async () => {
  const submit = vi.fn(async () => true);
  const child = (
    <ChatSubagents
      conversationId="root"
      part={{
        type: "tool-spawn_agent",
        toolCallId: "spawn",
        state: "output-available",
        input: { task_name: "child" },
        output: { taskId: "task" },
      }}
    />
  );
  const view = render(
    <TestConversation value={{ submitInteractionResponse: submit }} showCard={false}>
      {child}
    </TestConversation>,
  );
  await act(async () =>
    streamCalls[0].publish({
      ...approvalFrame("child"),
      messages: [
        ...approvalFrame("child").messages,
        {
          id: "spawn-turn",
          role: "assistant",
          parts: [
            {
              type: "tool-spawn_agent",
              toolCallId: "spawn-nested",
              input: { task_name: "grandchild" },
              state: "output-available",
              output: { taskId: "nested" },
            },
          ],
        },
      ],
    }),
  );
  expect(streamCalls).toHaveLength(2);
  await act(async () => streamCalls[1].publish(approvalFrame("grandchild")));
  const approvals = screen.getByRole("region", { name: "会话审批" });
  expect(within(approvals).getByText("另有 1 项待审批")).toBeTruthy();
  fireEvent.click(within(approvals).getByRole("button", { name: "更多批准选项" }));
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "允许本会话" })));
  expect(submit).toHaveBeenCalledExactlyOnceWith({
    sourceSessionId: "child",
    interactionId: "approval",
    subjectRevision: 1,
    idempotencyKey: "answer",
    value: { optionId: "approve-for-session" },
  });
  expect(within(approvals).getAllByRole("button", { name: "更多批准选项" })).toHaveLength(1);
  view.rerender(<TestConversation value={{ submitInteractionResponse: submit }}>{child}</TestConversation>);
  expect(await screen.findByText("等待你在主会话中审批。")).toBeTruthy();
  expect(streamCalls).toHaveLength(2);
  expect(screen.getAllByRole("button", { name: "更多批准选项" })).toHaveLength(1);
  view.unmount();
  expect(streamCalls.every(({ signal }) => signal.aborted)).toBe(true);
});

test.each(["cloud", "local"])(
  "a running %s child opens only its inline file references through the root viewer",
  async (host) => {
    const follow = vi.mocked(followCloudAgentTree);
    follow.mockResolvedValueOnce(undefined);
    const message: ChatUIMessage = {
      id: "root-turn",
      role: "assistant",
      parts: [{ ...worker, toolMetadata: { agent: { uiKind: "subagent" } } }],
    };
    const open = vi.fn();
    render(
      <AgentTreeProvider conversationId="root">
        <AgentTreeObserver messages={[message]} />
        <ChatMessageView
          message={message}
          conversationId="root"
          streaming={false}
          busy={false}
          {...(host === "cloud" ? { onOpenFile: open } : { onOpenWorkspaceFile: open, workspaceRoot: "/project" })}
        />
      </AgentTreeProvider>,
    );
    const files = ["budget", "checklist"].map((name, index) => {
      const id = String(index).repeat(32);
      const filename = name + ".md";
      return {
        type: "data-file" as const,
        id,
        data: {
          file_id: id,
          filename,
          title: filename,
          media_type: "text/markdown",
          updated: false,
          workspace_path: host === "cloud" ? "/workspace/" + filename : filename,
          etag: `"${id}"`,
        },
      };
    });
    const frame: DelegatedTaskStreamFrame = {
      ...runningFrame(2),
      messages: [
        {
          id: "reply",
          role: "assistant",
          parts: [
            ...files,
            { type: "text", text: "[预算](budget.md)" + (host === "local" ? " [清单外文件](/project/other.md)" : "") },
          ],
        },
      ],
    };
    await act(async () => follow.mock.calls.at(-1)![1]({ taskId: "one", name: "budget", frame }));
    fireEvent.click(await screen.findByRole("button", { name: "打开文件 预算" }));
    expect(screen.queryByRole("button", { name: "打开文件 checklist.md" })).toBeNull();
    expect(open).toHaveBeenCalledExactlyOnceWith(host === "cloud" ? files[0].id : files[0].data.workspace_path);
    if (host === "local") {
      fireEvent.click(screen.getByRole("button", { name: "打开文件 清单外文件" }));
      expect(open).toHaveBeenLastCalledWith("/project/other.md");
    }
  },
);
