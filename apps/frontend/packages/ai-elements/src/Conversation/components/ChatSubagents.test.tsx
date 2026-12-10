import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { StrictMode, type ComponentProps, type ReactElement } from "react";
import { beforeEach, expect, test, vi } from "vitest";

import type { InteractionPresentationBinding } from "../hooks/useInteractionResponseController";
import type { ChatUIMessage } from "../lib/chat-message";
import type { DelegatedTaskStreamFrame } from "../lib/delegated-task-stream";
import { ConversationHostContext, type ConversationHost } from "../lib/session-host";
import { AgentTreeProvider, AgentTreeObserver } from "./AgentTreeView";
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
  const view = render(
    <StrictMode>
      <TestConversation value={{ submitInteractionResponse: vi.fn(async () => {}) }}>{child}</TestConversation>
    </StrictMode>,
  );
  expect(streamCalls).toHaveLength(2);
  expect(streamCalls[0]!.signal.aborted).toBe(true);
  expect(streamCalls[1]!.signal.aborted).toBe(false);
  await act(async () => streamCalls[0]!.publish(approvalFrame("obsolete-child")));
  expect(screen.queryByRole("region", { name: "会话审批" })).toBeNull();
  await act(async () => streamCalls[1]!.publish(approvalFrame("child")));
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
  await act(async () => streamCalls[0]!.publish(approvalFrame("child")));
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
});

test("spawn is pending until the child starts", () => {
  render(
    <ChatSubagents
      part={{
        type: "tool-spawn_agent",
        toolCallId: "spawn",
        input: { task_name: "research" },
        state: "input-available",
      }}
    />,
  );
  expect(screen.getByRole("button", { name: "spawn_agent · 待执行" })).toBeTruthy();
});

test("a successful empty list of tasks completes", () => {
  render(
    <ChatSubagents
      part={{
        type: "tool-list_agents",
        toolCallId: "list",
        input: {},
        state: "output-available",
        output: { tasks: [] },
      }}
    />,
  );
  expect(screen.getByRole("button", { name: "list_agents · 已完成" })).toBeTruthy();
});

test("list_agents shows an idle task without marking its latest Turn successful", () => {
  const view = render(
    <ChatSubagents
      part={{
        type: "tool-list_agents",
        toolCallId: "list",
        input: {},
        state: "output-available",
        output: { tasks: [{ taskId: "task", name: "worker", status: "idle" }] },
      }}
    />,
  );

  expect(screen.getByText("worker · 空闲")).toBeTruthy();
  expect(view.container.querySelectorAll('[data-status="completed"]')).toHaveLength(1);
});

test("send_message stays a regular tool card in the sender transcript", () => {
  render(
    <ChatSubagents
      part={{
        type: "tool-send_message",
        toolCallId: "send",
        input: { target: "child-task", message: "请先核对成本口径。" },
        state: "output-available",
        output: { delivered: true },
      }}
    />,
  );

  expect(screen.getByRole("button", { name: "send_message · 已完成" })).toBeTruthy();
  expect(screen.getByText("请先核对成本口径。")).toBeTruthy();
  expect(screen.queryByRole("complementary", { name: "Agent 消息" })).toBeNull();
});

test.each([
  ["completed", "已完成"],
  ["failed", "失败"],
  ["cancelled", "已取消"],
  [undefined, "空闲"],
] as const)("an idle child with outcome %s displays %s", async (latestTurnOutcome, label) => {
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
    status: "idle" as const,
    latestTurnOutcome,
    messages: [],
    interactionBindings: [],
  };
  await act(async () => publish?.(frame));
  expect(screen.getByRole("button", { name: `worker · ${label}` })).toBeTruthy();

  await act(async () => publish?.({ ...frame, cursor: 2, status: "working" }));
  expect(screen.getByRole("button", { name: "worker · 运行中" })).toBeTruthy();
});

test("the same Subagent card continues with child reasoning and text across Turns", async () => {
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
      status: "idle",
      latestTurnOutcome: "completed",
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
  expect(screen.getByText("需要主 Agent 决策")).toBeTruthy();
  expect(screen.getByRole("button", { name: "worker · 已完成" })).toBeTruthy();
  await act(async () => {
    publish?.({
      childSessionId: "child",
      cursor: 9,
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
          parts: [
            { type: "reasoning", text: "收到回复后继续", state: "streaming" },
            { type: "text", text: "正在执行新 Turn", state: "streaming" },
          ],
        },
      ],
    });
  });
  expect(screen.getAllByRole("button", { name: /worker · 运行中|推理过程/ }).length).toBeGreaterThan(0);
  expect(screen.getByText("预算按三年口径继续。")).toBeTruthy();
  expect(screen.getByText("正在执行新 Turn")).toBeTruthy();
  expect(screen.getAllByText("需要主 Agent 决策")).toHaveLength(1);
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
    streamCalls[0]!.publish({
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
  await act(async () => streamCalls[1]!.publish(approvalFrame("grandchild")));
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
