import * as chatApi from "@repo/api/chat";
import { fireEvent, screen, within } from "@testing-library/react";
import { readUIMessageStream, type UIMessageChunk } from "ai";
import { afterEach, expect, test, vi } from "vitest";

import type { ChatUIMessage } from "../lib/chat-message";
import { useChatStore } from "../store/useChatStore";
import { renderConversation as render } from "../test/render";
import { ChatImagePreview } from "./ChatImagePreview";
import { ChatMessageView, type ChatMessageViewProps } from "./ChatMessageView";
import { createTranscriptIndex } from "./transcript-rows";

afterEach(() => {
  useChatStore.getState().closeImagePreview();
  vi.restoreAllMocks();
});

function file(path: string, id: string, mediaType = "text/markdown") {
  const filename = path.split("/").at(-1)!;
  const fileId = id.repeat(32);
  return {
    type: "data-file" as const,
    id: fileId,
    data: {
      file_id: fileId,
      filename,
      title: filename,
      media_type: mediaType,
      workspace_path: path,
      etag: `"${"a".repeat(32)}"`,
      updated: false,
    },
  };
}

const text = (value: string) => ({ type: "text" as const, text: value });
function reply(parts: ChatUIMessage["parts"], props: Partial<ChatMessageViewProps> = {}) {
  return (
    <ChatMessageView
      conversationId="conversation"
      message={{
        id: "turn",
        role: "assistant",
        metadata: { status: props.streaming ? "streaming" : "completed" },
        parts,
      }}
      streaming={false}
      busy={false}
      {...props}
    />
  );
}

const image = file("generated-media/turn/images/composition.png", "a", "image/png");
const video = file("generated-media/turn/video/animation.mp4", "b", "video/mp4");
const report = file("/workspace/work/tool_test/tool_test_report.md", "c");

test.each(["local", "cloud"])(
  "places evidence at each finding and folds unused captures after the answer on %s",
  (host) => {
    const local = host === "local";
    const captures = ["a", "b", "c", "d", "e", "f", "1", "2"].map((id) =>
      file((local ? "" : "/workspace/work/") + "screenshots/" + id + ".png", id, "image/png"),
    );
    const read = vi.fn(async (path: string) => "app://platform/__desktop_preview__/" + path);
    const delivery = vi.spyOn(chatApi, "authorizeConversationFileDelivery");
    const parts: ChatUIMessage["parts"] = [
      ...captures,
      text("检查中 [初始状态](./screenshots/a.png)"),
      { type: "step-start" },
      text("## 确认的问题\n\n关闭按钮错译。[英文弹层](./screenshots/2.png)、[中文对照](./screenshots/f.png)"),
      text(
        "## 待确认\n\n占位符重复。![下拉框](./screenshots/b.png) ![中文弹层](./screenshots/f.png)\n\n其余记录见[运行记录](./screenshots/1.png)。",
      ),
    ];
    const props = local
      ? { onOpenWorkspaceFile: vi.fn(), resolveWorkspaceImage: read, workspaceRoot: "/project" }
      : { onOpenFile: vi.fn(), workspaceRoot: "/workspace/work" };
    const { container } = render(reply(parts, props));
    const labels = () => screen.queryAllByRole("button", { name: /^打开文件/ }).map((b) => b.textContent);
    expect(labels()).toEqual(["英文弹层", "中文对照", "下拉框", "中文弹层", "运行记录"]);
    const first = screen.getByRole("button", { name: "打开文件 英文弹层" });
    expect(first.closest("p")?.textContent).toContain("关闭按钮错译");
    expect(first.querySelector(".lucide-file-image")).toBeTruthy();
    expect(screen.getByRole("button", { name: "打开文件 中文弹层" }).closest("p")?.textContent).toContain("占位符重复");
    const more = screen.getByRole("button", { name: /其他图片.*4/ });
    expect(more.compareDocumentPosition(screen.getByText("运行记录")) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
    expect(delivery).not.toHaveBeenCalled();
    expect(container.querySelector("img, a")).toBeNull();
    expect(first.classList.contains("text-link")).toBe(true);
    fireEvent.click(first);
    expect(useChatStore.getState().imagePreview.index).toBe(7);
    fireEvent.click(more);
    expect(labels().slice(5)).toEqual(["a.png", "c.png", "d.png", "e.png"]);
    fireEvent.click(screen.getByRole("button", { name: "打开文件 c.png" }));
    expect(useChatStore.getState().imagePreview.index).toBe(2);
    expect(screen.getByRole("button", { name: "打开文件 c.png" }).querySelector(".lucide-file-image")).toBeTruthy();
  },
);

test.each(["cloud", "local"])("the same Markdown opens inline on %s and missing files wait for the summary", (host) => {
  const cloud = host === "cloud";
  const root = cloud ? "/workspace/work/" : "";
  const doc = file(root + "reports/check.md", "d");
  const shot = file(root + "screenshots/check.png", "e", "image/png");
  const other = file(root + "reports/log.txt", "f", "text/plain");
  const open = vi.fn();
  const hostProps = cloud
    ? { onOpenFile: open, workspaceRoot: "/workspace/work" }
    : { onOpenWorkspaceFile: open, workspaceRoot: "/project" };
  const parts: ChatUIMessage["parts"] = [
    other,
    doc,
    shot,
    text("正在检查[日志](./reports/log.txt)"),
    { type: "step-start" },
    text("详见[检查报告](./reports/check.md)，对照![页面](./screenshots/check.png)。"),
    text("检查已完成。"),
  ];
  const view = render(reply(parts, { ...hostProps, streaming: true }));
  const links = () => screen.queryAllByRole("button", { name: /^打开文件/ });
  expect(links().map((button) => button.textContent)).toEqual(["日志", "检查报告", "页面"]);
  for (const button of links()) {
    expect(button.closest("p")).toBeTruthy();
    expect(button.querySelector("svg")).toBeTruthy();
    expect(button.classList.contains("text-link")).toBe(true);
  }
  view.rerender(reply(parts, { ...hostProps, message: { id: "turn", role: "assistant", parts } }));
  expect(screen.queryByText("log.txt")).toBeNull();
  view.rerender(reply(parts, hostProps));
  expect(links().map((button) => button.textContent)).toEqual(["检查报告", "页面", "log.txt"]);
  expect(view.container.querySelector("a, img")).toBeNull();
  fireEvent.click(links()[2]);
  expect(open).toHaveBeenCalledWith(cloud ? other.id : other.data.workspace_path);
  fireEvent.click(links()[0]);
  expect(open).toHaveBeenLastCalledWith(cloud ? doc.id : doc.data.workspace_path, {
    path: doc.data.workspace_path,
    images: [expect.objectContaining({ file_id: shot.id })],
  });
  fireEvent.click(links()[1]);
  expect(useChatStore.getState().imagePreview.images).toMatchObject([{ fileId: shot.id }]);
});

test("a withdrawn publication cannot reopen through a local shell link or the final summary", () => {
  const item = file("old.png", "e", "image/png");
  render(
    reply([{ ...item, data: { ...item.data, deleted: true } }, text("[old](./old.png)")], {
      workspaceRoot: "/project",
      onOpenWorkspaceFile: vi.fn(),
    }),
  );
  expect(screen.queryByRole("button", { name: /old/u })).toBeNull();
  expect(screen.queryByText("old.png")).toBeNull();
});

test("a cloud relative link must resolve within the published working directory", () => {
  const open = vi.fn();
  const first = file("/workspace/other/reports/check.md", "1");
  const second = file("/workspace/work/reports/check.md", "2");
  const parts = [
    first,
    second,
    text(
      "[本轮](./reports/check.md) [其他](/workspace/other/reports/check.md) [缺失](./check.md) [越界](./../other/reports/check.md)",
    ),
  ];
  render(reply(parts, { onOpenFile: open, workspaceRoot: "/workspace/work", streaming: true }));
  const links = screen.getAllByRole("button", { name: /^打开文件/ });
  expect(links.map((link) => link.textContent)).toEqual(["本轮", "其他"]);
  for (const link of links) fireEvent.click(link);
  expect(open.mock.calls).toEqual([[second.id], [first.id]]);
});

test("a file linked only in a folded step stays available, including turns with no final prose", () => {
  const onOpenFile = vi.fn();
  const parts: ChatUIMessage["parts"] = [
    text("准备写入 [进度文件](/workspace/work/tool_test/tool_test_report.md)"),
    report,
    { type: "step-start" },
  ];
  render(
    reply(parts, { onOpenFile, message: { id: "reply", role: "assistant", metadata: { status: "completed" }, parts } }),
  );
  const toggle = screen.getByRole("button", { name: /执行过程/ });
  expect(screen.queryByText(/准备写入/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "打开文件 tool_test_report.md" }));
  expect(onOpenFile).toHaveBeenCalledWith(report.id);
  fireEvent.click(toggle);
  expect(screen.getByText(/准备写入/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "打开文件 进度文件" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "打开文件 tool_test_report.md" })).toBeTruthy();
});

test("an imported file-only answer renders in the virtual transcript without an active run", () => {
  const onOpenFile = vi.fn();
  const message: ChatUIMessage = {
    id: "copy",
    role: "assistant",
    parts: [report],
    metadata: { fork: { conversationId: "source", messageId: "original" } },
  };
  const rows = createTranscriptIndex()([], [message], { busy: false, loading: false, footer: false });
  const row = rows.at(0);
  if (!row || row.kind !== "message") throw new Error("Missing answer");
  render(reply(message.parts, { message, partIndex: row.partIndex, onOpenFile }));
  fireEvent.click(screen.getByRole("button", { name: "打开文件 tool_test_report.md" }));
  expect(onOpenFile).toHaveBeenCalledWith(report.id);
});

test("desktop media links and a written path open from the assistant prose without duplicate tool links", () => {
  const onOpenWorkspaceFile = vi.fn();
  const record = file(".tool-test/tool-capabilities.txt", "d", "text/plain");
  const { container } = render(
    reply(
      [
        record,
        image,
        video,
        text(
          "生成的媒体：\n- [测试图像](generated-media/turn/images/composition.png)\n- [测试视频](generated-media/turn/video/animation.mp4)\n\n测试记录保存在 `.tool-test/tool-capabilities.txt`。",
        ),
      ],
      { onOpenWorkspaceFile, workspaceRoot: "/project" },
    ),
  );

  expect(container.textContent).not.toContain("[blocked]");
  expect(container.querySelector("a, img, video")).toBeNull();
  const [first, second] = screen.getAllByRole("listitem");
  fireEvent.click(within(first).getByRole("button", { name: "打开文件 测试图像" }));
  expect(useChatStore.getState().imagePreview).toMatchObject({
    open: true,
    images: [{ workspacePath: image.data.workspace_path, fileId: image.id }],
  });
  expect(onOpenWorkspaceFile).not.toHaveBeenCalled();
  fireEvent.click(within(second).getByRole("button", { name: "打开文件 测试视频" }));
  fireEvent.click(screen.getByRole("button", { name: "打开文件 tool-capabilities.txt" }));
  expect(onOpenWorkspaceFile.mock.calls).toEqual([[video.data.workspace_path], [record.data.workspace_path]]);
  expect(screen.getAllByRole("button", { name: /^打开文件/ })).toHaveLength(3);
});

test("cloud report and media names in inline code use only this message's published files", () => {
  const onOpenFile = vi.fn();
  const chart = file("/workspace/generated-media/one/chart.png", "a", "image/png");
  const clip = file("/workspace/generated-media/two/clip.mp4", "b", "video/mp4");
  render(
    reply(
      [
        chart,
        clip,
        report,
        text("产物：\n- `tool_test_report.md` — 完整报告\n- `chart.png` — 图\n- `clip.mp4` — 视频"),
      ],
      { onOpenFile },
    ),
  );
  const entries = screen.getAllByRole("listitem");
  for (const entry of entries) fireEvent.click(within(entry).getByRole("button"));
  expect(onOpenFile.mock.calls).toEqual([
    [
      report.id,
      {
        path: report.data.workspace_path,
        images: [expect.objectContaining({ file_id: chart.id, workspace_path: chart.data.workspace_path })],
      },
    ],
    [clip.id],
  ]);
  expect(useChatStore.getState().imagePreview).toMatchObject({
    conversationId: "conversation",
    images: [{ fileId: chart.id, version: chart.data.etag }],
  });
  expect(screen.getAllByRole("button", { name: /^打开文件/ })).toHaveLength(3);
});

test("only a click opens an authorized image, using the host's own reader and releasing the cloud URL", async () => {
  const delivery = vi.spyOn(chatApi, "authorizeConversationFileDelivery").mockResolvedValue({
    url: "data:image/png;base64,cG5n",
    filename: "chart.png",
    media_type: "image/png",
    asset_id: "asset",
    revision_id: "revision",
    expires_at: "",
    size_bytes: 3,
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:chart");
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const resolveWorkspaceImage = vi.fn(async () => "app://platform/__desktop_preview__/image");
  const local = render(
    <>
      {reply([image, text("请看[构图](composition.png)。")], { resolveWorkspaceImage })}
      <ChatImagePreview sessionId="conversation" resolveWorkspaceImage={resolveWorkspaceImage} />
    </>,
  );
  expect(resolveWorkspaceImage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "打开文件 构图" }));
  expect((await screen.findByRole("img", { name: "composition.png" })).getAttribute("src")).toBe(
    "app://platform/__desktop_preview__/image",
  );
  expect(resolveWorkspaceImage).toHaveBeenCalledExactlyOnceWith(image.data.workspace_path);
  fireEvent.click(screen.getByRole("button", { name: "关闭" }));
  local.unmount();

  const chart = file("/workspace/chart.png", "3", "image/png");
  render(
    <>
      {reply([chart, text("![新图](/workspace/chart.png)")])}
      <ChatImagePreview sessionId="conversation" />
    </>,
  );
  expect(delivery).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "打开文件 新图" }));
  expect((await screen.findByRole("img", { name: "chart.png" })).getAttribute("src")).toBe("blob:chart");
  expect(delivery).toHaveBeenCalledExactlyOnceWith("conversation", chart.id, undefined);
  fireEvent.click(screen.getByRole("button", { name: "关闭" }));
  expect(revoke).toHaveBeenCalledWith("blob:chart");
});

test("the same file can be referenced in a paragraph, a table and a later part, with unmentioned documents after the answer", () => {
  const onOpenFile = vi.fn();
  const pdf = file("/workspace/work/附件 (1).pdf", "d", "application/pdf");
  const { container } = render(
    reply(
      [
        report,
        pdf,
        text(
          "先看[结论](/workspace/work/tool_test/tool_test_report.md)。\n\n| 附件 |\n| --- |\n| [完整报告](tool_test_report.md) |",
        ),
        text("也可再看[报告](tool_test_report.md)。"),
      ],
      { onOpenFile },
    ),
  );
  const buttons = screen.getAllByRole("button", { name: /^打开文件/ });
  expect(buttons.map((button) => button.textContent)).toEqual(["结论", "完整报告", "报告", "附件 (1).pdf"]);
  expect(buttons[1].closest("td")).toBeTruthy();
  expect(container.querySelector("a")).toBeNull();
  for (const button of buttons) fireEvent.click(button);
  expect(onOpenFile.mock.calls).toEqual([[report.id], [report.id], [report.id], [pdf.id]]);
});

test("a native citation inside an emphasized file label stays beside the file action", () => {
  const body = "📄 请看[**报告**](tool_test_report.md)。";
  const startIndex = body.indexOf("报告");
  const { container } = render(
    reply(
      [
        report,
        {
          ...text(body),
          citations: [
            {
              source: { type: "source", sourceType: "url", id: "s", title: "依据", url: "https://example.com" },
              startIndex,
              endIndex: startIndex + 2,
            },
          ],
        },
      ],
      { onOpenFile: vi.fn() },
    ),
  );
  expect(screen.getByRole("button", { name: "打开文件 报告" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "引用：依据" }).textContent).toMatch(/^1/);
  expect(container.querySelector("button a, a button")).toBeNull();
});

test("paths decode once and retain descriptive labels and the selected image's original part index", () => {
  const onOpenWorkspaceFile = vi.fn();
  const plot = file("work/图表 #1 (新).png", "c", "image/png");
  const note = file("work/100%20.md", "d");
  const { container } = render(
    reply(
      [
        image,
        plot,
        note,
        text(
          "看[**最新**图](./work/图表%20%231%20%28新%29.png)和[`进度`](/repo/work/100%2520.md)，![原图](composition.png)。",
        ),
      ],
      { workspaceRoot: "/repo", onOpenWorkspaceFile },
    ),
  );
  expect(container.querySelector("img,a")).toBeNull();
  const buttons = screen.getAllByRole("button", { name: /^打开文件/ });
  expect(buttons.map((b) => b.textContent)).toEqual(["最新图", "进度", "原图"]);
  fireEvent.click(buttons[0]);
  expect(useChatStore.getState().imagePreview).toMatchObject({
    index: 1,
    images: [{ fileId: image.id }, { fileId: plot.id }],
  });
  fireEvent.click(buttons[1]);
  expect(onOpenWorkspaceFile).toHaveBeenCalledExactlyOnceWith(note.data.workspace_path, {
    path: note.data.workspace_path,
    images: [
      expect.objectContaining({ file_id: image.id, workspace_path: image.data.workspace_path }),
      expect.objectContaining({ file_id: plot.id, workspace_path: plot.data.workspace_path }),
    ],
  });
});

test("a basename must be unique and an explicit path must match its directory", () => {
  const first = file("one/readme.md", "1");
  const second = file("two/readme.md", "2");
  const unique = file("one/summary.md", "3");
  const onOpenFile = vi.fn();
  render(
    reply(
      [
        first,
        second,
        unique,
        text(
          "同名 `readme.md` [不确定](readme.md) [第一份](one/readme.md) [其他目录](./summary.md) [猜测](bad/readme.md)",
        ),
      ],
      { onOpenFile },
    ),
  );
  expect(screen.getByText("readme.md", { selector: "code" })).toBeTruthy();
  const buttons = screen.getAllByRole("button", { name: /^打开文件/ });
  expect(buttons.map((b) => b.textContent)).toEqual(["第一份", "readme.md", "summary.md"]);
  for (const button of buttons) fireEvent.click(button);
  expect(onOpenFile.mock.calls).toEqual([[first.id], [second.id], [unique.id]]);
});

test("a line location still refers to the published file, with literal paths taking precedence", () => {
  const onOpenWorkspaceFile = vi.fn();
  render(
    reply(
      [
        file("src/model.ts", "a"),
        file("src/model.ts:42", "b"),
        text("见[声明](./src/model.ts:9:3)与[原文](/repo/src/model.ts:42)。"),
      ],
      { workspaceRoot: "/repo", onOpenWorkspaceFile },
    ),
  );
  const buttons = screen.getAllByRole("button", { name: /^打开文件/ });
  expect(buttons.map((b) => b.textContent)).toEqual(["声明", "原文"]);
  for (const button of buttons) fireEvent.click(button);
  expect(onOpenWorkspaceFile.mock.calls).toEqual([["src/model.ts"], ["src/model.ts:42"]]);
});

test("code examples, raw markup, math and a website's link label cannot consume published files", () => {
  const { container } = render(
    reply(
      [
        report,
        text(
          [
            "```md\n[报告](tool_test_report.md)\n`tool_test_report.md`\n```",
            "[`tool_test_report.md`](https://example.com/report)",
            '<span data-file-href="tool_test_report.md">原始标签</span>',
            "$$\n[报告](tool_test_report.md)\n$$",
          ].join("\n\n"),
        ),
      ],
      { onOpenFile: vi.fn() },
    ),
  );
  expect(container.querySelector("a button")).toBeNull();
  expect(screen.getByRole("link", { name: "tool_test_report.md" }).getAttribute("href")).toBe(
    "https://example.com/report",
  );
  expect(screen.getByRole("button", { name: "打开文件 tool_test_report.md" })).toBeTruthy();
});

test("untrusted, ambiguous and out-of-root destinations never navigate, load media or invoke a file opener", () => {
  const onOpenWorkspaceFile = vi.fn();
  const invalid = [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,bad",
    "sandbox:/mnt/data/fake.md",
    "//example.com/path",
    "/repo2/secret",
    "./../secret",
    "./%2e%2e/secret",
    "./..:42",
    "./bad%2fname",
    "./\\secret",
    "./bad%5Cname",
    "./%00",
    "./bad\0name",
    "./bad%ZZ",
    "./name?download",
    "./name#item",
    "missing.md",
  ];
  const { container } = render(
    reply(
      [
        text(
          [
            ...invalid.map((href, i) => "[bad" + i + "](" + href + ")"),
            "![remote](https://example.com/pixel.png)",
            "![fake](./missing.png)",
          ].join(" "),
        ),
      ],
      { workspaceRoot: "/repo", onOpenWorkspaceFile },
    ),
  );
  expect(container.textContent).not.toContain("[blocked]");
  expect(container.querySelector("a, button[aria-label^='打开文件'], img")).toBeNull();
  expect(onOpenWorkspaceFile).not.toHaveBeenCalled();
});

test("an unregistered absolute link needs a known local workspace root", () => {
  const path = text("见[文件](/unselected/project/report.md)。");
  const view = render(reply([path], { onOpenWorkspaceFile: vi.fn() }));
  expect(view.container.querySelector("a, button[aria-label^='打开文件']")).toBeNull();
});

test("streaming a split reference, then reconciling a late file by ID, keeps one usable link", async () => {
  const updated = { ...image, data: { ...image.data, updated: true, etag: '"' + "b".repeat(32) + '"' } };
  const chunks: UIMessageChunk[] = [
    { type: "start", messageId: "turn" },
    { type: "text-start", id: "answer" },
    { type: "text-delta", id: "answer", delta: "结果 [图片](generated-media/turn/" },
    { type: "text-delta", id: "answer", delta: "images/composition.png)" },
    image,
    updated,
    { type: "text-end", id: "answer" },
    { type: "finish" },
  ];
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const view = render(reply([]));
  let final: ChatUIMessage | undefined;
  for await (const message of readUIMessageStream<ChatUIMessage>({ stream, terminateOnError: true })) {
    final = message;
    view.rerender(reply(message.parts, { streaming: true }));
    expect(view.container.textContent).not.toContain("[blocked]");
    expect(view.container.querySelector("a, img")).toBeNull();
    const links = screen.queryAllByRole("button", { name: /^打开文件/ });
    expect(links).toHaveLength(message.parts.some((p) => p.type === "data-file") ? 1 : 0);
  }
  expect(final?.parts.map((p) => p.type)).toEqual(["text", "data-file"]);
  view.rerender(reply(final!.parts));
  fireEvent.click(screen.getByRole("button", { name: "打开文件 图片" }));
  expect(useChatStore.getState().imagePreview.images).toMatchObject([{ version: updated.data.etag }]);
});

test("incomplete references never open a path, and cancellation leaves completed work accessible", () => {
  const props = { onOpenFile: vi.fn() };
  const view = render(reply([report, text("见 `tool_test_report.md")], { ...props, streaming: true }));
  expect(view.container.querySelector("p button")).toBeNull();
  expect(screen.queryByRole("button", { name: "打开文件 tool_test_report.md" })).toBeNull();
  const parts = [report, text("见 [测试](/workspace/work/tool_test/tool_test_report.md")];
  view.rerender(reply(parts, { ...props, streaming: true }));
  expect(view.container.querySelector("p button")).toBeNull();
  expect(screen.queryByRole("button", { name: "打开文件 tool_test_report.md" })).toBeNull();
  view.rerender(
    reply(parts, { ...props, message: { id: "turn", role: "assistant", metadata: { status: "cancelled" }, parts } }),
  );
  expect(view.container.textContent).not.toContain("[blocked]");
  fireEvent.click(screen.getByRole("button", { name: "打开文件 tool_test_report.md" }));
  expect(props.onOpenFile).toHaveBeenCalledExactlyOnceWith(report.id);
});

test("each streamed prefix of an encoded workspace link remains inert until its closing delimiter", () => {
  const fileWithSpaces = file("charts/一 月.png", "e", "image/png");
  const link = "[趋势](./charts/一%20月.png)";
  const props = { streaming: true, workspaceRoot: "/repo", onOpenWorkspaceFile: vi.fn() };
  const view = render(reply([fileWithSpaces], props));
  for (let i = 1; i <= link.length; i++) {
    view.rerender(reply([fileWithSpaces, text("请看" + link.slice(0, i))], props));
    expect(view.container.querySelector("a, img")).toBeNull();
    expect(view.container.textContent).not.toContain("[blocked]");
    const buttons = screen.queryAllByRole("button", { name: /^打开文件/ });
    expect(buttons.map((button) => button.textContent)).toEqual(i === link.length ? ["趋势"] : []);
  }
});

test("virtualization skips metadata rows and accounts for links in unmounted parts", () => {
  const parts = [report, text("[报告](tool_test_report.md)"), video, text("完成。")];
  const rows = createTranscriptIndex()([], [{ id: "turn", role: "assistant", parts }], {
    busy: false,
    loading: false,
    footer: false,
  });
  expect(rows.count).toBe(2);
  expect(rows.at(0)).toMatchObject({ partIndex: 1, showFooter: false });
  expect(rows.at(1)).toMatchObject({ partIndex: 3, showFooter: true });
  const view = render(reply(parts, { onOpenFile: vi.fn(), partIndex: 3 }));
  expect(screen.getAllByRole("button", { name: /^打开文件/ }).map((b) => b.textContent)).toEqual(["animation.mp4"]);
  view.rerender(reply(parts, { onOpenFile: vi.fn(), partIndex: 1, showFooter: false }));
  expect(screen.getAllByRole("button", { name: /^打开文件/ }).map((b) => b.textContent)).toEqual(["报告"]);
  view.rerender(reply([video, text("其他内容")], { onOpenFile: vi.fn() }));
  expect(screen.getAllByRole("button", { name: /^打开文件/ }).map((b) => b.textContent)).toEqual(["animation.mp4"]);
  view.rerender(reply([report], { onOpenFile: vi.fn() }));
  expect(screen.getByRole("button", { name: "打开文件 tool_test_report.md" })).toBeTruthy();
});

test("a streamed code label never opens a matching file before the destination arrives", async () => {
  const doc = file("/workspace/doc.md", "d");
  const chunks: UIMessageChunk[] = [
    { type: "start", messageId: "turn" },
    doc,
    { type: "text-start", id: "answer" },
    ...["请看 [**`doc.md`**", "]", "(", "https://example.com/doc.md)"].map((delta) => ({
      type: "text-delta" as const,
      id: "answer",
      delta,
    })),
    { type: "text-end", id: "answer" },
    { type: "finish" },
  ];
  const stream = new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const onOpenFile = vi.fn();
  const view = render(reply([]));
  for await (const message of readUIMessageStream<ChatUIMessage>({ stream, terminateOnError: true })) {
    view.rerender(reply(message.parts, { streaming: true, onOpenFile }));
    expect(view.container.querySelector("p button")).toBeNull();
    expect(screen.queryByRole("button", { name: "打开文件 doc.md" })).toBeNull();
  }
  expect(screen.getByRole("link", { name: "doc.md" }).getAttribute("href")).toBe("https://example.com/doc.md");
  view.rerender(reply([doc, text("先看 `doc.md`，另见 [`doc.md`]")], { streaming: true, onOpenFile }));
  expect(view.container.querySelectorAll("p button")).toHaveLength(1);
  view.rerender(reply([doc, text("先看 [`doc.md`]")], { onOpenFile, partIndex: 1, showFooter: true }));
  fireEvent.click(screen.getByRole("button", { name: "打开文件 doc.md" }));
  expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(doc.id);
});

test("bare filename locations survive sanitization without treating URL protocols as files", () => {
  const doc = file("/workspace/work/doc.md", "d");
  const literal = file("/workspace/work/doc.md:42", "e");
  const onOpenFile = vi.fn();
  const { container } = render(
    reply(
      [
        doc,
        literal,
        file("/workspace/javascript", "b"),
        text("[定义](doc.md:9:3) [原文](doc.md:42) [编码](doc.md%3A7) [无效](javascript:123) [不完整](doc.md:9:x)"),
      ],
      { onOpenFile },
    ),
  );
  expect(container.querySelector("a")).toBeNull();
  const buttons = screen.getAllByRole("button", { name: /^打开文件/ });
  expect(buttons.map((button) => button.textContent)).toEqual(["定义", "原文", "编码", "javascript"]);
  for (const button of buttons.slice(0, 3)) fireEvent.click(button);
  expect(onOpenFile.mock.calls).toEqual([[doc.id], [literal.id], [doc.id]]);
});

test("a partly successful image tool exposes its failure alongside the published file", async () => {
  render(
    reply([
      {
        type: "tool-generate_images",
        toolCallId: "batch",
        toolMetadata: { agent: { uiKind: "artifact" } },
        state: "output-available",
        input: {},
        output: {
          ok: false,
          status: "partial",
          data: { files: [image.data] },
          error: { code: "incomplete", message: "已发布 1/2 张图片", retryable: false },
        },
      },
      image,
      text("[封面](composition.png)"),
    ]),
  );
  fireEvent.click(screen.getByRole("button", { name: /执行过程/ }));
  const tool = await screen.findByRole("button", { name: /generate_images.*部分成功/ });
  fireEvent.click(tool);
  expect(screen.getByText("已发布 1/2 张图片")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "打开文件 封面" }));
  expect(useChatStore.getState().imagePreview.images).toMatchObject([{ fileId: image.id }]);
});

test("a requested screenshot opens inline while the next browser action is running", async () => {
  const shot = file("/workspace/work/screenshots/settings.png", "b", "image/png");
  const parts: ChatUIMessage["parts"] = [
    image,
    shot,
    { type: "step-start" },
    text("当前画面是 [settings.png](/workspace/work/screenshots/settings.png)，接下来继续检查。"),
    { type: "dynamic-tool", toolName: "browser__click", toolCallId: "click", state: "input-available", input: {} },
  ];
  const { container } = render(reply(parts, { streaming: true, busy: true, workspaceRoot: "/workspace/work" }));
  const link = screen.getByRole("button", { name: "打开文件 settings.png" });
  expect(link.closest("p")?.textContent).toBe("当前画面是 settings.png，接下来继续检查。");
  expect(link.querySelector(".lucide-file-image")).toBeTruthy();
  expect(container.querySelector("a, img")).toBeNull();
  expect(screen.queryByText(/其他图片/)).toBeNull();
  fireEvent.focus(link);
  expect(await screen.findByText(shot.data.workspace_path)).toBeTruthy();
  fireEvent.click(link);
  expect(useChatStore.getState().imagePreview.index).toBe(1);
});

test("a folded browser capture stays in the final reply and accompanies both published and shell reports", () => {
  const shot = file("screenshots/shot.png", "a", "image/png");
  const page = file("reports/results.html", "b", "text/html");
  const onOpenWorkspaceFile = vi.fn();
  const parts: ChatUIMessage["parts"] = [
    { type: "step-start" },
    {
      type: "dynamic-tool",
      toolName: "browser__screenshot",
      toolCallId: "shot",
      input: { review: true },
      state: "output-available",
      output: { ok: true, status: "completed", data: { files: [shot.data] } },
    },
    shot,
    page,
    { type: "step-start" },
    text("完成 [简报](./reports/results.md)"),
  ];
  const { container } = render(
    reply(parts, {
      workspaceRoot: "/project",
      onOpenWorkspaceFile,
      message: { id: "turn", role: "assistant", metadata: { status: "completed" }, parts },
    }),
  );
  expect(screen.getByRole("button", { name: /执行过程/ })).toBeTruthy();
  expect(container.querySelector("img")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /其他图片.*1/ }));
  fireEvent.click(screen.getByRole("button", { name: "打开文件 shot.png" }));
  expect(useChatStore.getState().imagePreview.images).toMatchObject([{ workspacePath: shot.data.workspace_path }]);
  for (const [label, path] of [
    ["简报", "reports/results.md"],
    ["results.html", "reports/results.html"],
  ]) {
    fireEvent.click(screen.getByRole("button", { name: "打开文件 " + label }));
    expect(onOpenWorkspaceFile).toHaveBeenLastCalledWith(path, {
      path,
      images: [expect.objectContaining({ file_id: shot.id, workspace_path: shot.data.workspace_path })],
    });
  }
});
