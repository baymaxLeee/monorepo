import { type Chat } from "@ai-sdk/react";
import { render, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import type { ChatUIMessage } from "../lib/chat-message";

const sdk = vi.hoisted(() => ({ messages: [] as unknown[], status: "streaming" as const }));
const transcript = vi.hoisted(() => ({ snapshots: [] as unknown[][] }));

vi.mock("@ai-sdk/react", () => ({
  useChat: () => sdk,
}));

vi.mock("./ChatTranscript", () => ({
  ChatTranscript: ({ messages }: { messages: unknown[] }) => {
    transcript.snapshots.push(messages);
    return null;
  },
}));

import { visibleMessageParts } from "./ChatPlanState";
import { ChatStreamContent } from "./ChatStream";

function messages(text: string, includeSecond = false): ChatUIMessage[] {
  return [
    {
      id: "assistant",
      role: "assistant",
      parts: [
        { type: "steering-message", id: "first", parts: [{ type: "text", text: "earlier supplement" }] },
        ...(includeSecond
          ? [{ type: "steering-message" as const, id: "second", parts: [{ type: "text" as const, text: "next" }] }]
          : []),
        { type: "text", text, state: "streaming" },
      ],
    },
  ];
}

test("text deltas do not publish another pending-input delivery event", async () => {
  const onPendingInputsDelivered = vi.fn();
  const onStatusChange = vi.fn();
  sdk.messages = messages("first");
  const content = (loading: boolean) => (
    <ChatStreamContent
      chat={{} as Chat<ChatUIMessage>}
      conversationId="conversation"
      loading={loading}
      branches={[]}
      onStatusChange={onStatusChange}
      onPendingInputsDelivered={onPendingInputsDelivered}
    />
  );
  const view = render(content(false));
  await waitFor(() => expect(onPendingInputsDelivered).toHaveBeenCalledTimes(1));

  sdk.messages = messages("next delta");
  view.rerender(content(true));

  await waitFor(() => expect(onPendingInputsDelivered).toHaveBeenCalledTimes(1));

  sdk.messages = messages("last delta", true);
  view.rerender(content(false));
  await waitFor(() => expect(onPendingInputsDelivered).toHaveBeenCalledTimes(2));
  expect(onPendingInputsDelivered.mock.calls[1]?.[0]).toEqual(new Set(["first", "second"]));
});

test("the single SDK subscriber projects page calls without republishing them on text deltas", async () => {
  const onPageToolCalls = vi.fn();
  const onStatusChange = vi.fn();
  const content = (input: string, text: string) => {
    sdk.messages = [
      {
        id: "assistant",
        role: "assistant",
        parts: [
          {
            type: "tool-act",
            toolCallId: "page-call",
            state: "input-available",
            input: { value: input },
            toolMetadata: { agent: { execution: "client", uiKind: "agent-ui" } },
          },
          { type: "text", text, state: "streaming" },
        ],
      },
    ] satisfies ChatUIMessage[];
    return (
      <ChatStreamContent
        chat={{} as Chat<ChatUIMessage>}
        conversationId="conversation"
        loading={false}
        branches={[]}
        onStatusChange={onStatusChange}
        onPageToolCalls={onPageToolCalls}
      />
    );
  };
  const view = render(content("first", "start"));
  await waitFor(() =>
    expect(onPageToolCalls).toHaveBeenLastCalledWith([
      {
        assistantMessageId: "assistant",
        toolCallId: "page-call",
        toolName: "act",
        input: { value: "first" },
      },
    ]),
  );
  onPageToolCalls.mockClear();

  view.rerender(content("first", "next text"));
  expect(onPageToolCalls).not.toHaveBeenCalled();

  view.rerender(content("second", "next text"));
  await waitFor(() => expect(onPageToolCalls).toHaveBeenCalledOnce());
});
test("twenty text updates reuse the settled plan and files until their outputs change", () => {
  const readPlan = vi.fn(() => [{ step: "整理清单", status: "in_progress", deliverable: "artifact" }]);
  const readFiles = vi.fn(() => [
    {
      file_id: "a".repeat(32),
      filename: "list.md",
      title: "清单",
      media_type: "text/markdown",
      updated: false,
      etag: `"${"b".repeat(32)}"`,
      workspace_path: "/workspace/list.md",
    },
  ]);
  const plan = {
    ok: true,
    status: "completed",
    data: {
      get plan() {
        return readPlan();
      },
    },
  };
  const files = {
    ok: true,
    status: "completed",
    data: {
      get files() {
        return readFiles();
      },
    },
  };
  const onActivePlanChange = vi.fn();
  const chat = {} as Chat<ChatUIMessage>;
  const content = (text: string, planOutput: unknown = plan, fileOutput: unknown = files) => {
    const parts: ChatUIMessage["parts"] = [
      {
        type: "tool-update_plan",
        toolCallId: "plan",
        toolMetadata: { agent: { uiKind: "todo-list" } },
        state: "output-available",
        input: {},
        output: planOutput,
      },
      {
        type: "tool-upload_artifacts",
        toolCallId: "save",
        toolMetadata: { agent: { uiKind: "artifact" } },
        state: "output-available",
        input: {},
        output: fileOutput,
      },
      { type: "text", text, state: "streaming" },
    ];
    sdk.messages = [{ id: "reply", role: "assistant", parts }];
    expect(visibleMessageParts(parts)[0]).toBeNull();
    return (
      <ChatStreamContent
        chat={chat}
        conversationId="chat"
        loading={false}
        branches={[]}
        onActivePlanChange={onActivePlanChange}
        onStatusChange={vi.fn()}
      />
    );
  };
  const view = render(content("开始"));
  expect(onActivePlanChange).toHaveBeenCalledOnce();
  expect(readPlan).toHaveBeenCalled();
  expect(readFiles).toHaveBeenCalled();
  readPlan.mockClear();
  readFiles.mockClear();
  for (let i = 0; i < 20; i++) view.rerender(content("正文 " + i));
  expect([readPlan.mock.calls.length, readFiles.mock.calls.length]).toEqual([0, 0]);
  expect(onActivePlanChange).toHaveBeenCalledOnce();
  view.rerender(content("恢复", structuredClone(plan), structuredClone(files)));
  expect(onActivePlanChange).toHaveBeenCalledOnce();
  view.rerender(
    content("更新", plan, {
      ok: false,
      status: "failed",
      error: { code: "error", message: "写入失败", retryable: true },
    }),
  );
  expect(onActivePlanChange).toHaveBeenCalledTimes(2);
  expect(onActivePlanChange.mock.lastCall?.[0].todos[0].status).toBe("failed");
  view.rerender(content("清空", { ok: true, status: "completed", data: { plan: [] } }));
  expect(onActivePlanChange).toHaveBeenLastCalledWith(null);
});

test("preliminary outputs do not refresh the canvas, even when the progress count reaches its total", () => {
  const onCanvasChange = vi.fn();
  const onStatusChange = vi.fn();
  const chat = {} as Chat<ChatUIMessage>;
  const content = (preliminary: boolean, count: number) => {
    sdk.messages = [
      {
        id: "reply",
        role: "assistant",
        parts: [
          {
            type: "tool-update_canvas_node",
            toolCallId: "canvas",
            state: "output-available",
            input: {},
            preliminary,
            output: preliminary
              ? { ok: true, status: "running", progress: { progress: count, total: 2 } }
              : { ok: true, status: "completed", data: {} },
          },
        ],
      },
    ] satisfies ChatUIMessage[];
    return (
      <ChatStreamContent
        chat={chat}
        conversationId="chat"
        loading={false}
        branches={[]}
        onCanvasChange={onCanvasChange}
        onStatusChange={onStatusChange}
      />
    );
  };
  const view = render(content(true, 1));
  view.rerender(content(true, 2));
  expect(onCanvasChange).not.toHaveBeenCalled();
  view.rerender(content(false, 2));
  view.rerender(content(false, 2));
  expect(onCanvasChange).toHaveBeenCalledOnce();
});

test("tool input snapshots reach the transcript without a stale deferred commit", () => {
  const onStatusChange = vi.fn();
  const content = (loading: boolean) => (
    <ChatStreamContent
      chat={{} as Chat<ChatUIMessage>}
      conversationId="conversation"
      loading={loading}
      branches={[]}
      onStatusChange={onStatusChange}
    />
  );
  sdk.messages = [
    {
      id: "assistant",
      role: "assistant",
      parts: [
        {
          type: "tool-bash",
          toolCallId: "bash",
          state: "input-streaming",
          input: { command: "ec" },
          rawInput: '{"command":"ec',
        },
      ],
    },
  ] satisfies ChatUIMessage[];
  const view = render(content(false));

  transcript.snapshots.length = 0;
  sdk.messages = [
    {
      id: "assistant",
      role: "assistant",
      parts: [
        {
          type: "tool-bash",
          toolCallId: "bash",
          state: "input-streaming",
          input: { command: "echo ready" },
          rawInput: '{"command":"echo ready',
        },
      ],
    },
  ] satisfies ChatUIMessage[];
  view.rerender(content(true));

  expect(transcript.snapshots.length).toBeGreaterThan(0);
  expect(transcript.snapshots.every((snapshot) => snapshot === sdk.messages)).toBe(true);
});
