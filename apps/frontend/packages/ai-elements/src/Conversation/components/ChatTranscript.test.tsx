import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { expect, test, vi } from "vitest";

import type { InteractionResponseController } from "../hooks/useInteractionResponseController";
import type { ChatUIMessage } from "../lib/chat-message";
import { ChatTranscript } from "./ChatTranscript";

function renderTranscript(element: ReactElement) {
  const client = new QueryClient();
  const wrap = (value: ReactElement) => <QueryClientProvider client={client}>{value}</QueryClientProvider>;
  const view = render(wrap(element));
  return { ...view, rerender: (value: ReactElement) => view.rerender(wrap(value)) };
}

test("plan snapshots stay out of the transcript while plan failures remain visible", async () => {
  const todo = {
    type: "tool-update_plan",
    toolCallId: "first",
    toolMetadata: { agent: { uiKind: "todo-list" } },
    state: "output-available",
    input: {},
    output: { ok: true, status: "completed", data: { plan: [{ step: "核对需求", status: "pending" }] } },
  } as const;
  const first: ChatUIMessage = {
    id: "first-reply",
    role: "assistant",
    parts: [todo, { type: "text", text: "需求已记录" }],
  };
  const next = {
    type: "dynamic-tool",
    toolName: "update_plan",
    toolCallId: "second",
    toolMetadata: todo.toolMetadata,
    state: "input-streaming",
  } as const;
  function transcript(messages: ChatUIMessage[], status: "streaming" | "ready") {
    return <ChatTranscript conversationId="chat" loading={false} branches={[]} messages={messages} status={status} />;
  }
  const view = renderTranscript(transcript([first], "streaming"));
  expect(await screen.findByText("需求已记录")).toBeTruthy();
  expect(screen.queryByText("核对需求")).toBeNull();
  expect(screen.queryByRole("button", { name: /update_plan/ })).toBeNull();
  const failed: ChatUIMessage = {
    ...first,
    parts: [...first.parts, { ...next, state: "output-error", input: {}, errorText: "更新清单失败" }],
  };
  view.rerender(transcript([failed], "ready"));
  const failedTool = await screen.findByRole("button", { name: /update_plan/ });
  expect(failedTool.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("更新清单失败")).toBeNull();
  fireEvent.click(failedTool);
  expect(screen.getByText("更新清单失败")).toBeTruthy();
});

test("an empty streaming assistant uses one stable message row for its pending state", () => {
  const messages: ChatUIMessage[] = [
    {
      id: "assistant",
      role: "assistant",
      parts: [{ type: "text", text: "", state: "streaming" }],
    },
  ];
  const view = renderTranscript(
    <ChatTranscript
      conversationId="conversation"
      messages={messages}
      status="streaming"
      loading={false}
      branches={[]}
    />,
  );

  expect(screen.getByRole("status").textContent).toContain("正在思考");
  expect(view.container.querySelectorAll("[data-index]")).toHaveLength(1);
  expect(view.container.querySelector('[data-message-id="assistant"]')?.contains(screen.getByRole("status"))).toBe(
    true,
  );
});

test("an active host run keeps the pending row visible while the transport is ready", () => {
  const user: ChatUIMessage = { id: "user", role: "user", parts: [{ type: "text", text: "hello" }] };
  renderTranscript(
    <ChatTranscript
      conversationId="conversation"
      messages={[user]}
      status="ready"
      runActive
      loading={false}
      branches={[]}
    />,
  );

  expect(screen.getByRole("status").textContent).toContain("正在思考");
});

test("an approval remains open while the transport is ready", async () => {
  const binding = {
    sourceSessionId: "session",
    assistantMessageId: "assistant",
    toolCallId: "approval",
    interactionId: "interaction",
    subjectRevision: 1,
    idempotencyKey: "response",
    status: "open",
    request: { kind: "approval", prompt: "Allow?" },
    approvalOptions: { acceptOptionId: "accept", declineOptionId: "decline" },
  } as const;
  const interactionController: InteractionResponseController = {
    bindings: [],
    bindingsFor: (assistantMessageId, toolCallId) =>
      assistantMessageId === binding.assistantMessageId && toolCallId === binding.toolCallId ? [binding] : [],
    responseStateFor: () => "idle",
    canSubmit: (candidate) => candidate === binding,
    submit: vi.fn().mockResolvedValue(true),
  };
  const assistant: ChatUIMessage = {
    id: "assistant",
    role: "assistant",
    parts: [
      {
        type: "dynamic-tool",
        toolName: "write_file",
        toolCallId: "approval",
        state: "approval-requested",
        input: { path: "report.md" },
        approval: { id: "interaction" },
      },
    ],
  };
  renderTranscript(
    <ChatTranscript
      conversationId="conversation"
      messages={[assistant]}
      status="ready"
      loading={false}
      branches={[]}
      interactionController={interactionController}
    />,
  );

  expect((await screen.findByRole("button", { name: /write_file.*等待授权/ })).getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(screen.getByText("等待你在主会话中审批。")).toBeTruthy();
});

test("submission keeps the same pending indicator until assistant content arrives", () => {
  const user: ChatUIMessage = { id: "user", role: "user", parts: [{ type: "text", text: "hello" }] };
  const assistant: ChatUIMessage = {
    id: "answer",
    role: "assistant",
    parts: [{ type: "reasoning", text: "", state: "streaming" }],
  };
  function transcript(messages: ChatUIMessage[], status: "submitted" | "streaming") {
    return <ChatTranscript conversationId="chat" loading={false} branches={[]} messages={messages} status={status} />;
  }
  const view = renderTranscript(transcript([user], "submitted"));
  const pending = screen.getByRole("status");
  const replyRow = pending.closest("[data-index]");
  view.rerender(transcript([user, assistant], "streaming"));
  expect(screen.getByRole("status")).toBe(pending);
  expect(screen.queryByText(/^思考中/)).toBeNull();
  view.rerender(
    transcript(
      [user, { ...assistant, parts: [{ type: "text", text: "first delta", state: "streaming" }] }],
      "streaming",
    ),
  );
  expect(screen.queryByRole("status")).toBeNull();
  expect(replyRow?.contains(screen.getByText("first delta"))).toBe(true);
});

test("an initially published SDK part can advance while another tool streams in the same reply", async () => {
  const call = (id: string, progress: number) => ({
    type: "dynamic-tool" as const,
    toolName: "mcp__library__read",
    toolCallId: id,
    title: id,
    state: "output-available" as const,
    preliminary: true,
    input: {},
    toolMetadata: { agent: { source: "mcp" } },
    output: { ok: true, status: "running", progress: { progress, total: 3, message: id + "处理中" } },
  });
  const transcript = (...parts: ChatUIMessage["parts"]) => (
    <ChatTranscript
      conversationId="chat"
      loading={false}
      branches={[]}
      status="streaming"
      messages={[{ id: "reply", role: "assistant", parts }]}
    />
  );
  // The SDK initially pushes its working message and snapshots subsequent replacements.
  const first = call("甲", 0);
  const view = renderTranscript(transcript(first));
  const trigger = await screen.findByRole("button", { name: /甲.*执行中/ });
  expect(screen.getByText("0 / 3")).toBeTruthy();
  first.output = call("甲", 1).output;
  const second = call("乙", 2);
  view.rerender(transcript({ ...first }, second));
  expect(screen.getByText("1 / 3")).toBeTruthy();
  expect(screen.getByText("2 / 3")).toBeTruthy();
  first.output = call("甲", 3).output;
  view.rerender(transcript({ ...first }, { ...second }));
  expect(screen.getByText("3 / 3")).toBeTruthy();
  expect(screen.getByRole("button", { name: /甲.*执行中/ })).toBe(trigger);
  view.rerender(
    transcript({ ...first, preliminary: false, output: { ok: true, status: "completed", data: {} } }, { ...second }),
  );
  expect(screen.getByRole("button", { name: /甲.*已完成/ })).toBe(trigger);
  expect(screen.getByRole("button", { name: /乙.*执行中/ })).toBeTruthy();
  expect(screen.getByText("2 / 3")).toBeTruthy();
});

test("loads every older page on upward scroll while keeping the live page in the shared virtual transcript", async () => {
  const msg = (id: string): ChatUIMessage => ({ id, role: "user", parts: [{ type: "text", text: id }] });
  const read = vi.fn(async (cursor: string) => ({
    messages: [msg(cursor)],
    branches: [],
    historyCursor: cursor === "yesterday" ? "monday" : null,
  }));
  const view = renderTranscript(
    <ChatTranscript
      conversationId="thread"
      loading={false}
      branches={[]}
      messages={[msg("latest")]}
      historyCursor="yesterday"
      readHistory={read}
      status="ready"
    />,
  );
  expect(read).not.toHaveBeenCalled();
  const viewport = view.container.querySelector<HTMLElement>('[data-slot="conversation-virtual-viewport"]')!;
  viewport.scrollTop = 140;
  fireEvent.scroll(viewport);
  viewport.scrollTop = 40;
  fireEvent.scroll(viewport);
  expect(await screen.findByText("yesterday")).toBeTruthy();
  expect(screen.getByText("latest")).toBeTruthy();
  viewport.scrollTop = 140;
  fireEvent.scroll(viewport);
  viewport.scrollTop = 40;
  fireEvent.scroll(viewport);
  expect(await screen.findByText("monday")).toBeTruthy();
  expect(await screen.findByText("latest")).toBeTruthy();
  expect(read.mock.calls.map((args) => args[0])).toEqual(["yesterday", "monday"]);
});

test("switching conversations does not inherit lazy history admission and failed history can be retried", async () => {
  const msg = (id: string): ChatUIMessage => ({ id, role: "user", parts: [{ type: "text", text: id }] });
  const read = vi
    .fn<(cursor: string) => Promise<{ messages: ChatUIMessage[]; branches: []; historyCursor: null }>>()
    .mockResolvedValueOnce({ messages: [msg("first-old")], branches: [], historyCursor: null })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ messages: [msg("second-old")], branches: [], historyCursor: null });
  const transcript = (conversationId: string, cursor: string) => (
    <ChatTranscript
      conversationId={conversationId}
      loading={false}
      branches={[]}
      messages={[msg(`${conversationId}-latest`)]}
      historyCursor={cursor}
      readHistory={read}
      status="ready"
    />
  );
  const view = renderTranscript(transcript("first", "first-cursor"));
  const scrollUp = () => {
    const viewport = view.container.querySelector<HTMLElement>('[data-slot="conversation-virtual-viewport"]')!;
    viewport.scrollTop = 140;
    fireEvent.scroll(viewport);
    viewport.scrollTop = 40;
    fireEvent.scroll(viewport);
  };
  scrollUp();
  expect(await screen.findByText("first-old")).toBeTruthy();

  view.rerender(transcript("second", "second-cursor"));
  expect(read).toHaveBeenCalledTimes(1);
  scrollUp();
  expect((await screen.findByRole("alert")).textContent).toContain("offline");
  fireEvent.click(screen.getByRole("button", { name: "重试读取历史" }));
  expect(await screen.findByText("second-old")).toBeTruthy();
  expect(read.mock.calls.map((args) => args[0])).toEqual(["first-cursor", "second-cursor", "second-cursor"]);
});

test("runtime feedback replaces only the pending indicator or matching tail failure", () => {
  const user: ChatUIMessage = { id: "prompt", role: "user", parts: [{ type: "text", text: "继续" }] };
  const failed: ChatUIMessage = {
    id: "failed",
    role: "assistant",
    parts: [{ type: "text", text: "部分结果" }],
    metadata: { runId: "run", providerId: "provider", model: "model", status: "failed" },
  };
  const transcript = (messages: ChatUIMessage[], runtimeFeedback?: "progress" | "failure") => (
    <ChatTranscript
      conversationId="conversation"
      messages={messages}
      status={messages.at(-1) === failed ? "ready" : "streaming"}
      runtimeFeedback={runtimeFeedback}
      loading={false}
      branches={[]}
    />
  );
  const view = renderTranscript(transcript([user], "progress"));
  expect(screen.queryByRole("status")).toBeNull();
  view.rerender(transcript([user, { id: "empty", role: "assistant", parts: [{ type: "step-start" }] }], "progress"));
  expect(screen.queryByRole("status")).toBeNull();
  view.rerender(transcript([user, failed], "failure"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("部分结果")).toBeTruthy();
  view.rerender(transcript([user, failed]));
  expect(screen.getByRole("alert").textContent).toContain("本次生成失败");
  view.rerender(transcript([user, failed, { ...user, id: "new" }], "progress"));
  expect(screen.getByRole("alert").textContent).toContain("本次生成失败");
  expect(screen.queryByRole("status")).toBeNull();
});

test("a shorter viewport follows the pinned end but leaves a reader in history alone", () => {
  let resize!: () => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: HTMLElement) {
        if (target.dataset.slot === "conversation-virtual-viewport") resize = () => this.callback([], this);
      }
      disconnect() {}
      unobserve() {}
    },
  );
  try {
    const view = renderTranscript(
      <ChatTranscript conversationId="conversation" messages={[]} status="ready" loading={false} branches={[]} />,
    );
    const viewport = screen.getByRole("region", { name: "会话消息" });
    const scrollTo = vi.fn();
    let height = 800;
    Object.defineProperties(viewport, {
      clientHeight: { get: () => height },
      clientWidth: { value: 768 },
      scrollHeight: { value: 2000 },
      scrollTo: { value: scrollTo },
    });
    fireEvent.wheel(viewport);
    viewport.scrollTop = 1200;
    fireEvent.scroll(viewport);
    act(() => resize());
    scrollTo.mockClear();
    height = 730;
    act(() => resize());
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1270, behavior: "instant" }));
    fireEvent.wheel(viewport);
    viewport.scrollTop = 300;
    fireEvent.scroll(viewport);
    scrollTo.mockClear();
    height = 600;
    act(() => resize());
    expect(scrollTo).not.toHaveBeenCalled();
    view.unmount();
  } finally {
    vi.unstubAllGlobals();
  }
});

test("the active reply only shows screenshots referenced in prose until the composer leaves running mode", () => {
  const captures = ["a", "b"].map((id) => {
    const filename = "screenshot-" + id + ".png";
    return {
      type: "data-file" as const,
      id: id.repeat(32),
      data: {
        file_id: id.repeat(32),
        filename,
        title: filename,
        workspace_path: "screenshots/" + filename,
        media_type: "image/png",
        etag: '"' + id.repeat(32) + '"',
        updated: false,
      },
    };
  });
  const parts: ChatUIMessage["parts"] = [
    ...captures,
    { type: "text", text: "检查完成，见![界面证据](./screenshots/screenshot-a.png)。" },
  ];
  const reply: ChatUIMessage = { id: "reply", role: "assistant", metadata: { status: "completed" }, parts };
  function transcript(message: ChatUIMessage, status: "streaming" | "ready", runActive: boolean) {
    return (
      <ChatTranscript
        conversationId="chat"
        messages={[message]}
        status={status}
        runActive={runActive}
        loading={false}
        branches={[]}
        onOpenWorkspaceFile={vi.fn()}
      />
    );
  }
  const links = () => screen.getAllByRole("button", { name: /^打开文件/ }).map((button) => button.textContent);
  const view = renderTranscript(transcript({ ...reply, metadata: { status: "streaming" } }, "streaming", true));
  expect(links()).toEqual(["界面证据"]);
  view.rerender(transcript(reply, "streaming", false));
  expect(links()).toEqual(["界面证据"]);
  view.rerender(transcript(reply, "ready", true));
  expect(links()).toEqual(["界面证据"]);
  view.rerender(transcript(reply, "ready", false));
  expect(links()).toEqual(["界面证据"]);
  fireEvent.click(screen.getByRole("button", { name: /其他图片.*1/ }));
  expect(links()).toEqual(["界面证据", "screenshot-b.png"]);
});

test("a settled turn folds its intermediate steps, keeping all final text and one duration", async () => {
  function transcript(status: "streaming" | "failed" | "cancelled" | "completed") {
    const message: ChatUIMessage = {
      id: "reply",
      role: "assistant",
      metadata: { status, durationMs: 65_000 },
      parts: [
        { type: "text", text: "先查看目录" },
        {
          type: "tool-bash",
          toolMetadata: { agent: { uiKind: "terminal" } },
          toolCallId: "a",
          input: { command: "pwd" },
          state: "output-available",
          output: { ok: true, status: "completed", data: { exit_code: 0 } },
        },
        { type: "step-start" },
        { type: "text", text: "接下来整理资料" },
        { type: "step-start" },
        { type: "reasoning", text: "处理步骤" },
        { type: "text", text: "整理完毕" },
        { type: "text", text: "这是总结" },
      ],
    };
    return (
      <ChatTranscript
        conversationId="chat"
        messages={[{ id: "question", role: "user", parts: [{ type: "text", text: "整理资料" }] }, message]}
        status={status === "streaming" ? "streaming" : "ready"}
        loading={false}
        branches={[]}
      />
    );
  }
  const view = renderTranscript(transcript("streaming"));
  expect(screen.queryByRole("button", { name: /执行过程/ })).toBeNull();
  expect(screen.getByText("先查看目录")).toBeTruthy();
  for (const status of ["failed", "cancelled"] as const) {
    view.rerender(transcript(status));
    const disclosure = screen.getByRole("button", { name: /执行过程/ });
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("先查看目录")).toBeNull();
    expect(screen.getByText("整理完毕")).toBeTruthy();
    const notice = screen.getByText(status === "failed" ? /本次生成失败/ : /本次生成已停止/);
    fireEvent.click(disclosure);
    expect(screen.getByText("先查看目录")).toBeTruthy();
    expect(notice.isConnected).toBe(true);
    fireEvent.click(disclosure);
  }
  view.rerender(transcript("completed"));
  const toggle = await screen.findByRole("button", { name: /执行过程/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getAllByText(/用时 1 分 5 秒/)).toHaveLength(1);
  expect(screen.getByText("整理资料")).toBeTruthy();
  const finalAnswer = screen.getByText("整理完毕");
  expect(screen.getByText("这是总结")).toBeTruthy();
  expect(screen.queryByText("先查看目录")).toBeNull();
  expect(screen.queryByText("接下来整理资料")).toBeNull();
  expect(screen.queryByText("pwd")).toBeNull();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  // The measured answer must not be replaced by a shorter tool row and then
  // regrow on collapse. That clamps a reader near the end to the bottom.
  expect(screen.getByText("整理完毕")).toBe(finalAnswer);
  expect(await screen.findByRole("button", { name: /pwd.*已完成/ })).toBeTruthy();
  expect(screen.getByText("先查看目录")).toBeTruthy();
  expect(screen.getByText("接下来整理资料")).toBeTruthy();
  fireEvent.click(toggle);
  expect(screen.queryByText("先查看目录")).toBeNull();
  expect(screen.getByText("整理完毕")).toBe(finalAnswer);
});

test("a tool-heavy reply mounts only the visible virtual rows even when expanded", async () => {
  const assistant: ChatUIMessage = {
    id: "tool-heavy",
    metadata: { status: "completed" },
    role: "assistant",
    parts: Array.from({ length: 100 }, (_, index) => ({
      type: "dynamic-tool" as const,
      toolName: `read_${index}`,
      toolCallId: `tool-${index}`,
      state: "output-available" as const,
      input: {},
      output: { ok: true },
    })),
  };
  const view = renderTranscript(
    <ChatTranscript
      conversationId="conversation"
      messages={[assistant]}
      status="ready"
      loading={false}
      branches={[]}
    />,
  );

  const toggle = await screen.findByRole("button", { name: /执行过程/ });
  expect(screen.queryByRole("button", { name: /read_0/ })).toBeNull();
  fireEvent.click(toggle);
  expect(await screen.findByRole("button", { name: /read_0/ })).toBeTruthy();
  expect(view.container.querySelectorAll("[data-index]").length).toBeLessThan(20);
  expect(screen.queryByRole("button", { name: /read_99/ })).toBeNull();
});

test("text deltas do not revisit settled message parts and a replaced prefix still updates", () => {
  const reads = vi.fn();
  const parts: ChatUIMessage["parts"] = [{ type: "text", text: "历史消息" }];
  const first: ChatUIMessage = {
    id: "first",
    role: "assistant",
    get parts() {
      reads();
      return parts;
    },
  };
  const question: ChatUIMessage = { id: "question", role: "user", parts: [{ type: "text", text: "继续" }] };
  const transcript = (text: string, previous = first) => (
    <ChatTranscript
      conversationId="conversation"
      messages={[
        previous,
        question,
        { id: "reply", role: "assistant", parts: [{ type: "text", text, state: "streaming" }] },
      ]}
      status="streaming"
      loading={false}
      branches={[]}
    />
  );
  const view = renderTranscript(transcript("开始"));
  const original = screen.getByText("历史消息");
  reads.mockClear();
  for (let i = 1; i <= 20; i++) view.rerender(transcript(`进行中 ${i}`));
  expect(reads).not.toHaveBeenCalled();
  expect(screen.getByText("历史消息")).toBe(original);
  expect(screen.getByText("进行中 20")).toBeTruthy();
  view.rerender(
    transcript("换了分支", { id: "other", role: "assistant", parts: [{ type: "text", text: "另一条记录" }] }),
  );
  expect(screen.queryByText("历史消息")).toBeNull();
  expect(screen.getByText("另一条记录")).toBeTruthy();
});
