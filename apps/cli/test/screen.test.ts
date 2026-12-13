import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";

import type { LocalInteractionBinding, LocalSessionSnapshot } from "@repo/local-agent-runtime/bridge";
import { expect, it, vi } from "vitest";

import { stripTerminalSequences, visibleWidth, type NativeClipboard } from "#tui";

import { draftParts } from "../src/composer";
import { Output } from "../src/output";
import { selectModel, settings } from "../src/settings";
import { Terminal } from "../src/terminal";

const snapshot: LocalSessionSnapshot = {
  id: "session",
  title: "",
  workspace: "/tmp/旅行计划",
  providerId: "ark-chat-deepseek-v4-flash",
  reasoningEffort: "medium",
  authorizationMode: "ask-for-approval",
  mode: "local",
  status: "idle",
  turnId: null,
  error: null,
  updatedAt: "",
  historyCursor: null,
  contextUsage: null,
  pluginActivations: [],
  branches: [],
  interactionBindings: [],
  pendingInputs: [],
  messages: [],
};

// Inspect composed frames, not the terminal's accumulated writes (which include overwritten rows).
function display(clipboard?: NativeClipboard) {
  const submit = vi.fn();
  const quit = vi.fn();
  const ui = new Terminal(submit, quit, () => clipboard, false);
  const screen = ui["screen"];
  vi.spyOn(screen, "requestRender").mockImplementation(() => {});
  vi.spyOn(screen.terminal, "write").mockImplementation(() => {});
  vi.spyOn(screen.terminal, "hideCursor").mockImplementation(() => {});
  const respond = vi.fn();
  const output = new Output(false, { terminal: ui, respond });
  ui.onIdle = () => output.present();
  ui.dismiss();
  const read = (width = 80) => {
    const rows = screen.render(width);
    for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
    return rows.map((row) => stripTerminalSequences(row).trimEnd()).join("\n");
  };
  const key = (value: string) => screen["handleTerminalInput"](value);
  return { ui, quit, output, respond, read, key, submit };
}

it("keeps consecutive calls distinct and expands all results across live updates and replay", () => {
  const { output, read, key, submit } = display();
  const toolMetadata = { agent: { uiKind: "terminal" } };
  const command = (toolCallId: string, text: string) => ({
    type: "tool-input-available" as const,
    toolName: "bash",
    toolCallId,
    toolMetadata,
    input: { command: text },
  });
  const done = (toolCallId: string) => ({
    type: "tool-output-available" as const,
    toolCallId,
    output: { ok: true, status: "completed", data: { output: "first\n2\n3\n4\n5\nlast", exit_code: 0 } },
  });
  const chunks = [
    { type: "tool-input-start" as const, toolCallId: "a", toolName: "bash" },
    command("a", "pwd"),
    done("a"),
    { type: "start-step" as const },
    command("b", "git status"),
  ];
  output.attach({ sessionSnapshot: snapshot, segment: { id: "live", nextIndex: chunks.length, chunks } });
  const collapsed = read();
  expect(collapsed.match(/◇  \$/g)).toHaveLength(2);
  expect(collapsed).toContain("git status");
  expect(collapsed).toContain("执行中");
  expect(collapsed).toContain("Ctrl+O");
  expect(collapsed).toContain("pwd");
  expect(collapsed).not.toContain("first");
  key("draft");
  key("\x0f");
  expect(read()).toContain("first");
  expect(read()).toContain("pwd");
  const event = { type: "stream" as const, segmentId: "live", sessionId: snapshot.id };
  output.receive({ ...event, index: chunks.length, chunk: done("b") });
  expect(read().match(/first/g)).toHaveLength(2);
  expect(read()).toContain("已完成");
  expect(read().match(/last/g)).toHaveLength(2);
  expect(read(24)).toContain("draft");
  key("\x0f");
  expect(read()).not.toContain("first");
  expect(read()).toContain("pwd");
  key("\r");
  expect(submit).toHaveBeenCalledExactlyOnceWith("draft");

  const replay = display();
  replay.output.attach({
    sessionSnapshot: {
      ...snapshot,
      messages: [
        {
          id: "saved",
          role: "assistant",
          parts: ["pwd", "git status"].map((text, i) => ({
            type: "tool-bash" as const,
            toolCallId: String(i),
            state: "output-available" as const,
            input: { command: text },
            toolMetadata,
            output: done(String(i)).output,
          })),
        },
      ],
    },
    segment: null,
  });
  expect(replay.read()).toBe(read());
});

it("keeps the permission and effort legible and the composer visible at common split-pane widths", () => {
  const { output, read } = display();
  output.state(snapshot);
  for (const width of [80, 36, 24, 60, 100]) {
    const view = read(width);
    expect(view).toContain("请求批准");
    expect(view).toContain("中等");
    expect(view).toContain("输入消息");
    expect(view).toContain("发送");
    expect(view.slice(view.indexOf("─")).trim().split("\n").length).toBeLessThanOrEqual(7);
  }
  for (const width of [18, 16, 32]) expect(read(width)).toContain("就绪");
});

it("keeps long model names and identifiers available on focus, including after a resize", () => {
  const { ui, read, key } = display();
  const model = "长文写作与创意模型（超长上下文增强版）";
  const id = "test-model-long-12345678";
  const choose = vi.fn();
  selectModel(
    ui,
    ["短名称", model].map((name, i) => ({
      model: name,
      id: i ? id : "base",
      is_default: !i,
      is_enabled: true,
      provider_kind: "chat",
    })),
    undefined,
    choose,
  );
  expect(read(32)).toContain("默认");
  key("\x1b[B");
  for (const width of [36, 80, 24, 100]) {
    const view = read(width).replace(/\s/g, "");
    expect(view).toContain(model);
    expect(view).toContain(id);
  }
  key("\r");
  expect(choose).toHaveBeenCalledExactlyOnceWith(id);
});

it("clears a dismissed full-access warning and returns to the unchanged draft", async () => {
  const { ui, read, key } = display();
  key("保留草稿");
  const apply = vi.fn();
  await settings("/permissions full-access", snapshot, ui, async () => [], apply);
  expect(read()).toContain("项目以外");
  key("\x1b");
  expect(read()).not.toContain("项目以外");
  expect(read()).toContain("保留草稿");
  expect(apply).not.toHaveBeenCalled();
});

const binding: LocalInteractionBinding = {
  sourceSessionId: snapshot.id,
  assistantMessageId: "turn",
  toolCallId: "call",
  interactionId: "request",
  subjectRevision: 1,
  idempotencyKey: "key",
  status: "open",
  request: { kind: "question", prompt: "选择偏好" },
};

const permission: LocalInteractionBinding = {
  ...binding,
  sourceSessionId: "child",
  request: {
    kind: "permission-grant",
    prompt: "文件权限申请",
    options: [
      { id: "accept", label: "Allow" },
      { id: "approve-for-session", label: "Allow for session" },
      { id: "decline", label: "Deny" },
    ],
  },
  approvalOptions: { acceptOptionId: "accept", declineOptionId: "decline" },
};

it("refreshes a rejected selection without replaying the live transcript or resubmitting", () => {
  const { output, key, read, respond } = display();
  const chunks = [
    { type: "text-delta" as const, id: "text", delta: "先检查环境" },
    {
      type: "tool-input-available" as const,
      toolName: "request_permissions",
      toolCallId: "call",
      input: { reason: "查看资料" },
    },
  ];
  const active = { ...snapshot, status: "waiting" as const, turnId: "turn", interactionBindings: [permission] };
  const segment = { id: "live", nextIndex: chunks.length, chunks };
  output.attach({ sessionSnapshot: active, segment });
  output.present();
  key("2");
  key("\r");
  output.reportError("选择提交失败");
  const revised = { ...permission, subjectRevision: 2, idempotencyKey: "new-key" };
  output.refresh({ ...active, interactionBindings: [revised] });
  output.present();
  expect(read().match(/先检查环境/g)).toHaveLength(1);
  expect(read().match(/申请权限/g)).toHaveLength(1);
  expect(read()).toContain("选择提交失败");
  expect(read()).toContain("待授权");
  expect(read()).toContain("文件权限申请");
  expect(respond).toHaveBeenCalledTimes(1);
  key("1");
  key("\r");
  expect(respond).toHaveBeenLastCalledWith(
    expect.objectContaining({ subjectRevision: 2, idempotencyKey: "new-key", value: { optionId: "accept" } }),
  );
  output.receive({
    type: "stream",
    sessionId: snapshot.id,
    segmentId: segment.id,
    index: 2,
    chunk: { type: "tool-output-available", toolCallId: "call", output: { scope: "turn" } },
  });
  expect(read().match(/申请权限/g)).toHaveLength(1);
  expect(read()).toContain("本轮");
});

it.each([
  ["1", "accept", { optionId: "accept" }],
  ["2", "approve-for-session", { optionId: "accept", data: { scope: "session" } }],
  ["3", "decline", { optionId: "decline" }],
] as const)("submits the exact file permission choice %s once on Enter and through /choose", (digit, id, value) => {
  const { output, respond, read, key } = display();
  output.attach({
    sessionSnapshot: { ...snapshot, status: "waiting", turnId: "turn", interactionBindings: [permission] },
    segment: null,
  });
  output.present();
  key("\r");
  expect(respond).not.toHaveBeenCalled();
  key(digit);
  const menu = read();
  key("\r");
  const command = {
    sourceSessionId: "child",
    interactionId: "request",
    subjectRevision: 1,
    idempotencyKey: "key",
    value,
  };
  expect(respond).toHaveBeenCalledExactlyOnceWith(command);
  expect(output.response("/choose request " + id)).toEqual(command);
  expect(menu).toContain("允许本轮");
  expect(menu).toContain("允许本会话");
  expect(read()).not.toContain("文件权限申请");
});

it("preserves the session option ID for ordinary approvals", () => {
  const { output, respond, key } = display();
  const approval: LocalInteractionBinding = {
    ...permission,
    request: { ...permission.request, kind: "approval" },
    approvalOptions: { ...permission.approvalOptions!, sessionOptionId: "approve-for-session" },
  };
  output.attach({
    sessionSnapshot: { ...snapshot, status: "waiting", turnId: "turn", interactionBindings: [approval] },
    segment: null,
  });
  output.present();
  key("\x1b[B");
  key("\x1b[B");
  key("\r");
  expect(respond).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ value: { optionId: "approve-for-session" } }),
  );
});

it("shows the full selected explanation and a way back after deferring a question", () => {
  const { output, respond, read, key } = display();
  const question = "喜欢哪种节奏？";
  const description = "每天只逛一两个地方，留出足够时间休息和拍照。";
  output.attach({
    sessionSnapshot: { ...snapshot, turnId: "turn", status: "waiting", interactionBindings: [binding] },
    segment: {
      id: "segment",
      nextIndex: 1,
      chunks: [
        {
          type: "tool-input-available",
          toolCallId: "call",
          toolName: "ask_user",
          input: { questions: [{ id: "pace", header: "节奏", question, options: [{ label: "慢慢逛", description }] }] },
        },
      ],
    },
  });
  output.present();
  expect(read(36).replace(/\s/g, "")).toContain(description);
  key("\x1b");
  expect(read(36)).toContain("/respond");
  output.present(true);
  expect(read().split(question)).toHaveLength(2);
  key("\x1b[B");
  key("\r");
  expect(read()).toContain(question);
  key("\x1b");
  expect(read()).not.toContain(question);
  expect(respond).not.toHaveBeenCalled();
});

it("closes the whole questionnaire if another client settles it after a custom answer", () => {
  const { ui, output, respond, read, key } = display();
  const questions = ["地点", "时间"].map((question) => ({
    id: question,
    header: "",
    question,
    options: [{ label: "不限", description: "" }],
  }));
  output.attach({
    sessionSnapshot: { ...snapshot, turnId: "turn", status: "waiting", interactionBindings: [binding] },
    segment: {
      id: "segment",
      nextIndex: 1,
      chunks: [
        {
          type: "tool-input-available",
          toolCallId: "call",
          toolName: "ask_user",
          input: { questions },
        },
      ],
    },
  });
  output.present();
  key("2");
  key("\r");
  key("杭州");
  key("\r");
  expect(read()).toContain("2/2");
  output.receive({
    type: "stream",
    sessionId: snapshot.id,
    segmentId: "segment",
    index: 1,
    chunk: { type: "data-interaction-binding", data: { ...binding, status: "settled" } },
  });
  expect(ui.busy).toBe(false);
  expect(read()).not.toContain("2/2");
  expect(respond).not.toHaveBeenCalled();
});

it("edits image drops as single numbered elements and submits only the retained paths in order", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "cli-screen-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const first = join(root, "测试 A.png");
  const last = join(root, "B.JPG");
  await Promise.all([writeFile(first, "a"), writeFile(last, "b")]);
  const { output, read, key, submit } = display();
  output.state(snapshot);
  const drop = (path: string) => key("\x1b[200~" + path + "\x1b[201~");
  key("前");
  drop(first);
  expect(read()).toContain("[Image #1]");
  expect(read()).not.toContain(root);
  key("\x7f");
  expect(read()).not.toContain("[Image");
  key("\x1f");
  expect(read()).toContain("[Image #1]");
  drop(last);
  expect(read(28)).toContain("[Image #2]");
  key("\x1b[D");
  key("\x7f");
  expect(read()).not.toContain("[Image #2]");
  key("\x1b[C");
  key("后");
  key("\r");
  expect(submit).toHaveBeenCalledTimes(1);
  const line = submit.mock.calls[0]![0];
  expect(draftParts(line)).toEqual([
    { type: "text", text: "前 " },
    { type: "file", path: last },
    { type: "text", text: " 后" },
  ]);
  key("\x1b[A");
  expect(read()).toContain("[Image #1]");
  expect(read()).not.toContain(root);
  key("\r");
  expect(submit).toHaveBeenLastCalledWith(line);
  drop("[Image #1]");
  key("\r");
  expect(submit).toHaveBeenLastCalledWith("[Image #1]");
});

it("pastes only on explicit keys, preferring copied files and keeping plain text inert", async () => {
  const clipboard = {
    getFilePaths: vi.fn(async () => ["/tmp/照片 A.jpg"]),
    getImage: vi.fn(async () => null),
    getText: vi.fn(async () => "/exit\n"),
  };
  const { output, key, read, submit } = display(clipboard);
  output.state(snapshot);
  expect(clipboard.getFilePaths).not.toHaveBeenCalled();
  key("\x16");
  await vi.waitFor(() => expect(read()).toContain("[Image #1]"));
  key("\x1b[118;5:2u");
  key("\x1b[118;5:3u");
  await setImmediate();
  expect(clipboard.getFilePaths).toHaveBeenCalledTimes(1);
  expect(clipboard.getImage).not.toHaveBeenCalled();
  key("\x7f");
  clipboard.getFilePaths.mockResolvedValue([]);
  key("\x1b[118;9u");
  await vi.waitFor(() => expect(read()).toContain("/exit"));
  expect(submit).not.toHaveBeenCalled();
});

it("keeps large plain pastes distinct from numbered image elements and preserves an interrupted draft", async () => {
  const clipboard = { getFilePaths: async () => ["/tmp/图片.png"], getImage: vi.fn(), getText: vi.fn() };
  const { ui, output, read, key, submit } = display(clipboard);
  output.state(snapshot);
  const paragraph = "这是一段粘贴的文字。\n".repeat(12);
  key("\x1b[200~" + paragraph + "\x1b[201~");
  key("\x16");
  await vi.waitFor(() => expect(read()).toContain("[Image #1]"));
  expect(read()).toContain("lines]");
  key("\r");
  const line = submit.mock.calls[0]![0];
  expect(line).toContain(paragraph);
  expect(line).not.toContain("[Image");
  ui.restore(line, "请重新选择图片");
  expect(read()).toContain("[Image #1]");
  expect(read()).not.toContain(".png");
  key("\x7f");
  key("\r");
  expect(submit).toHaveBeenLastCalledWith(paragraph.trim());
});

it("keeps excess images editable instead of submitting a broken draft or exposing paths", async () => {
  const files = Array.from({ length: 9 }, (_, i) => "/tmp/编号 " + i + ".png");
  const { output, key, read, submit } = display({
    getFilePaths: async () => files,
    getImage: vi.fn(),
    getText: vi.fn(),
  });
  output.state(snapshot);
  key("\x16");
  await vi.waitFor(() => expect(read()).toContain("最多添加 8 个附件"));
  key("\r");
  expect(submit).not.toHaveBeenCalled();
  expect(read()).toContain("[Image #9]");
  expect(read()).not.toContain(".png");
  key("\x7f");
  expect(read()).not.toContain("最多添加");
  key("\r");
  expect(draftParts(submit.mock.calls[0]![0]).filter((part) => part.type === "file")).toEqual(
    files.slice(0, 8).map((path) => ({ type: "file", path })),
  );
});

it("cannot resurrect a removed image by pasting a literal marker", async () => {
  const { output, key, read, submit } = display({
    getFilePaths: async () => ["/tmp/保密.png"],
    getImage: vi.fn(),
    getText: vi.fn(),
  });
  output.state(snapshot);
  key("\x16");
  await vi.waitFor(() => expect(read()).toContain("[Image #1]"));
  key("\x15");
  expect(read()).not.toContain("[Image");
  key("\x1f");
  expect(read()).toContain("[Image #1]");
  key("\x15");
  key("\x1b[200~说明 [paste #1] [Image #1]\x1b[201~");
  key("\r");
  expect(submit).toHaveBeenCalledExactlyOnceWith("说明 [paste #1] [Image #1]");
});

it("never expands image lookalikes within a plain text paste", async () => {
  const { output, key, read, submit } = display({
    getFilePaths: async () => ["/tmp/示例.png"],
    getImage: vi.fn(),
    getText: vi.fn(),
  });
  output.state(snapshot);
  const content = "说明 [paste #2]\n".repeat(11);
  key("\x1b[200~" + content + "\x1b[201~");
  key("\x16");
  await vi.waitFor(() => expect(read()).toContain("[Image #1]"));
  key("\r");
  expect(submit).toHaveBeenCalledExactlyOnceWith(content + " @/tmp/示例.png");
});

it("does not present a folded text paste as an image", () => {
  const { output, key, read } = display();
  output.state(snapshot);
  key("\x1b[200~" + "长文本\n".repeat(11) + "\x1b[201~");
  key("\x1b[200~标记示例 [paste #1]\x1b[201~");
  expect(read()).toContain("标记示例 [paste #1]");
  expect(read()).not.toContain("[Image");
});

it("keeps pasted PNG bytes private through edits, blocks early submission, and removes them on exit", async ({
  onTestFinished,
}) => {
  const image = Promise.withResolvers<Uint8Array>();
  const clipboard = { getImage: vi.fn(() => image.promise), getText: vi.fn() };
  const { ui, output, key, read, submit } = display(clipboard);
  onTestFinished(ui.close);
  output.state(snapshot);
  key("说明");
  key("\x16");
  key("\r");
  expect(read()).toContain("正在粘贴");
  expect(submit).not.toHaveBeenCalled();
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  image.resolve(bytes);
  await vi.waitFor(() => expect(read()).toContain("[Image #1]"));
  expect(read()).not.toContain(".png");
  expect(clipboard.getText).not.toHaveBeenCalled();
  key("\r");
  expect(submit).toHaveBeenCalledTimes(1);
  const file = draftParts(submit.mock.calls[0]![0]).find((part) => part.type === "file")!;
  expect((await stat(file.path)).mode & 0o777).toBe(0o600);
  expect(await readFile(file.path)).toEqual(bytes);
  ui.close();
  await expect(stat(file.path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("discards clipboard results on a focus change and exposes read failures without losing the draft", async () => {
  const pending = Promise.withResolvers<Uint8Array>();
  const clipboard = { getImage: vi.fn(() => pending.promise), getText: vi.fn() };
  const { ui, output, key, read, submit } = display(clipboard);
  output.state(snapshot);
  key("原来的草稿");
  key("\x16");
  key("\r");
  ui.ask("提问", vi.fn());
  pending.resolve(new Uint8Array([1, 2, 3]));
  await setImmediate();
  expect(read()).not.toContain("[Image");
  key("\x1b");
  expect(read()).toContain("原来的草稿");
  expect(read()).not.toContain("正在粘贴");
  expect(read()).not.toContain("[Image");
  clipboard.getImage.mockRejectedValueOnce(new Error("读取失败"));
  key("\x16");
  await vi.waitFor(() => expect(read()).toContain("读取失败"));
  expect(read()).toContain("原来的草稿");
  expect(submit).not.toHaveBeenCalled();
});

it("displays image labels in mixed history and supplements without exposing private paths", () => {
  const { output, read } = display();
  const file = {
    type: "file" as const,
    filename: "截图-12.png",
    mediaType: "image/png",
    url: "file:///private/image.png",
  };
  const parts = [{ type: "text" as const, text: "请比较" }, file, { type: "text" as const, text: "和" }, file];
  output.attach({
    sessionSnapshot: {
      ...snapshot,
      messages: [
        { id: "first", role: "user", parts },
        { id: "second", role: "assistant", parts: [{ type: "steering-message", id: "third", parts: [file] }] },
      ],
    },
    segment: null,
  });
  expect(read()).toContain("请比较[Image #1]和[Image #2]");
  expect(read()).toContain("补充  [Image #1]");
  expect(read()).not.toContain(".png");
});

it("replaces the pending preview with one delivered supplement and preserves its position on resume", () => {
  const { output, read } = display();
  const parts = [
    { type: "text" as const, text: "看看这份清单" },
    { type: "file" as const, mediaType: "text/plain", filename: "出行 清单.md", url: "file:///notes" },
  ];
  const delivered = { type: "steering-message" as const, id: "second", parts };
  output.start("segment");
  output.state({
    ...snapshot,
    status: "running",
    turnId: "turn",
    pendingInputs: [{ id: delivered.id, turnId: "turn", mode: "follow-up", state: "accepted", text: "看看这份清单" }],
  });
  expect(read()).toContain("看看这份清单");
  output.receive({ type: "stream", sessionId: snapshot.id, segmentId: "segment", index: 0, chunk: delivered });
  expect(read()).not.toContain("待投递");
  expect(read().split("看看这份清单")).toHaveLength(2);
  expect(read()).toContain("出行 清单.md");
  const resumed = display();
  resumed.output.attach({
    sessionSnapshot: {
      ...snapshot,
      messages: [
        {
          id: "turn",
          role: "assistant",
          parts: [{ type: "text", text: "出发前" }, delivered, { type: "text", text: " 新的安排" }],
        },
      ],
    },
    segment: null,
  });
  expect(resumed.read()).toMatch(/出发前[\s\S]*看看这份清单.*出行 清单.md[\s\S]*新的安排/);
  expect(resumed.read().match(/● Baymax/g)).toHaveLength(2);
});

it("pages by visible rows, filters names with IDs and maps a result to its original provider", () => {
  const { ui, key, read } = display();
  const choose = vi.fn();
  Object.defineProperty(ui["screen"].terminal, "rows", { value: 9 });
  selectModel(
    ui,
    Array.from({ length: 15 }, (_, i) => ({
      model: "模型 " + (i + 1),
      id: "ark-" + (i + 1),
      is_default: false,
      is_enabled: true,
      provider_kind: "chat",
    })),
    "ark-1",
    choose,
  );
  expect(read()).toContain("✓ 模型 1");
  key("\x1b[6~");
  expect(read()).toContain("4/15");
  key("ark 模型 12");
  expect(read()).toContain("ark-12");
  expect(read()).not.toContain("ark-11");
  key("\r");
  expect(choose).toHaveBeenCalledExactlyOnceWith("ark-12");
});

it("protects a draft from Ctrl+D, clears on Ctrl+C and exits only on a second press", () => {
  const { quit, key, read } = display();
  key("hello");
  key("\x01");
  key("\x04");
  expect(read()).toContain("ello");
  expect(quit).not.toHaveBeenCalled();
  key("\x03");
  expect(read()).not.toContain("ello");
  key("\x03");
  expect(quit).toHaveBeenCalledTimes(1);
});

it("uses host usage and copies only assistant source, keeping reasoning collapsed", async () => {
  const setText = vi.fn();
  const { ui, output, key, read } = display({ getImage: async () => null, getText: async () => null, setText });
  output.attach({
    sessionSnapshot: {
      ...snapshot,
      contextUsage: {
        usedTokens: 42,
        contextWindow: 100,
        autoCompactAt: 80,
        estimated: true,
        compacted: false,
        categories: [{ id: "tools", tokens: 10 }],
      },
    },
    segment: {
      id: "reply",
      nextIndex: 3,
      chunks: [
        { type: "reasoning-delta", id: "r", delta: "公开思考" },
        { type: "text-delta", id: "t", delta: "**答案**" },
        { type: "text-end", id: "t" },
      ],
    },
  });
  expect(read()).not.toContain("公开思考");
  key("\x14");
  expect(read()).toContain("公开思考");
  key("\x18");
  await setImmediate();
  expect(setText).toHaveBeenCalledExactlyOnceWith("**答案**");
  expect(read()).toContain("约 42%");
  ui.command("/context");
  expect(read()).toContain("自动压缩阈值 80");
  expect(read()).toContain("工具定义  10");
});

it("continues a live Turn clock through a question and replaces it with the recorded duration", () => {
  vi.useFakeTimers();
  const { ui, output, read, key } = display();
  const screen = ui["screen"];
  vi.spyOn(screen.terminal, "setProgress").mockImplementation(() => {});
  vi.spyOn(screen.terminal, "setProgramStatus").mockImplementation(() => {});
  vi.spyOn(screen, "stop").mockImplementation(() => {});
  ui["started"] = true;
  try {
    const startedAt = new Date(Date.now() - 65000).toISOString();
    const running = { ...snapshot, status: "running" as const, turnId: "turn" };
    const chunks = [{ type: "start" as const, messageId: "turn", messageMetadata: { startedAt, status: "streaming" } }];
    output.attach({ sessionSnapshot: running, segment: { id: "live", nextIndex: 1, chunks } });
    expect(read(36)).toContain("运行中 1:05");
    vi.advanceTimersByTime(1000);
    const event = { type: "stream" as const, sessionId: snapshot.id, segmentId: "live" };
    output.receive({ ...event, index: 1, chunk: { type: "start-step" } });
    expect(read(36)).toContain("运行中 1:06");
    output.state({ ...running, status: "waiting" });
    output.receive({ ...event, index: 2, chunk: { type: "data-interaction-binding", data: permission } });
    output.present();
    vi.advanceTimersByTime(2000);
    expect(read()).toContain("1:08");
    key("\x1b");
    expect(read(36)).toContain("等待处理 1:08");
    output.state(running);
    expect(read(36)).toContain("运行中 1:08");
    output.receive({
      ...event,
      index: 3,
      chunk: { type: "finish", messageMetadata: { durationMs: 84000, status: "completed" } },
    });
    output.state(snapshot);
    vi.advanceTimersByTime(3000);
    expect(read()).toContain("用时 1 分 24 秒");
    expect(read()).not.toContain("1:08");
    expect(vi.getTimerCount()).toBe(0);
    output.attach({
      sessionSnapshot: { ...running, status: "waiting" },
      segment: { id: "next", nextIndex: 1, chunks },
    });
    expect(read(36)).toContain("等待处理 1:11");
  } finally {
    ui.leaveSession();
    const timers = vi.getTimerCount();
    vi.useRealTimers();
    expect(timers).toBe(0);
  }
});

it.each(["failed", "cancelled"])("retains recorded duration on %s even with no assistant text", (status) => {
  const { output, read } = display();
  const metadata = { status, durationMs: 7000 };
  output.attach({
    sessionSnapshot: { ...snapshot, messages: [{ id: "turn", role: "assistant", metadata, parts: [] }] },
    segment: null,
  });
  expect(read().match(/用时 7 秒/g)).toHaveLength(1);
  expect(read()).not.toContain("执行过程");
});

it("reports state transitions without user content and stops the spinner and progress on exit", () => {
  const { ui, read } = display();
  const terminal = ui["screen"].terminal;
  const progress = vi.spyOn(terminal, "setProgress").mockImplementation(() => {});
  const status = vi.spyOn(terminal, "setProgramStatus").mockImplementation(() => {});
  vi.spyOn(ui["screen"], "stop").mockImplementation(() => {});
  ui["started"] = true;
  try {
    ui.update({ ...snapshot, status: "running" });
    ui.update({ ...snapshot, status: "running" });
    expect(read(36)).toMatch(/── .*运行中/);
    ui.update({ ...snapshot, status: "waiting" });
    expect(read(36)).toMatch(/── .*等待处理/);
    ui.update({ ...snapshot, status: "running" });
  } finally {
    ui["snapshot"] = undefined;
    ui.close();
  }
  expect(progress.mock.calls.flat()).toEqual([true, false, true, false]);
  expect(status.mock.calls.map(([x]) => x)).toEqual(
    ["working", "blocked", "working", "clear"].map((state) => ({ app: "baymax", state })),
  );
});

it("folds the completed turn once across steps and keeps the result and its files on screen", () => {
  const { ui, output, read, key } = display();
  const metadata = { status: "completed", durationMs: 65_000 };
  const file = {
    type: "data-file" as const,
    id: "a".repeat(32),
    data: {
      file_id: "a".repeat(32),
      filename: "路线.md",
      workspace_path: "旅行/路线.md",
      title: "路线",
      media_type: "text/markdown",
      updated: false,
      etag: '"' + "a".repeat(32) + '"',
    },
  };
  const user = { id: "question", role: "user" as const, parts: [{ type: "text" as const, text: "整理出行清单" }] };
  const command = { toolName: "bash", toolCallId: "a", input: { command: "pwd" } };
  const result = { ok: true, status: "completed", data: { exit_code: 0, output: "当前目录" } };
  const chunks = [
    { type: "text-delta" as const, id: "intro", delta: "先查看目录" },
    { type: "text-end" as const, id: "intro" },
    { type: "tool-input-available" as const, ...command },
    { type: "tool-output-available" as const, toolCallId: "a", output: result },
    file,
    { type: "start-step" as const },
    { type: "text-delta" as const, id: "notes", delta: "下一步生成清单" },
    { type: "text-end" as const, id: "notes" },
    { type: "start-step" as const },
    { type: "text-delta" as const, id: "reply", delta: "清单已完成" },
    { type: "text-end" as const, id: "reply" },
  ];
  output.attach({
    sessionSnapshot: { ...snapshot, messages: [user] },
    segment: { id: "live", nextIndex: chunks.length, chunks },
  });
  expect(read()).toContain("先查看目录");
  expect(read()).toContain("pwd");
  expect(read()).not.toContain("执行过程");
  output.receive({
    type: "stream",
    sessionId: snapshot.id,
    segmentId: "live",
    index: chunks.length,
    chunk: { type: "finish", messageMetadata: metadata },
  });
  const folded = read();
  expect(folded.match(/执行过程/g)).toHaveLength(1);
  expect(folded).toContain("用时 1 分 5 秒");
  expect(folded).toContain("Ctrl+O");
  expect(folded).toContain("整理出行清单");
  expect(folded).toContain("清单已完成");
  expect(folded).toContain("路线.md");
  expect(folded).not.toMatch(/查看目录|pwd|下一步/);
  expect(ui.transcript.lastReply).toBe("清单已完成");
  key("\x0f");
  expect(read()).toContain("pwd");
  expect(read()).toContain("先查看目录");
  expect(read()).toContain("下一步生成清单");
  expect(read().match(/路线.md/g)).toHaveLength(1);
  key("\x0f");
  expect(read(24)).not.toContain("pwd");
  expect(read()).toBe(folded);

  const replay = display();
  replay.output.attach({
    sessionSnapshot: {
      ...snapshot,
      messages: [
        user,
        {
          id: "reply",
          role: "assistant",
          metadata,
          parts: [
            { type: "text", text: "先查看目录" },
            { type: "dynamic-tool", ...command, state: "output-available", output: result },
            file,
            { type: "step-start" },
            { type: "text", text: "下一步生成清单" },
            { type: "step-start" },
            { type: "text", text: "清单已完成" },
          ],
        },
      ],
    },
    segment: null,
  });
  expect(replay.read()).toBe(folded);
  replay.key("\x0f");
  expect(replay.read()).toContain("pwd");
});
