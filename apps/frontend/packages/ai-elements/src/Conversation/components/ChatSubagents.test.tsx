import { act, render, screen } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";

import type { DelegatedTaskStreamFrame } from "../lib/delegated-task-stream";
import { ConversationHostContext } from "../lib/session-host";
import { ChatSubagents } from "./ChatSubagents";

let publish: ((frame: DelegatedTaskStreamFrame) => void) | undefined;
const streamCalls: Array<{
  conversationId: string;
  taskId: string;
  parentSessionId: string | undefined;
  publish: (frame: DelegatedTaskStreamFrame) => void;
}> = [];
vi.mock("../lib/delegated-task-stream", () => ({
  followDelegatedTaskStream: vi.fn(
    async (
      _host: unknown,
      conversationId: string,
      taskId: string,
      parentSessionId: string | undefined,
      onFrame: (frame: DelegatedTaskStreamFrame) => void,
    ) => {
      publish = onFrame;
      streamCalls.push({ conversationId, taskId, parentSessionId, publish: onFrame });
    },
  ),
}));

beforeEach(() => {
  publish = undefined;
  streamCalls.length = 0;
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
  const view = render(
    <ConversationHostContext.Provider value={{ kind: "cloud", submitInteractionResponse }}>
      {child}
    </ConversationHostContext.Provider>,
  );
  expect(streamCalls).toHaveLength(1);
  view.rerender(
    <ConversationHostContext.Provider value={{ kind: "cloud", submitInteractionResponse }}>
      {child}
    </ConversationHostContext.Provider>,
  );
  expect(streamCalls).toHaveLength(1);
});

test("a nested Subagent keeps the root conversation route and authorizes through its direct parent ChildSession", async () => {
  render(
    <ConversationHostContext.Provider value={{ kind: "cloud", submitInteractionResponse: vi.fn(async () => {}) }}>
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
    </ConversationHostContext.Provider>,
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

test("the same Subagent card continues with child reasoning and text across Turns", async () => {
  render(
    <ConversationHostContext.Provider value={{ kind: "cloud", submitInteractionResponse: vi.fn(async () => {}) }}>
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
    </ConversationHostContext.Provider>,
  );
  expect(await screen.findByRole("button", { name: "worker · 已派发" })).toBeTruthy();
  await act(async () => {
    publish?.({
      childSessionId: "child",
      cursor: 4,
      status: "idle",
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
  expect(screen.getByText("正在执行新 Turn")).toBeTruthy();
  expect(screen.getAllByText("需要主 Agent 决策")).toHaveLength(1);
});
