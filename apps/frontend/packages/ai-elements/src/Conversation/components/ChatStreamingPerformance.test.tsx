import type * as ChatElements from "@repo/ai-elements";
import type * as AiElements from "@repo/ai-elements/message-response";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { beforeEach, expect, test, vi } from "vitest";

import type { ChatUIMessage } from "../lib/chat-message";
import type * as TapParser from "../lib/tap-results";
import { ChatMessageRow, ChatMessageView, type ChatMessageViewProps } from "./ChatMessageView";
import { ChatTerminalTool } from "./ChatTerminalTool";
import { useStreamingText } from "./useStreamingText";

const work = vi.hoisted(() => ({ parseBlock: vi.fn(), parseTap: vi.fn(), terminal: vi.fn(), row: vi.fn() }));
vi.mock("@repo/ai-elements", async (original) => {
  const actual = await original<typeof ChatElements>();
  return {
    ...actual,
    Message: (props: ComponentProps<typeof actual.Message>) => {
      work.row();
      return <actual.Message {...props} />;
    },
  };
});
vi.mock("@repo/ai-elements/message-response", async (original) => {
  const actual = await original<typeof AiElements>();
  const remarkPlugins = [
    () => () => {
      work.parseBlock();
    },
  ];
  return {
    ...actual,
    MessageResponse: (props: ComponentProps<typeof actual.MessageResponse>) => (
      <actual.MessageResponse {...props} remarkPlugins={remarkPlugins} />
    ),
  };
});
vi.mock("../lib/tap-results", async (original) => {
  const actual = await original<typeof TapParser>();
  return {
    parseTapResults: (stdout: string) => {
      work.parseTap();
      return actual.parseTapResults(stdout);
    },
  };
});
vi.mock("@repo/ai-elements/terminal", () => ({
  Terminal: (props: { command: string; output: string }) => {
    work.terminal(props);
    return <pre>{props.output}</pre>;
  },
}));

const toggle = vi.fn();
const props: Omit<ChatMessageViewProps, "message"> = {
  conversationId: "conversation",
  streaming: true,
  onOpenArtifact: vi.fn(),
  onOpenFile: vi.fn(),
  busy: false,
};
const paragraphs = Array.from({ length: 30 }, (_, index) => `已完成的第 ${index} 段。`).join("\n\n");
function message(text: string, parts: ChatUIMessage["parts"] = []): ChatUIMessage {
  return { id: "reply", role: "assistant", parts: [...parts, { type: "text", text, state: "streaming" }] };
}
beforeEach(() => vi.clearAllMocks());

test("virtual rows skip unrelated deltas but pick up edits, late sources and header changes", () => {
  const row = (turn: ChatUIMessage) => (
    <ChatMessageRow {...props} message={turn} onToggleBlock={toggle} block={0} showFooter={false} />
  );
  const completed = { type: "text", text: "根据[文档](https://example.com/doc)。", state: "done" } as const;
  const view = render(row(message("输出", [completed])));
  work.row.mockClear();
  for (let i = 0; i < 20; i++) view.rerender(row(message(`输出 ${i}`, [{ ...completed }])));
  expect(work.row).not.toHaveBeenCalled();
  const cited = message("输出", [
    completed,
    { type: "source-url", sourceId: "doc", url: "https://example.com/doc", title: "新来源" },
  ]);
  view.rerender(row(cited));
  expect(screen.getByRole("link", { name: /文档/ }).textContent).toContain("新标签页");
  view.rerender(row({ ...cited, metadata: { durationMs: 5000 } }));
  expect(screen.getByText(/用时 5 秒/)).toBeTruthy();
  view.rerender(row(message("输出", [{ ...completed, text: "已更正" }])));
  expect(screen.getByText("已更正")).toBeTruthy();
});

test.each([false, true])("streaming only reparses the unfinished block (sources: %s)", (cited) => {
  const sources: ChatUIMessage["parts"] = cited
    ? [{ type: "source-url", sourceId: "doc", url: "https://example.com/doc", title: "文档" }]
    : [];
  const head = cited ? paragraphs.replace("第 0 段", "[文档](https://example.com/doc)") : paragraphs;
  const view = render(<ChatMessageView {...props} message={message(`${head}\n\n输出`, sources)} />);
  expect(work.parseBlock).toHaveBeenCalledTimes(31);
  work.parseBlock.mockClear();
  for (let i = 0; i < 10; i++) {
    view.rerender(<ChatMessageView {...props} message={message(`${head}\n\n输出 ${i}`, structuredClone(sources))} />);
  }
  expect(work.parseBlock).toHaveBeenCalledTimes(10);
});

test("late sources update an existing link without reparsing completed Markdown", () => {
  const text = "根据[文档](https://example.com/doc)。";
  const view = render(<ChatMessageView {...props} message={message(text)} />);
  work.parseBlock.mockClear();
  const withSource = message(text);
  withSource.parts.push({ type: "source-url", sourceId: "doc", url: "https://example.com/doc", title: "新来源" });
  view.rerender(<ChatMessageView {...props} message={withSource} />);
  expect(screen.getByRole("link", { name: /文档/ }).textContent).toContain("新标签页");
  expect(work.parseBlock).not.toHaveBeenCalled();
  view.rerender(<ChatMessageView {...props} message={message(text)} />);
  expect(screen.getByRole("link", { name: "文档" }).textContent).toBe("文档");
  expect(work.parseBlock).not.toHaveBeenCalled();
});

test("a virtual text row resolves late files and updates the target without reparsing its completed block", () => {
  const row = (turn: ChatUIMessage) => (
    <ChatMessageRow {...props} message={turn} onToggleBlock={toggle} block={0} showFooter={false} />
  );
  const completed = { type: "text", text: "请看[报告](report.md)。", state: "done" } as const;
  const id = "f".repeat(32);
  const file = {
    type: "data-file" as const,
    id,
    data: {
      file_id: id,
      title: "报告",
      filename: "report.md",
      workspace_path: "/workspace/report.md",
      media_type: "text/markdown",
      etag: `"${id}"`,
      updated: false,
    },
  };
  const view = render(row(message("输出", [completed])));
  expect(screen.queryByRole("button")).toBeNull();
  work.parseBlock.mockClear();
  view.rerender(row(message("输出", [completed, file])));
  const button = screen.getByRole("button", { name: "打开文件 报告" });
  work.row.mockClear();
  for (let i = 0; i < 20; i++) view.rerender(row(message(`输出 ${i}`, [{ ...completed }, structuredClone(file)])));
  expect(work.row).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(props.onOpenFile).toHaveBeenCalledExactlyOnceWith(id);
  view.rerender(row(message("输出", [completed])));
  expect(screen.queryByRole("button")).toBeNull();
  expect(work.parseBlock).not.toHaveBeenCalled();
});

test("completed terminal work is isolated from subsequent text chunks", async () => {
  const tool: ChatUIMessage["parts"][number] = {
    type: "tool-bash",
    toolCallId: "bash",
    state: "output-available",
    input: { command: "test" },
    output: { output: "TAP version 13\nok 1 - valid\n1..1", exit_code: 0 },
    toolMetadata: { agent: { uiKind: "terminal" } },
  };
  const view = render(<ChatMessageView {...props} message={message("输出", [tool])} />);
  await screen.findByText(/TAP version 13/);
  const parsed = work.parseTap.mock.calls.length;
  const rendered = work.terminal.mock.calls.length;
  for (let i = 0; i < 10; i++)
    view.rerender(<ChatMessageView {...props} message={message(`输出 ${i}`, [structuredClone(tool)])} />);
  expect(work.parseTap).toHaveBeenCalledTimes(parsed);
  expect(work.terminal).toHaveBeenCalledTimes(rendered);
});

test("terminal parsing follows merged output and completion while failure details update independently", async () => {
  const stdout = "TAP version 13\nok 1 - valid\n1..1";
  const view = render(<ChatTerminalTool input={{ command: "test" }} output={{ output: stdout }} running />);
  await screen.findByText(/TAP version 13/);
  expect(work.parseTap).not.toHaveBeenCalled();
  view.rerender(<ChatTerminalTool input={{ command: "test" }} output={{ output: stdout }} running={false} />);
  const parsed = work.parseTap.mock.calls.length;
  for (let i = 0; i < 10; i++)
    view.rerender(
      <ChatTerminalTool
        input={{ command: "test" }}
        output={{ output: stdout }}
        errorText={`error ${i}`}
        running={false}
      />,
    );
  expect(work.parseTap).toHaveBeenCalledTimes(parsed);
  expect(screen.getByText(/error 9/)).toBeTruthy();
  view.rerender(
    <ChatTerminalTool
      input={{ command: "test" }}
      output={{ output: stdout.replace("ok 1", "not ok 1") }}
      running={false}
    />,
  );
  expect(work.parseTap).toHaveBeenCalledTimes(parsed + 1);
  fireEvent.click(screen.getByRole("button", { name: /1 项失败/ }));
});

test("terminal renders the current Bash command input while it streams", async () => {
  render(<ChatTerminalTool input={{ command: "pnpm test" }} output={undefined} running />);

  expect(work.terminal).toHaveBeenLastCalledWith(expect.objectContaining({ command: "pnpm test", isStreaming: true }));
});

test("native range citations do not reparse completed blocks on later text deltas", () => {
  const cited = (suffix: string): ChatUIMessage => ({
    id: "reply",
    role: "assistant",
    parts: [
      {
        type: "text",
        text: `${paragraphs}\n\n${suffix}`,
        state: "streaming",
        citations: [
          {
            source: {
              type: "source",
              sourceType: "url",
              id: "source",
              url: "https://example.com/source",
              title: "证据",
            },
            startIndex: 0,
            endIndex: 7,
          },
        ],
      },
    ],
  });
  const view = render(<ChatMessageView {...props} message={cited("输出")} />);
  work.parseBlock.mockClear();
  for (let i = 0; i < 10; i++) view.rerender(<ChatMessageView {...props} message={cited(`输出 ${i}`)} />);
  expect(work.parseBlock).toHaveBeenCalledTimes(10);
  expect(screen.getAllByRole("link", { name: "引用：证据" })).toHaveLength(1);
});

test("late native citations update their existing block without remounting the Markdown tree", () => {
  const text = "第一段。\n\n证据结论。";
  const initial = message(text);
  const view = render(<ChatMessageView {...props} message={initial} />);
  const firstParagraph = screen.getByText("第一段。");
  work.parseBlock.mockClear();
  const late: ChatUIMessage = {
    ...initial,
    parts: [
      {
        type: "text",
        text,
        citations: [
          {
            source: {
              type: "source",
              sourceType: "url",
              id: "source",
              url: "https://example.com/source",
              title: "证据",
            },
            startIndex: 7,
            endIndex: 11,
          },
        ],
      },
    ],
  };
  view.rerender(<ChatMessageView {...props} message={late} />);
  expect(screen.getByText("第一段。")).toBe(firstParagraph);
  expect(screen.getByRole("link", { name: "引用：证据" })).toBeTruthy();
  expect(work.parseBlock).toHaveBeenCalledTimes(1);
});

test("a streaming burst keeps its clock, preserves emoji and flushes on completion", () => {
  vi.useFakeTimers();
  try {
    const view = renderHook(({ text, streaming }) => useStreamingText(text, streaming), {
      initialProps: { text: "开始", streaming: true },
    });
    const burst = "开始啦🚀" + "连续追加".repeat(5);
    view.rerender({ text: burst, streaming: true });
    act(() => {
      vi.advanceTimersByTime(40);
    });
    view.rerender({ text: burst + "！", streaming: true });
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(view.result.current).toBe("开始啦🚀");
    view.rerender({ text: burst + "！", streaming: false });
    expect(view.result.current).toBe(burst + "！");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
