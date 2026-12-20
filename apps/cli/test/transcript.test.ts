import { expect, it } from "vitest";

import { setKeybindings, visibleWidth, stripTerminalSequences } from "#tui";

import { KeybindingsManager } from "../src/core/keybindings.ts";
import { approvalDetail } from "../src/modes/interactive/interactions.ts";
import { Transcript } from "../src/modes/interactive/transcript.ts";

setKeybindings(new KeybindingsManager());

it("renders a split Markdown response in place, even around notices and resizes", () => {
  const view = new Transcript(() => {});
  const read = (width: number) => view.render(width).map(stripTerminalSequences).join("\n");
  view.user("**保留我的原文**");
  view.assistant("## 进度\n\n**处理", "a");
  expect(read(56)).toContain("处理");
  view.notice("追加指令已接纳");
  view.assistant("完成**，请查看 `file.ts`。\n\n```ts\nconst x = 1;", "a");
  const live = read(56);
  expect(
    view
      .render(56)
      .join("")
      .match(/\x1b\]133;A/g),
  ).toHaveLength(2);
  expect(live).toContain("保留我的原文");
  expect(live).not.toContain("**保留");
  expect(live).toContain("处理完成，请查看 file.ts。");
  expect(live).not.toMatch(/## 进度|\*\*处理/);
  expect(live).toContain("```ts");
  expect(live.match(/处理完成/g)).toHaveLength(1);
  view.assistant("\n```\n\n| 任务 | 结果 |\n| --- | --- |\n| 测试 | 通过 |", "a");
  view.finish("a");
  const complete = read(64);
  expect(complete).toContain("│");
  expect(complete).toContain("通过");
  expect(complete.indexOf("const x = 1;")).toBeLessThan(complete.indexOf("追加指令"));
  for (const row of view.render(24)) expect(visibleWidth(row)).toBeLessThanOrEqual(24);
  expect(read(64)).toBe(complete);
  view.tool({ type: "tool-input-start", toolCallId: "read", toolName: "read_file" });
  view.assistant("下一段", "a");
  view.finish();
  view.assistant("重开的会话", "a");
  expect(read(64).match(/处理完成|下一段|重开的会话/g)).toHaveLength(3);
  expect(read(64)).toContain("read ...");
});

it("uses the same Markdown for history, removes control sequences and styles inline code in both roles", () => {
  const view = new Transcript(() => {});
  view.user("我说的是 `file.ts`");
  view.assistant("**历史记录**\x1b[2J\u202e\x07");
  const output = view.render(52).join("\n");
  expect(output).not.toContain("\x1b[2J");
  expect(output).not.toContain("\u202e");
  expect(stripTerminalSequences(output)).toContain("我说的是 file.ts");
  expect(stripTerminalSequences(output)).not.toContain("**历史记录**");
});

it("shows the complete approval scope and command without duplicating the reason", () => {
  const command = "printf test &&\nls -la";
  const detail = approvalDetail(
    {
      command,
      workdir: "/my folder",
      justification: "读取目录",
      sandbox_permissions: "require_escalated",
      extra: { scope: "network" },
    },
    "读取目录",
  );
  expect(detail).toContain("$ printf test &&\n    ls -la");
  expect(detail).toContain("/my folder");
  expect(detail).toContain("Run outside the sandbox");
  expect(detail).toContain("network");
  expect(detail).not.toContain("读取目录");
  expect(approvalDetail({ path: "other" }, "确认")).toContain("other");
});

it("renders a diagram during streaming, reverting to source for narrow panes", () => {
  const view = new Transcript(() => {});
  const read = (w: number) => view.render(w).map(stripTerminalSequences).join("\n");
  view.assistant("```mermaid\nflowchart LR\nA --> B\n```", "diagram");
  expect(read(80)).toContain("┌");
  view.finish("diagram");
  expect(read(80)).toContain("┌");
  expect(read(80)).not.toContain("flowchart");
  expect(read(14)).toContain("flowchart");
});

it("shows host-only tools through the same expandable argument and result renderer", () => {
  const view = new Transcript(() => {});
  const done = (name: string, input: unknown, data: unknown) => {
    view.tool({ type: "tool-input-available", toolCallId: name, toolName: name, input });
    view.tool({ type: "tool-output-available", toolCallId: name, output: { ok: true, status: "completed", data } });
  };
  done("spawn_agent", { task_name: "审查", message: "检查重复输出" }, { taskId: "task-a", name: "审查" });
  done("followup_task", { target: "审查", message: "继续核对" }, { taskId: "task-a", status: "triggered" });
  done("list_agents", {}, { tasks: [{ name: "审查", taskId: "task-a", status: "working" }] });
  done("wait_agent", { timeout_ms: 30000 }, { tasks: [], status: "timeout" });
  done("web_search", { query: "查询资料" }, { results: [{ title: "文档", url: "https://example.com/" }] });
  done(
    "update_plan",
    {
      plan: [
        { step: "构建", status: "completed" },
        { step: "测试", status: "in_progress" },
      ],
    },
    {},
  );
  done(
    "request_permissions",
    { reason: "读取文件", permissions: { file_system: { read: ["/example.txt"] } } },
    { scope: "session", permissions: { file_system: { read: ["/example.txt"] } } },
  );
  const read = () => view.render(90).map(stripTerminalSequences).join("\n");
  const compact = read();
  expect(compact).toContain('spawn_agent task_name="审查"');
  expect(compact).toContain('followup_task target="审查"');
  expect(compact).toContain("继续核对");
  expect(compact).toContain('"status": "working"');
  expect(compact).toContain('"status": "timeout"');
  expect(compact).toContain('web_search query="查询资料"');
  expect(compact).toContain("文档");
  expect(compact).toContain("example.com");
  expect(compact).toContain("构建");
  expect(compact).toContain("测试");
  expect(compact).toContain('"scope": "session"');
  view.toggleTools();
  expect(read()).toContain("task-a");
  expect(read()).toContain("/example.txt");
});

it("previews public arguments and structured output for an unknown tool and keeps terminal escapes inert", () => {
  const view = new Transcript(() => {});
  view.tool({
    type: "tool-input-available",
    toolName: "example",
    toolCallId: "one",
    input: { query: "hello", limit: 2 },
  });
  view.tool({
    type: "tool-output-available",
    toolCallId: "one",
    output: { ok: true, status: "completed", data: { source: "\x1b[2Jresult" } },
  });
  const lines = view.render(80);
  expect(lines.join("")).toContain('query="hello"');
  expect(lines.join("")).toContain("result");
  expect(lines.join("")).not.toContain("\x1b[2J");
  view.toggleTools();
  expect(view.render(80).join("")).toContain("limit: 2");
});

it("previews the tail by wrapped lines and toggles full tool output", () => {
  const view = new Transcript(() => {});
  const read = () => view.render(32).map(stripTerminalSequences).join("\n");
  view.tool({ type: "tool-input-start", toolCallId: "a", toolName: "bash" });
  view.tool({
    type: "tool-output-available",
    toolCallId: "a",
    output: { ok: true, status: "completed", data: { output: "HEAD" + "x".repeat(240) + "TAIL", exit_code: 1 } },
  });
  expect(read()).toContain("TAIL");
  expect(read()).not.toContain("HEAD");
  expect(read()).toContain("Command exited with code 1");
  view.toggleTools();
  expect(read()).toContain("HEAD");
  view.toggleTools();
  expect(read()).not.toContain("HEAD");
});

it("keeps tool cards and reasoning in order across step boundaries", () => {
  const view = new Transcript(() => {});
  const call = (id: string) => view.tool({ type: "tool-input-start", toolCallId: id, toolName: id });
  call("first");
  call("second");
  view.step();
  view.thinking("解释");
  call("third");
  view.assistant("最终正文");
  const rows = () => view.render(60).map((row) => stripTerminalSequences(row).trim());
  expect(rows().filter(Boolean)).toEqual([
    expect.stringContaining("first"),
    expect.stringContaining("second"),
    expect.stringContaining("解释"),
    expect.stringContaining("third"),
    expect.stringContaining("最终正文"),
  ]);
  view.toggleThinking();
  expect(rows().filter(Boolean).slice(2, 4)).toEqual([
    expect.stringContaining("Thinking..."),
    expect.stringContaining("third"),
  ]);
});

it("does not allocate a blank row for the output terminator or lose internal blank lines", () => {
  const view = new Transcript(() => {});
  view.tool({ type: "tool-input-available", toolName: "bash", toolCallId: "a", input: { command: "test" } });
  view.tool({
    type: "tool-output-available",
    toolCallId: "a",
    output: { status: "completed", data: { exit_code: 0, output: "1\n\n3\n4\n5\n" } },
  });
  view.tool({ type: "tool-input-available", toolName: "wait_agent", toolCallId: "b", input: { timeout_ms: 30000 } });
  view.tool({ type: "tool-output-available", toolCallId: "b", output: { status: "timeout", tasks: [] } });
  const read = () => view.render(60).map((row) => stripTerminalSequences(row).trim());
  const output = read().indexOf("1");
  expect(read().slice(output, output + 5)).toEqual(["1", "", "3", "4", "5"]);
  expect(read()[output + 5]).toBe("");
  expect(read().filter((row) => row.includes('"timeout"'))).toHaveLength(1);
  view.toggleTools();
  expect(read().filter((row) => row.includes('"timeout"'))).toHaveLength(1);
});

it("keeps short tool cards compact with a single separator and the command time on the call line", () => {
  const view = new Transcript(() => {});
  view.tool({ type: "tool-input-available", toolName: "bash", toolCallId: "a", input: { command: "echo ok" } });
  view.tool({
    type: "tool-output-available",
    toolCallId: "a",
    output: { status: "completed", data: { output: "ok\n", exit_code: 0, wall_time_seconds: 0.13 } },
  });
  view.tool({ type: "tool-input-available", toolName: "wait_agent", toolCallId: "b", input: { timeout_ms: 240000 } });
  const rows = () => view.render(60).map((row) => stripTerminalSequences(row).trim());
  expect(rows()).toEqual(["", "$ echo ok  · Took 0.1s", "ok", "", "wait_agent timeout_ms=240000"]);
  view.toggleTools();
  expect(rows()).toEqual(["", "$ echo ok  · Took 0.1s", "ok", "", "wait_agent", "timeout_ms: 240000"]);
});

it("wraps the command and shows duration and a single visual truncation hint", () => {
  const view = new Transcript(() => {});
  const command = "echo " + "z".repeat(100);
  view.tool({ type: "tool-input-available", toolCallId: "long", toolName: "bash", input: { command } });
  view.tool({
    type: "tool-output-available",
    toolCallId: "long",
    output: { status: "completed", data: { output: "a\nb\nc\nd\ne\nf\ng", exit_code: 0, wall_time_seconds: 0.13 } },
  });
  const lines = view.render(64).map(stripTerminalSequences);
  expect(lines.join("\n")).toContain("Took 0.1s");
  expect(lines.join("\n").match(/ctrl\+o/g)).toHaveLength(1);
  expect(lines.join("\n")).toContain("2 earlier lines");
  view.toggleTools();
  expect(view.render(160).map(stripTerminalSequences).join("\n")).toContain(command);
});

it("keeps file lines in order, shows the requested patch and replaces preliminary command output", () => {
  const view = new Transcript(() => {});
  const read = () => view.render(64).map(stripTerminalSequences).join("\n");
  view.tool({
    type: "tool-input-available",
    toolName: "read_file",
    toolCallId: "read",
    input: { path: "src/demo.ts" },
  });
  view.tool({
    type: "tool-output-available",
    toolCallId: "read",
    output: { ok: true, status: "completed", data: { content: "top\n2\n3\n4\n5\nbottom" } },
  });
  view.tool({
    type: "tool-input-available",
    toolName: "apply_patch",
    toolCallId: "edit",
    input: "*** Begin Patch\n*** Update File: src/demo.ts\n@@\n-old\n+new\n*** End Patch",
  });
  view.tool({ type: "tool-input-available", toolName: "bash", toolCallId: "bash", input: { command: "echo ok" } });
  view.tool({
    type: "tool-output-available",
    toolCallId: "bash",
    preliminary: true,
    output: { ok: true, status: "running", progress: { output: "preliminary", wall_time_seconds: 1.5 } },
  });
  expect(read()).toContain("preliminary");
  expect(read()).toContain("$ echo ok  · Elapsed 1.5s");
  view.tool({
    type: "tool-output-available",
    toolCallId: "bash",
    output: { ok: true, status: "completed", data: { output: "finished", exit_code: 0, wall_time_seconds: 2.3 } },
  });
  expect(read()).not.toMatch(/preliminary|Elapsed/);
  expect(read()).toContain("$ echo ok  · Took 2.3s");
  expect(read()).not.toContain("top");
  expect(read()).not.toContain("bottom");
  expect(read()).toContain("src/demo.ts");
  view.toggleTools();
  expect(read()).toContain("top");
  expect(read()).toContain("bottom");
  expect(read()).toContain("+new");
  expect(read().match(/finished/g)).toHaveLength(1);
});

it("keeps structured public fields next to content and identifies a continued shell call", () => {
  const transcript = new Transcript(() => {});
  transcript.tool({
    type: "tool-input-available",
    toolCallId: "a",
    toolName: "fetch",
    input: { url: "https://example.com" },
  });
  transcript.tool({
    type: "tool-output-available",
    toolCallId: "a",
    output: { status: "completed", ok: true, data: { content: "Visible text", source: "manual" } },
  });
  transcript.tool({
    type: "tool-input-available",
    toolCallId: "b",
    toolName: "bash",
    input: { session_id: 42, stdin: "next line" },
  });
  transcript.tool({
    type: "tool-output-available",
    preliminary: true,
    toolCallId: "b",
    output: { status: "running", ok: true, progress: { output: "partial reply" } },
  });
  transcript.complete({ status: "cancelled" });
  const text = transcript.render(100).map(stripTerminalSequences).join("\n");
  expect(text).toContain("Visible text");
  expect(text).toContain("manual");
  expect(text).toContain("session_id=42");
  expect(text).toContain("partial reply");
  expect(text).toContain("Cancelled");
});

it("renders adjacent public reasoning as a single run in the live transcript and on replay", () => {
  const view = new Transcript(() => {});
  view.toggleThinking();
  view.thinking("first", "a");
  view.endThinking("a");
  view.thinking("second", "b");
  view.thinking(" thought", "b");
  view.endThinking("b");
  view.assistant("answer");
  const read = () =>
    view
      .render(60)
      .map((row) => stripTerminalSequences(row).trim())
      .filter(Boolean);
  expect(read()).toEqual(["Thinking...", "answer"]);
  view.toggleThinking();
  expect(read()).toEqual(["first", "second thought", "answer"]);
  view.toggleThinking();
  view.clear();
  view.history({
    role: "assistant",
    id: "msg",
    parts: [
      { type: "reasoning", text: "first" },
      { type: "reasoning", text: "second thought" },
      { type: "text", text: "answer" },
    ],
  });
  expect(read()).toEqual(["Thinking...", "answer"]);
});

it("does not combine reasoning through tools, step boundaries or step rollback", () => {
  const view = new Transcript(() => {});
  view.thinking("first", "a");
  view.tool({ type: "tool-input-start", toolName: "test", toolCallId: "tool" });
  view.thinking("second", "b");
  view.step();
  view.thinking("rolled back", "c");
  view.resetStep();
  view.thinking("third", "d");
  const read = () =>
    view
      .render(64)
      .map((row) => stripTerminalSequences(row).trim())
      .filter(Boolean);
  expect(read()).toEqual(["first", "test", "second", "third"]);
  view.toggleThinking();
  expect(read()).toEqual(["Thinking...", "test", "Thinking...", "Thinking..."]);
});

it("uses the session workspace for compact resource paths, skill names and full expansion", () => {
  const view = new Transcript(
    () => {},
    () => false,
    () => "/tasks/demo",
  );
  const read = () => view.render(96).map(stripTerminalSequences).join("\n");
  for (const path of ["/tasks/demo/src/AGENTS.md", "/tasks/demo-extra/AGENTS.md", "SKILL.md"]) {
    view.tool({ type: "tool-input-available", toolName: "read_file", toolCallId: path, input: { path } });
  }
  expect(read()).toContain("read resource src/AGENTS.md");
  expect(read()).toContain("read resource /tasks/demo-extra/AGENTS.md");
  expect(read()).toContain("[skill] demo");
  view.toggleTools();
  expect(read()).toContain("read /tasks/demo/src/AGENTS.md");
  expect(read()).not.toContain("[skill]");
});

it.each(["browser__code_mode", "desktop__sequence"])("replaces live step feedback for %s", (toolName) => {
  const view = new Transcript(() => {});
  const read = () => view.render(90).map(stripTerminalSequences).join("\n");
  const toolCallId = "program";
  view.tool({ type: "tool-input-available", toolCallId, toolName, input: {} });
  view.tool({
    type: "tool-output-available",
    toolCallId,
    preliminary: true,
    output: { ok: true, status: "running", progress: { progress: 2, message: "等待控件启用", extra: "secret" } },
  });
  expect(read()).toContain("第 3 步 · 等待控件启用");
  expect(read()).not.toContain("secret");
  view.tool({
    type: "tool-output-available",
    toolCallId,
    output: { ok: true, status: "completed", data: { steps: ["click"] } },
  });
  expect(read()).not.toContain("等待控件启用");
});
