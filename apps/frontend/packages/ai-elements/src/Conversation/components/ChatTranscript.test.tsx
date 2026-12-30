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

test("workflow remains one regular tool through streaming, expansion and history", async () => {
  const workflow = {
    type: "tool-workflow",
    toolCallId: "batch",
    state: "output-available",
    input: { js: "const pages = await collect();\nreturn pages.length;" },
    output: { status: "completed", data: "batch result" },
  } as const;
  const fetches = Array.from({ length: 30 }, (_, index) => ({
    type: "tool-web_fetch" as const,
    toolCallId: "page-" + index,
    toolMetadata: { agent: { parentCallId: "batch" } },
    state: "output-available" as const,
    input: { url: "https://user:secret@example.org/repos/project-" + index + "?token=secret#fragment" },
    output: { status: "completed" },
  }));
  const transcript = (parts: ChatUIMessage["parts"], status: "streaming" | "ready") => (
    <ChatTranscript
      conversationId="chat"
      loading={false}
      branches={[]}
      status={status}
      messages={[{ id: "reply", role: "assistant", parts }]}
    />
  );
  const active = { ...workflow, state: "input-available", output: undefined } as const;
  const view = renderTranscript(transcript([active, fetches[0]!], "streaming"));
  const button = await screen.findByRole("button", { name: /^workflow\s*执行中$/ });
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(view.container.textContent).not.toContain("collect()");
  fireEvent.click(button);
  view.rerender(transcript([workflow, ...fetches.slice(0, 12)], "ready"));
  expect(screen.getByRole("button", { name: /^workflow\s*已完成$/ })).toBe(button);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText(/collect\(\)/).textContent).toBe(workflow.input.js);
  expect(screen.getByText(/batch result/)).toBeTruthy();
  expect(view.container.textContent).not.toMatch(/项操作|次调用|web_fetch|example.org|secret/);
  fireEvent.click(button);
  view.rerender(
    transcript(
      [
        workflow,
        ...fetches,
        { ...workflow, type: "tool-bash", toolCallId: "shell", input: { command: "wc" } },
        { ...workflow, type: "tool-write_file", toolCallId: "write", input: { path: "report.md" } },
      ],
      "ready",
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: /write_file report.md · 3 项操作/ }));
  fireEvent.click(await screen.findByRole("button", { name: /^workflow\s*已完成$/ }));
  expect(screen.getByText(/batch result/)).toBeTruthy();
  expect(view.container.textContent).not.toMatch(/33 项操作|web_fetch|example.org/);
});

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
  expect(pending.textContent).toBe("正在思考");
  expect(pending.querySelector("svg.lucide-brain")?.getAttribute("aria-hidden")).toBe("true");
  view.rerender(
    transcript(
      [user, { ...assistant, parts: [{ type: "reasoning", text: "推理内容", state: "streaming" }] }],
      "streaming",
    ),
  );
  expect(screen.getByRole("status")).toBe(pending);
  expect(screen.queryByText("推理内容")).toBeNull();
  view.rerender(
    transcript(
      [user, { ...assistant, parts: [{ type: "text", text: "first delta", state: "streaming" }] }],
      "streaming",
    ),
  );
  expect(screen.queryByRole("status")).toBeNull();
  expect(replyRow?.contains(screen.getByText("first delta"))).toBe(true);
});

test("one thinking row holds a complete summary and immediately switches to the newest live part", () => {
  const summary = (id: string, text: string) =>
    ({
      type: "reasoning",
      id,
      state: "streaming",
      text,
      providerMetadata: { openai: { itemId: id } },
    }) as const;
  const transcript = (...parts: ChatUIMessage["parts"]) => (
    <ChatTranscript
      conversationId="chat"
      loading={false}
      branches={[]}
      messages={[{ id: "reply", role: "assistant", parts }]}
      status="streaming"
    />
  );
  vi.useFakeTimers();
  try {
    const first = "核对仓库许可证。";
    const view = renderTranscript(transcript(summary("a", first + "还要")));
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("正在思考 · " + first);
    view.rerender(transcript(summary("a", first + "比较部署要求。")));
    act(() => vi.advanceTimersByTime(2000));
    const latest = summary("a", first + "比较部署要求。检查运行环境。最后");
    view.rerender(transcript(latest));
    expect(status.textContent).toBe("正在思考 · " + first);
    act(() => vi.advanceTimersByTime(1000));
    expect(status.textContent).toBe("正在思考 · 检查运行环境。");
    const done = { ...latest, state: "done" } as const;
    view.rerender(transcript(done, summary("b", "**正在")));
    expect(status.textContent).toBe("正在思考");
    view.rerender(transcript(done, summary("b", "**读取文档**\n**核对 [来源](https://example.org)**\n说明。")));
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("正在思考 · 核对 来源");
    view.rerender(transcript(done, summary("b", "**整理结果**")));
    view.rerender(transcript(done, { type: "text", text: "核对完成。", state: "streaming" }));
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.queryByRole("status")).toBeNull();
    expect(view.container.textContent).not.toContain("整理结果");
  } finally {
    vi.useRealTimers();
  }
});

test("thinking is one transient status after progress, never a disclosure or a historical row", async () => {
  const progress = { type: "text", text: "我先检查这三个判断。", state: "done" } as const;
  const reasoning = { type: "reasoning", text: "**未公开的推理**", state: "streaming" } as const;
  const transcript = (
    parts: ChatUIMessage["parts"],
    status: "streaming" | "completed" | "cancelled" | "failed" = "streaming",
  ) => (
    <ChatTranscript
      conversationId="chat"
      loading={false}
      branches={[]}
      messages={[{ id: "reply", role: "assistant", parts, metadata: { status } }]}
      status={status === "streaming" ? status : "ready"}
    />
  );
  const steps = [progress, { type: "step-start" } as const, reasoning];
  const view = renderTranscript(transcript(steps));
  const thinking = screen.getByRole("status");
  expect(thinking.textContent).toBe("正在思考");
  expect(thinking.closest("button, [aria-expanded]")).toBeNull();
  expect(
    screen.getByText(progress.text).compareDocumentPosition(thinking) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(view.container.textContent).not.toContain(reasoning.text);
  view.rerender(transcript([progress, { ...reasoning, state: "done" }]));
  expect(screen.queryByText("正在思考")).toBeNull();
  const command = {
    type: "tool-read_file",
    toolCallId: "read",
    input: { path: "a.txt" },
    state: "input-available",
  } as const;
  view.rerender(transcript([...steps, command]));
  expect(await screen.findByRole("button", { name: /read_file a.txt/ })).toBeTruthy();
  expect(screen.queryByText("正在思考")).toBeNull();
  view.rerender(transcript([...steps, { type: "text", text: "已完成核对。", state: "streaming" }]));
  expect(screen.getByText("已完成核对。")).toBeTruthy();
  expect(view.container.textContent).not.toMatch(/未公开的推理|思考/);
  for (const status of ["completed", "failed", "cancelled"] as const) {
    view.rerender(transcript(steps, status));
    expect(view.container.textContent).not.toMatch(/未公开的推理|思考/);
    expect(view.container.querySelectorAll("[data-message-id=reply]")).toHaveLength(1);
  }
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
  await screen.findByRole("button", { name: /甲.*执行中/ });
  expect(screen.getByText("0 / 3")).toBeTruthy();
  first.output = call("甲", 1).output;
  const second = call("乙", 2);
  view.rerender(transcript({ ...first }, second));
  const group = screen.getByRole("button", { name: /mcp__library__read 乙 · 2 项操作.*2 项执行中/ });
  fireEvent.click(group);
  const trigger = await screen.findByRole("button", { name: /甲.*执行中/ });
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
  expect(screen.getByRole("button", { name: /乙\s*执行中/ })).toBeTruthy();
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

test("a turn keeps its prose and tool rows stable through settlement, with one duration", async () => {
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
  const toggle = await screen.findByRole("button", { name: /pwd.*已完成/ });
  const finalAnswer = screen.getByText("整理完毕");
  for (const status of ["failed", "cancelled", "completed"] as const) {
    view.rerender(transcript(status));
    expect(screen.queryByRole("button", { name: /执行过程/ })).toBeNull();
    expect(screen.getByRole("button", { name: /pwd.*已完成/ })).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("先查看目录")).toBeTruthy();
    expect(screen.getByText("接下来整理资料")).toBeTruthy();
    expect(screen.getByText("整理完毕")).toBe(finalAnswer);
    expect(screen.getByText("这是总结")).toBeTruthy();
    if (status !== "completed") {
      expect(screen.getByText(status === "failed" ? /本次生成失败/ : /本次生成已停止/)).toBeTruthy();
    }
  }
  expect(screen.getAllByText(/用时 1 分 5 秒/)).toHaveLength(1);
  expect(screen.getByText("整理资料")).toBeTruthy();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("整理完毕")).toBe(finalAnswer);
  fireEvent.click(toggle);
  expect(screen.getByText("整理完毕")).toBe(finalAnswer);
});

test("steering and subagents split the tool list but keep a single turn clock and disclosure through replay", async () => {
  const step = (id: string): ChatUIMessage["parts"] => [
    { type: "step-start" },
    { type: "reasoning", text: "摘要" + id, state: "done" },
    { type: "text", text: "进度" + id },
    ...[1, 2].map((n) => ({
      type: "tool-fetch" as const,
      toolCallId: id + n,
      input: {},
      state: "output-available" as const,
      output: "ok",
    })),
  ];
  const startedAt = new Date(Date.now() - 102_000).toISOString();
  const transcript = (stage: "initial" | "steered" | "done") => {
    const parts = step("A");
    if (stage !== "initial") {
      parts.push(
        { type: "steering-message", id: "steer", parts: [{ type: "text", text: "再检查一次" }] },
        ...step("B"),
        ...["A", "B", "C"].map((id) => ({
          type: "tool-spawn_agent" as const,
          toolCallId: "spawn-" + id,
          input: { task_name: "verify-" + id },
          state: "input-available" as const,
          toolMetadata: { agent: { uiKind: "subagent" as const } },
        })),
        ...step("C"),
      );
    }
    if (stage === "steered") parts.push({ type: "reasoning", text: "合并结果", state: "streaming" });
    if (stage === "done") parts.push({ type: "step-start" }, { type: "text", text: "复核结果" });
    const message: ChatUIMessage = {
      id: "reply",
      role: "assistant",
      parts,
      metadata: stage === "done" ? { status: "completed", durationMs: 102_000 } : { status: "streaming", startedAt },
    };
    return (
      <ChatTranscript
        conversationId="chat"
        messages={[message]}
        status={stage === "done" ? "ready" : "streaming"}
        loading={false}
        branches={[]}
      />
    );
  };
  const view = renderTranscript(transcript("initial"));
  const turn = await screen.findByRole("button", { name: /处理中，已用时/ });
  fireEvent.click(turn);
  view.rerender(transcript("steered"));
  expect(screen.getAllByRole("button", { name: /处理中/ })).toEqual([turn]);
  expect(screen.queryByText("正在思考")).toBeNull();
  const input = screen.getByText("再检查一次");
  expect(screen.queryByText(/进度/)).toBeNull();
  fireEvent.click(turn);
  expect(screen.getByText("进度A").compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(input.compareDocumentPosition(screen.getByText("进度B")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getAllByRole("button", { name: /fetch · 2 次调用/ })).toHaveLength(3);
  expect(screen.getAllByRole("button", { name: /处理中/ })).toEqual([turn]);
  expect(screen.getByText("正在思考")).toBeTruthy();
  expect(view.container.textContent).not.toMatch(/思考记录|合并结果|摘要[A-Z]/);
  view.rerender(transcript("done"));
  expect(screen.queryByText("正在思考")).toBeNull();
  expect(screen.getByRole("button", { name: "用时 1 分 42 秒" })).toBe(turn);
  expect(screen.queryByRole("button", { name: "查看处理过程" })).toBeNull();
  expect(screen.getByText("复核结果")).toBeTruthy();
  view.unmount();
  renderTranscript(transcript("done"));
  expect(screen.getByRole("button", { name: "用时 1 分 42 秒" }).getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByText("再检查一次")).toBeTruthy();
  expect(screen.getByText("复核结果")).toBeTruthy();
  expect(screen.queryByText(/进度/)).toBeNull();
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

  expect(screen.queryByRole("button", { name: /read_0/ })).toBeNull();
  const group = await screen.findByRole("button", { name: /read_99 · 100 项操作/ });
  expect(group.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(group);
  expect(await screen.findByRole("button", { name: /read_0/ })).toBeTruthy();
  expect(view.container.querySelectorAll("[data-index]").length).toBeLessThan(20);
  expect(screen.queryByRole("button", { name: /read_99\s*已完成/ })).toBeNull();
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
