import { setImmediate } from "node:timers/promises";

import { expect, it, vi, type TestContext } from "vitest";

import { stripTerminalSequences, TuiAltScreen, visibleWidth } from "#tui";

import { renderDiff } from "../src/diff";
import { filterAndSortSessions } from "../src/session-search";
import { SessionSelector, type SessionMenu } from "../src/session-selector";
import { Terminal } from "../src/terminal";
import { Transcript } from "../src/transcript";

const items = [
  { id: "first", title: "", workspace: "/tmp/alpha beta", updatedAt: "2026-03-01", allMessagesText: "" },
  { id: "second", title: "Alpha beta", workspace: "/tmp/项目", updatedAt: "2026-02-01", allMessagesText: "" },
];

function fullscreenDisplay(onTestFinished: TestContext["onTestFinished"], rows = 16) {
  const setText = vi.fn();
  const ui = new Terminal(vi.fn(), vi.fn(), () => ({ getImage: async () => null, getText: async () => null, setText }));
  const screen = ui["screen"];
  if (!(screen instanceof TuiAltScreen)) throw new Error("Expected fullscreen layout");
  vi.spyOn(screen.terminal, "columns", "get").mockReturnValue(60);
  vi.spyOn(screen.terminal, "rows", "get").mockReturnValue(rows);
  vi.spyOn(screen.terminal, "write").mockImplementation(() => {});
  vi.spyOn(screen.terminal, "hideCursor").mockImplementation(() => {});
  vi.spyOn(screen.terminal, "showCursor").mockImplementation(() => {});
  vi.spyOn(screen.terminal, "start").mockImplementation(() => {});
  vi.spyOn(screen.terminal, "stop").mockImplementation(() => {});
  screen.start();
  onTestFinished(() => screen.stop());
  ui.dismiss();
  const key = (data: string) => {
    screen["handleTerminalInput"](data);
    screen.renderNow();
    return screen.getScreenLines().map((line) => stripTerminalSequences(line).trimEnd());
  };
  return { ui, screen, key, setText };
}

it("the default screen clicks only the selected turn and Ctrl+O toggles all", ({ onTestFinished }) => {
  const { ui, key } = fullscreenDisplay(onTestFinished, 40);
  for (const id of ["甲", "乙"]) {
    ui.transcript.user("问题" + id);
    ui.transcript.history({
      id,
      role: "assistant",
      metadata: { status: "completed" },
      parts: [{ type: "text", text: "过程" + id }, { type: "step-start" }, { type: "text", text: "结果" + id }],
    });
  }
  const frame = key("draft");
  const click = (row: number, column = 3) => {
    key("\x1b[<0;" + column + ";" + (row + 1) + "M");
    return key("\x1b[<0;" + column + ";" + (row + 1) + "m").join("\n");
  };
  const second = frame.findLastIndex((line) => line.includes("执行过程"));
  expect(second).toBeGreaterThan(0);
  const opened = click(second, 60);
  expect(opened).toContain("过程乙");
  expect(opened).not.toContain("过程甲");
  expect(opened).toContain("draft");
  expect(click(second, 1)).not.toContain("过程乙");
  expect(click(frame.findIndex((line) => line.includes("结果甲")))).not.toContain("过程甲");
  expect(key("\x1b[48;5u").join("")).not.toContain("过程甲");
  const all = key("\x0f").join("");
  expect(all).toContain("过程甲");
  expect(all).toContain("过程乙");
  expect(key("\x0f").join("")).not.toContain("过程乙");
  expect(key("0").join("")).toContain("draft0");
});

it("clicks one tool result independently of its turn and sibling", ({ onTestFinished }) => {
  const { ui, key } = fullscreenDisplay(onTestFinished, 40);
  ui.transcript.history({
    id: "tools",
    role: "assistant",
    metadata: { status: "completed" },
    parts: ["A", "B"].map((id) => ({
      type: "tool-bash" as const,
      toolCallId: id,
      state: "output-available" as const,
      input: { command: "cat " + id },
      output: {
        status: "completed",
        data: { exit_code: 0, output: "head-" + id + "\n2\n3\n4\n5\n6\n7\n8\nlast-" + id },
      },
    })),
  });
  let frame = key("draft");
  const click = (label: string) => {
    const y = frame.findIndex((line) => line.includes(label)) + 1;
    expect(y).toBeGreaterThan(0);
    key("\x1b[<0;60;" + y + "M");
    frame = key("\x1b[<0;60;" + y + "m");
    return frame.join("\n");
  };
  expect(click("执行过程")).not.toContain("head-A");
  expect(click("last-A")).toContain("head-A");
  expect(frame.join("")).not.toContain("head-B");
  expect(click("last-A")).not.toContain("head-A");
  expect(key("\x0f").join("")).toContain("head-B");
  expect(key("\x0f").join("")).not.toContain("last-A");
});

it("keeps the clicked heading in place when a long process expands above the dock", ({ onTestFinished }) => {
  const { ui, screen, key } = fullscreenDisplay(onTestFinished);
  ui.transcript.user("问题");
  ui.transcript.history({
    id: "long",
    role: "assistant",
    metadata: { status: "completed" },
    parts: [{ type: "text", text: "工具详情\n".repeat(50) }, { type: "step-start" }, { type: "text", text: "完成" }],
  });
  const row = key("draft").findIndex((line) => line.includes("执行过程"));
  const click = () => {
    key("\x1b[<0;2;" + (row + 1) + "M");
    return key("\x1b[<0;2;" + (row + 1) + "m");
  };
  expect(click()[row]).toContain("点击收起");
  expect(screen.isFollowingOutput).toBe(false);
  expect(click()[row]).toContain("点击展开");
  expect(screen.isFollowingOutput).toBe(true);
});

it("pages and jumps between messages without moving the draft, and copies only the selected text", async ({
  onTestFinished,
}) => {
  const { ui, screen, key, setText } = fullscreenDisplay(onTestFinished);
  for (let i = 0; i < 10; i++) {
    ui.transcript.user("question " + i);
    ui.transcript.history({ id: String(i), role: "assistant", parts: [{ type: "text", text: "answer " + i }] });
  }
  const end = key("draft");
  expect(end.some((line) => line.includes("draft"))).toBe(true);
  const bottom = screen.viewportTop;
  expect(bottom).toBeGreaterThan(0);
  const page = key("\x1b[5~");
  expect(screen.viewportTop).toBeLessThan(bottom);
  expect(page.findIndex((line) => line.includes("draft"))).toBe(end.findIndex((line) => line.includes("draft")));
  const previous = key("\x1b[1;6A");
  expect(previous[0]).toMatch(/question|Baymax/);
  const earlier = key("\x1b[1;6A");
  expect(earlier[0]).not.toBe(previous[0]);
  expect(key("\x1b[1;6B")[0]).toBe(previous[0]);
  key("\x1b[1;5H");
  key("\x1b[<0;1;1M");
  key("\x1b[<32;6;1M");
  key("\x1b[<0;6;1m");
  expect(setText).not.toHaveBeenCalled();
  key("\x18");
  await setImmediate();
  expect(setText).toHaveBeenCalledExactlyOnceWith("Baymax");
  key("\x1b[1;5F");
  expect(screen.isFollowingOutput).toBe(true);
});
function menu(get: SessionMenu["get"], query = "") {
  const choose = vi.fn(),
    refresh = vi.fn(),
    cancel = vi.fn();
  const view = new SessionSelector({ items, get, choose, cancel, query }, () => 14, refresh);
  const screen = () => stripTerminalSequences(view.render(48).join("\n"));
  return { view, choose, refresh, cancel, screen };
}
it("ranks a title above a path and keeps recent order on demand", () => {
  const ids = (query: string, sort: "recent" | "relevance" = "relevance") =>
    filterAndSortSessions(items, query, sort).map((row) => row.id);
  expect(ids('"alpha   beta"')).toEqual(["second", "first"]);
  expect(ids("alpha", "recent")).toEqual(["first", "second"]);
  expect(ids("re:^alpha")).toEqual(["second"]);
  const { view, screen, choose } = menu(vi.fn(), "re:[");
  expect(screen()).toContain("正则表达式无效");
  view.handleInput("\r");
  expect(choose).not.toHaveBeenCalled();
});
it("ignores late previews and stops reading when the selector closes", async () => {
  const wait = Promise.withResolvers<{ messages: [] }>();
  const get = vi.fn(() => wait.promise);
  const { view, refresh, cancel } = menu(get);
  expect(get).not.toHaveBeenCalled();
  view.handleInput("\t");
  view.handleInput("\x1b");
  view.handleInput("\x06");
  expect(get).toHaveBeenCalledTimes(1);
  view.handleInput("\x1b");
  expect(cancel).toHaveBeenCalledOnce();
  view.dispose();
  refresh.mockClear();
  wait.resolve({ messages: [] });
  await setImmediate();
  expect(refresh).not.toHaveBeenCalled();
  expect(get).toHaveBeenCalledTimes(1);
});
it("keeps the list usable when a preview fails and permits a fresh read", async () => {
  const get = vi
    .fn<SessionMenu["get"]>()
    .mockRejectedValueOnce(new Error())
    .mockResolvedValue({
      messages: [{ role: "user", id: "m", parts: [{ type: "text", text: "旅行计划".repeat(20) }] }],
    });
  const { view, screen, choose } = menu(get);
  view.handleInput("\t");
  await setImmediate();
  expect(screen()).toContain("会话读取失败");
  view.handleInput("\t");
  view.handleInput("\x0e");
  view.handleInput("\t");
  await setImmediate();
  expect(screen()).toContain("旅行计划");
  expect(view.render(16).every((line) => visibleWidth(line) <= 16)).toBe(true);
  view.handleInput("\r");
  expect(choose).toHaveBeenCalledWith("second");
});
it("preserves indentation and whitespace in changed lines", () => {
  const patch = "*** Update File: a.ts\n-  const a = 1;\n+  const b  = 2;\n-  a\n-  b\n+  c";
  expect(stripTerminalSequences(renderDiff(patch))).toBe(patch);
});

it("toggles public reasoning independently of completed tool logs", () => {
  const transcript = new Transcript(() => {});
  transcript.history({
    id: "answer",
    role: "assistant",
    metadata: { status: "completed" },
    parts: [
      { type: "reasoning", text: "公开思考" },
      {
        type: "dynamic-tool",
        toolName: "bash",
        toolCallId: "call",
        input: { command: "pwd" },
        state: "output-available",
        output: "command output",
      },
      { type: "text", text: "最终结果" },
    ],
  });
  const read = () => stripTerminalSequences(transcript.render(60).join("\n"));
  expect(read()).not.toContain("公开思考");
  transcript.toggleThinking();
  expect(read()).toContain("公开思考");
  expect(read()).not.toContain("pwd");
  transcript.toggleTools();
  expect(read().match(/公开思考/g)).toHaveLength(1);
  expect(read()).toContain("pwd");
});
