import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";

import { beforeEach, expect, it, vi, type TestContext } from "vitest";

import { setKeybindings, stripTerminalSequences, TuiAltScreen, visibleWidth } from "#tui";

import { KeybindingsManager } from "../src/core/keybindings.ts";
import { renderDiff } from "../src/modes/interactive/components/diff.ts";
import { filterAndSortSessions } from "../src/modes/interactive/components/session-selector-search.ts";
import { SessionSelectorComponent, type SessionMenu } from "../src/modes/interactive/components/session-selector.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { colorEnabled, setTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { Transcript } from "../src/modes/interactive/transcript.ts";

beforeEach(() => {
  vi.stubEnv("COMER_HOME", join(tmpdir(), "comer-ui-" + crypto.randomUUID()));
  return () => vi.unstubAllEnvs();
});

const items = [
  { id: "first", title: "", workspace: "/tmp/alpha beta", updatedAt: "2026-03-01", allMessagesText: "" },
  { id: "second", title: "Alpha beta", workspace: "/tmp/项目", updatedAt: "2026-02-01", allMessagesText: "" },
];

function fullscreenDisplay(onTestFinished: TestContext["onTestFinished"], rows = 16) {
  const setText = vi.fn();
  const ui = new InteractiveMode(vi.fn(), vi.fn(), () => ({
    getImage: async () => null,
    getText: async () => null,
    setText,
  }));
  const screen = ui["renderer"];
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

it("uses the row above the editor for scrollback whenever notices are absent", ({ onTestFinished }) => {
  const { ui, key } = fullscreenDisplay(onTestFinished, 24);
  ui["newChat"] = true;
  ui.chatContainer.user("文稿内容\n\n".repeat(40));
  key("draft");
  const page = key("\x1b[5~");
  expect(page.at(-5)).toContain("Jump to latest message");
  expect(page.at(-4)).toMatch(/^─/);
  expect(page.at(-3)).toContain("> draft");
  expect(page.at(-1)).toContain("Context 0% used");

  ui.onChunk({ type: "data-context-compaction", transient: true, data: { state: "started", phase: "step" } });
  const retry = (state: string) =>
    ui.onChunk({
      type: "data-model-retry",
      transient: true,
      data: { state, attempt: 1, maxAttempts: 5, reason: "timeout" },
    });
  retry("retrying");
  expect(key("\x1b[5~").at(-5)).toContain("Compacting context");
  retry("recovered");
  const restored = key("\x1b[5~");
  expect(restored.at(-5)).toContain("Jump to latest message");
  expect(restored.slice(-4)).toEqual(page.slice(-4));
});

it("keeps the welcome in the scrollable document after paste and leaves the editor docked", ({ onTestFinished }) => {
  const { ui, screen, key } = fullscreenDisplay(onTestFinished, 24);
  vi.stubEnv("TERM_PROGRAM", "test");
  ui.showWelcome();
  screen.renderNow();
  const first = screen.getScreenLines().map(stripTerminalSequences).join("\n");
  if (colorEnabled) expect(first).toContain("comer v");
  expect(first).toContain(">");
  const text = key("\x1b[200~first draft\x1b[201~").join("\n");
  expect(text).toContain("> first draft");
  if (colorEnabled) expect(text).toContain("comer v");
  for (let i = 0; i < 12; i++) ui.onUser([{ type: "text", text: "question " + i }]);
  const bottom = key("\x1b[1;5F").join("\n");
  expect(bottom).not.toContain("comer v");
  expect(bottom).toContain("question 11");
  const top = key("\x1b[1;5H").join("\n");
  if (colorEnabled) expect(top.match(/comer v/g)).toHaveLength(1);
  expect(top).toContain("> first draft");
});

it("the default screen clicks only the selected turn and Ctrl+O toggles all", ({ onTestFinished }) => {
  const { ui, key } = fullscreenDisplay(onTestFinished, 40);
  for (const id of ["甲", "乙"]) {
    ui.chatContainer.user("问题" + id);
    ui.chatContainer.history({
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
  const second = frame.findLastIndex((line) => line.includes("Steps"));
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

function turnList(onTestFinished: TestContext["onTestFinished"], rows = 36) {
  const frame = fullscreenDisplay(onTestFinished, rows);
  for (const id of ["first", "last"]) {
    frame.ui.chatContainer.user("query " + id);
    frame.ui.chatContainer.history({
      id,
      role: "assistant",
      metadata: { status: "completed" },
      parts: [
        { type: "text", text: ("detail " + id + "\n").repeat(35) },
        { type: "step-start" },
        { type: "text", text: "reply " + id },
      ],
    });
  }
  return frame;
}

it("captures a left press on the folded header across motion reports and buttonless releases", ({ onTestFinished }) => {
  const { key, setText } = turnList(onTestFinished);
  const y = key("draft").findIndex((line) => line.includes("Click to expand")) + 1;
  key(`\x1b[<0;17;${y}M`);
  key(`\x1b[<32;17;${y}M`);
  const opened = key(`\x1b[<3;17;${y}m`);
  expect(opened.join("\n")).toContain("detail first");
  expect(opened.join("\n")).toContain("draft");
  expect(setText).not.toHaveBeenCalled();
  key(`\x1b[<0;17;${y}M`);
  key(`\x1b[<32;24;${y + 1}M`);
  expect(key(`\x1b[<0;24;${y + 1}m`).join("")).toContain("detail first");
});

it("highlights only the pointer's disclosure row and clears it on the body and input dock", ({ onTestFinished }) => {
  const { key, screen } = turnList(onTestFinished);
  const text = key("draft");
  const y = text.findIndex((line) => line.includes("Click to expand")) + 1;
  const other = text.findLastIndex((line) => line.includes("Click to expand")) + 1;
  const move = (row: number) => {
    key(`\x1b[<35;23;${row}M`);
    return screen.getScreenLines().map((line) => /\x1b\[(?:48;|7m)/.test(line));
  };
  expect(y).toBeGreaterThan(0);
  expect(other).toBeGreaterThan(y);
  const inverse = vi.spyOn(theme, "inverse");
  onTestFinished(() => {
    inverse.mockRestore();
  });
  expect(move(y)[y - 1]).toBe(colorEnabled);
  expect(inverse).toHaveBeenCalledWith(expect.stringContaining("Click to expand"));
  expect(move(other)[y - 1]).toBe(false);
  expect(move(other)[other - 1]).toBe(colorEnabled);
  expect(move(other + 2)[other - 1]).toBe(false);
  expect(move(other)[other - 1]).toBe(colorEnabled);
  expect(move(text.findIndex((line) => line.includes("draft")) + 1)[other - 1]).toBe(false);
});

it("drops the themed hover background when the header moves away from the pointer", ({ onTestFinished }) => {
  const { key, screen } = turnList(onTestFinished, 15);
  setTheme("dark");
  onTestFinished(() => {
    setTheme("system");
  });
  screen.invalidate();
  const y = key("draft").findLastIndex((line) => line.includes("Click to expand")) + 1;
  const background = () =>
    screen
      .getScreenLines()
      .findLast((line) => line.includes("Steps"))
      ?.includes(theme.getBgAnsi("selectedBg"));
  key(`\x1b[<35;45;${y}M`);
  expect(background()).toBe(colorEnabled);
  key(`\x1b[<0;45;${y}M`);
  const expanded = key(`\x1b[<0;45;${y}m`);
  const next = expanded.findIndex((line) => line.includes("Click to collapse")) + 1;
  expect(next).toBeGreaterThan(0);
  expect(next).toBeLessThan(y);
  screen.renderNow();
  expect(background()).toBe(false);
  key(`\x1b[<35;45;${next}M`);
  expect(background()).toBe(colorEnabled);
  key(`\x1b[<64;45;${next}M`);
  screen.renderNow();
  expect(background()).toBe(false);
});

it("reveals the process when a long transcript puts a folded heading just above the dock", ({ onTestFinished }) => {
  const { key } = turnList(onTestFinished, 15);
  const y = key("draft").findLastIndex((line) => line.includes("Click to expand")) + 1;
  expect(y).toBeGreaterThan(0);
  key(`\x1b[<0;11;${y}M`);
  const open = key(`\x1b[<0;11;${y}m`);
  expect(open.join("")).toContain("Click to collapse");
  expect(open.join("")).toContain("detail last");
  const next = open.findIndex((line) => line.includes("Click to collapse")) + 1;
  key(`\x1b[<0;11;${next}M`);
  expect(key(`\x1b[<0;11;${next}m`).join("")).toContain("reply last");
});
it("clicks one tool result independently of its turn and sibling", ({ onTestFinished }) => {
  const { ui, key } = fullscreenDisplay(onTestFinished, 40);
  ui.chatContainer.history({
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
    key("\x1b[<0;6;" + y + "M");
    frame = key("\x1b[<0;6;" + y + "m");
    return frame.join("\n");
  };
  expect(click("Steps")).not.toContain("head-A");
  expect(click("last-A")).toContain("head-A");
  expect(frame.join("")).not.toContain("head-B");
  expect(click("last-A")).not.toContain("head-A");
  expect(key("\x0f").join("")).toContain("head-B");
  expect(key("\x0f").join("")).not.toContain("last-A");
});

it("keeps the clicked heading in place when a long process expands above the dock", ({ onTestFinished }) => {
  const { ui, screen, key } = fullscreenDisplay(onTestFinished, 22);
  ui.chatContainer.user("问题");
  ui.chatContainer.history({
    id: "long",
    role: "assistant",
    metadata: { status: "completed" },
    parts: [{ type: "text", text: "工具详情\n".repeat(50) }, { type: "step-start" }, { type: "text", text: "完成" }],
  });
  const row = key("draft").findIndex((line) => line.includes("Steps"));
  const click = () => {
    key("\x1b[<0;2;" + (row + 1) + "M");
    return key("\x1b[<0;2;" + (row + 1) + "m");
  };
  expect(click()[row]).toContain("Click to collapse");
  expect(screen.isFollowingOutput).toBe(false);
  expect(click()[row]).toContain("Click to expand");
  expect(screen.isFollowingOutput).toBe(true);
});

it("pages and jumps between messages without moving the draft, and copies only the selected text", async ({
  onTestFinished,
}) => {
  const { ui, screen, key, setText } = fullscreenDisplay(onTestFinished);
  for (let i = 0; i < 10; i++) {
    ui.chatContainer.user("question " + i);
    ui.chatContainer.history({ id: String(i), role: "assistant", parts: [{ type: "text", text: "answer " + i }] });
  }
  const end = key("draft");
  expect(end.some((line) => line.includes("draft"))).toBe(true);
  const bottom = screen.viewportTop;
  expect(bottom).toBeGreaterThan(0);
  const page = key("\x1b[5~");
  expect(screen.viewportTop).toBeLessThan(bottom);
  expect(page.findIndex((line) => line.includes("draft"))).toBe(end.findIndex((line) => line.includes("draft")));
  const previous = key("\x1b[1;6A");
  const firstMessage = (rows: readonly string[]) =>
    rows
      .slice(0, 3)
      .join("")
      .match(/(?:question|answer) \d+/)?.[0];
  expect(firstMessage(previous)).toBeDefined();
  const earlier = key("\x1b[1;6A");
  expect(firstMessage(earlier)).toBeDefined();
  expect(firstMessage(earlier)).not.toBe(firstMessage(previous));
  expect(firstMessage(key("\x1b[1;6B"))).toBe(firstMessage(previous));
  const home = key("\x1b[1;5H");
  const y = home.findIndex((row) => row.includes("Comer")) + 1;
  expect(y).toBeGreaterThan(0);
  key(`\x1b[<0;2;${y}M`);
  key(`\x1b[<32;6;${y}M`);
  key(`\x1b[<0;6;${y}m`);
  await setImmediate();
  expect(setText).toHaveBeenCalledExactlyOnceWith("Comer");
  key("\x1b[1;5F");
  expect(screen.isFollowingOutput).toBe(true);
});
function menu(get: SessionMenu["get"], query = "", current?: string) {
  setKeybindings(new KeybindingsManager());
  const choose = vi.fn(),
    refresh = vi.fn(),
    cancel = vi.fn();
  const remove = vi.fn<SessionMenu["remove"]>();
  const view = new SessionSelectorComponent({ items, get, choose, cancel, query, current, remove }, "/other", refresh);
  const screen = () => stripTerminalSequences(view.render(48).join("\n"));
  return { view, choose, refresh, cancel, screen, remove };
}
it("confirms only the selected session and keeps a failed removal available", async () => {
  const { view, screen, remove, choose, cancel } = menu(async () => ({ messages: [] }), "", "first");
  view.handleInput("\x04");
  expect(screen()).toContain("Cannot delete");
  view.handleInput("\x1b[B");
  view.handleInput("\x04");
  expect(screen()).toContain("Delete session?");
  view.handleInput("\x1b");
  expect(cancel).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  remove.mockRejectedValueOnce(new Error("still active"));
  view.handleInput("\x04");
  view.handleInput("\r");
  await setImmediate();
  expect(screen()).toContain("still active");
  expect(screen()).toContain("Alpha beta");
  const pending = Promise.withResolvers<void>();
  remove.mockReturnValueOnce(pending.promise);
  view.handleInput("\x04");
  view.handleInput("\r");
  view.handleInput("\x04");
  view.handleInput("\r");
  expect(remove.mock.calls).toEqual([["second"], ["second"]]);
  expect(choose).not.toHaveBeenCalled();
  pending.resolve();
  await setImmediate();
  expect(screen()).not.toContain("Alpha beta");
  expect(screen()).toContain("Session deleted");
  view.dispose();
});
it("ignores a late delete result after the picker closes", async () => {
  const { view, refresh, remove } = menu(async () => ({ messages: [] }));
  const pending = Promise.withResolvers<void>();
  remove.mockReturnValueOnce(pending.promise);
  view.handleInput("\x1b[127;5u");
  expect(remove).not.toHaveBeenCalled();
  view.handleInput("\r");
  expect(remove).toHaveBeenCalledExactlyOnceWith("first");
  view.dispose();
  refresh.mockClear();
  pending.resolve();
  await setImmediate();
  expect(refresh).not.toHaveBeenCalled();
});
it("ranks a title above a path and keeps recent order on demand", () => {
  const ids = (query: string, sort: "recent" | "relevance" = "relevance") =>
    filterAndSortSessions(items, query, sort).map((row) => row.id);
  expect(ids('"alpha   beta"')).toEqual(["second", "first"]);
  expect(ids("alpha", "recent")).toEqual(["first", "second"]);
  expect(ids("re:^alpha")).toEqual(["second"]);
  const { view, screen, choose } = menu(async () => ({ messages: [] }), "re:[");
  expect(screen()).toContain("No sessions found");
  view.handleInput("\r");
  expect(choose).not.toHaveBeenCalled();
});
it("ignores late search results and stops reading when the selector closes", async () => {
  const wait = Promise.withResolvers<{ messages: [] }>();
  const get = vi.fn(() => wait.promise);
  const { view, refresh, cancel } = menu(get);
  expect(get).not.toHaveBeenCalled();
  view.handleInput("正文");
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
it("keeps the list usable when fetching one session fails and permits a fresh read", async () => {
  const get = vi
    .fn<SessionMenu["get"]>()
    .mockRejectedValueOnce(new Error())
    .mockResolvedValue({
      messages: [{ role: "user", id: "m", parts: [{ type: "text", text: "旅行计划".repeat(20) }] }],
    });
  const { view, screen, choose } = menu(get);
  view.handleInput("旅行计划");
  await setImmediate();
  expect(screen()).toContain("Alpha beta");
  expect(get).toHaveBeenCalledTimes(2);
  view.handleInput("\x15");
  view.handleInput("旅行计划");
  await setImmediate();
  expect(get).toHaveBeenCalledTimes(3);
  view.handleInput("\x1b[B");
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
  transcript.toggleTools();
  expect(read()).toContain("公开思考");
  transcript.toggleThinking();
  expect(read()).not.toContain("公开思考");
  expect(read()).toContain("pwd");
  transcript.toggleThinking();
  expect(read().match(/公开思考/g)).toHaveLength(1);
  expect(read()).toContain("pwd");
});

it("keeps approval actions visible while paging command details in a short fullscreen dock", ({ onTestFinished }) => {
  const { ui, key, screen } = fullscreenDisplay(onTestFinished, 24);
  const choose = vi.fn();
  ui.select({
    title: "确认命令",
    detail: "printf first\n" + "内容\n".repeat(48) + "工作目录 /project\n权限 沙箱外执行",
    items: [{ label: "允许一次" }, { label: "拒绝" }],
    selected: -1,
    choose,
  });
  const first = key("\x1b[5~").join("\n");
  expect(first).toContain("printf first");
  expect(first).toContain("允许一次");
  expect(first).not.toContain("沙箱外执行");
  vi.spyOn(screen.terminal, "rows", "get").mockReturnValue(16);
  for (let i = 0; i < 8; i++) key("\x1b[6~");
  const last = key("\x1b[6~").join("\n");
  expect(last).toContain("工作目录 /project");
  expect(last).toContain("沙箱外执行");
  expect(last).toContain("拒绝");
  key("\r");
  expect(choose).not.toHaveBeenCalled();
  key("\x1b");
  expect(ui.busy).toBe(false);
});

it("yields cold expansion from the latest turn and cancels remaining work on collapse or clear", async () => {
  const view = new Transcript(() => {});
  for (const id of ["first", "middle", "last"]) {
    view.user("question " + id);
    view.history({
      id,
      role: "assistant",
      metadata: { status: "completed" },
      parts: [{ type: "text", text: "detail-" + id }, { type: "step-start" }, { type: "text", text: "answer" }],
    });
  }
  const read = () => view.render(80).map(stripTerminalSequences).join("\n");
  let elapsed = 0;
  const now = vi.spyOn(performance, "now").mockImplementation(() => (elapsed += 20));
  try {
    view.toggleTools(80);
    expect(read()).toContain("detail-last");
    expect(read()).not.toContain("detail-first");
    view.toggleTools(80);
    await setImmediate();
    expect(read()).not.toContain("detail-");
    view.toggleTools(80);
    await setImmediate();
    await setImmediate();
    expect(read()).toContain("detail-first");
    view.toggleTools(80);
    view.toggleTools(80);
    view.clear();
    view.user("next draft");
    await setImmediate();
    expect(read()).toContain("next draft");
    expect(read()).not.toContain("detail-");
  } finally {
    now.mockRestore();
    view.cancelExpansion();
  }
});
