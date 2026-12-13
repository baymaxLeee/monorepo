import { stripVTControlCharacters } from "node:util";

import { expect, it } from "vitest";

import { visibleWidth } from "#tui";

import { approvalDetail } from "../src/interactions";
import { Transcript } from "../src/transcript";

it("renders a split Markdown response in place, even around notices and resizes", () => {
  const view = new Transcript(() => {});
  const read = (width: number) => view.render(width).map(stripVTControlCharacters).join("\n");
  view.user("**保留我的原文**");
  view.assistant("## 进度\n\n**处理", "a");
  expect(read(56)).toContain("处理");
  view.notice("追加指令已接纳");
  view.assistant("完成**，请查看 `file.ts`。\n\n```ts\nconst x = 1;", "a");
  const live = read(56);
  expect(live).toContain("› 你  **保留我的原文**");
  expect(live).toContain("处理完成，请查看 file.ts。");
  expect(live).not.toMatch(/## 进度|\*\*处理|```/);
  expect(live.match(/● Baymax/g)).toHaveLength(1);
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
  expect(read(64).match(/● Baymax/g)).toHaveLength(3);
  expect(read(64)).toContain("◇  读取文件");
});

it("uses the same Markdown for history, removes control sequences and keeps user speech literal", () => {
  const view = new Transcript(() => {});
  view.user("我说的是 `file.ts`");
  view.assistant("**历史记录**\x1b[2J\u202e\x07");
  const output = view.render(52).join("\n");
  expect(output).not.toContain("\x1b[2J");
  expect(output).not.toContain("\u202e");
  expect(stripVTControlCharacters(output)).toContain("我说的是 `file.ts`");
  expect(stripVTControlCharacters(output)).not.toContain("**历史记录**");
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
  expect(detail).toContain("沙箱外执行");
  expect(detail).toContain("network");
  expect(detail).not.toContain("读取目录");
  expect(approvalDetail({ path: "other" }, "确认")).toContain("other");
});

it("renders a finished diagram, reverting to source for narrow panes", () => {
  const view = new Transcript(() => {});
  const read = (w: number) => view.render(w).map(stripVTControlCharacters).join("\n");
  view.assistant("```mermaid\nflowchart LR\nA --> B\n```", "diagram");
  expect(read(80)).toContain("flowchart");
  view.finish("diagram");
  expect(read(80)).toContain("┌");
  expect(read(80)).not.toContain("flowchart");
  expect(read(14)).toContain("flowchart");
});

it("renders task names, search hits, plan steps and permission scope instead of generic tool names", () => {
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
  const read = () => view.render(90).map(stripVTControlCharacters).join("\n");
  const compact = read();
  expect(compact).toContain("启动子任务  审查");
  expect(compact).toContain("追加任务  审查");
  expect(compact).toContain("继续核对");
  expect(compact).toMatch(/审查.*运行中/);
  expect(compact).toContain("等待超时");
  expect(compact).toContain("搜索网页  查询资料");
  expect(compact).toMatch(/文档.*example.com/);
  expect(compact).toContain("✓ 构建");
  expect(compact).toContain("› 测试");
  expect(compact).toContain("本会话");
  expect(compact).not.toContain("task-a");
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
  expect(lines[0]).toContain('query="hello"');
  expect(lines.join("")).toContain("result");
  expect(lines.join("")).not.toContain("\x1b[2J");
  view.toggleTools();
  expect(view.render(80).join("")).toContain("limit: 2");
});

it("previews the tail by wrapped lines and toggles full tool output", () => {
  const view = new Transcript(() => {});
  const read = () => view.render(32).map(stripVTControlCharacters).join("\n");
  view.tool({ type: "tool-input-start", toolCallId: "a", toolName: "bash" });
  view.tool({
    type: "tool-output-available",
    toolCallId: "a",
    output: { ok: true, status: "completed", data: { output: "HEAD" + "x".repeat(240) + "TAIL", exit_code: 1 } },
  });
  expect(read()).toContain("TAIL");
  expect(read()).not.toContain("HEAD");
  expect(read()).toContain("退出码 1");
  view.toggleTools();
  expect(read()).toContain("HEAD");
  view.toggleTools();
  expect(read()).not.toContain("HEAD");
});

it("keeps individual tools and reasoning on adjacent lines across step boundaries", () => {
  const view = new Transcript(() => {});
  const call = (id: string) => view.tool({ type: "tool-input-start", toolCallId: id, toolName: id });
  call("first");
  call("second");
  view.step();
  view.thinking("解释");
  call("third");
  view.assistant("最终正文");
  const rows = () => view.render(60).map((row) => stripVTControlCharacters(row).trim());
  expect(rows().slice(0, 6)).toEqual([
    expect.stringContaining("first"),
    expect.stringContaining("second"),
    expect.stringContaining("思考"),
    expect.stringContaining("third"),
    "",
    expect.stringContaining("Baymax"),
  ]);
  view.toggleThinking();
  expect(rows().slice(0, 5)).toContain("解释");
  expect(rows()[4]).toContain("third");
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
  const read = () => view.render(60).map((row) => stripVTControlCharacters(row).trim());
  expect(read().slice(1, 6)).toEqual(["1", "", "3", "4", "5"]);
  expect(read()[6]).toContain("等待超时");
  expect(read()[6]).not.toContain("已完成");
  view.toggleTools();
  expect(read()[6]).toContain("等待超时");
});

it("fits a long command and its state on one line with a single expansion hint", () => {
  const view = new Transcript(() => {});
  const command = "echo " + "z".repeat(100);
  view.tool({ type: "tool-input-available", toolCallId: "long", toolName: "bash", input: { command } });
  view.tool({
    type: "tool-output-available",
    toolCallId: "long",
    output: { status: "completed", data: { output: "a\nb\nc\nd\ne\nf\ng", exit_code: 0, wall_time_seconds: 0.13 } },
  });
  const lines = view.render(64).map(stripVTControlCharacters);
  expect(lines[0]).toMatch(/echo.*已完成.*0\.13s/);
  expect(lines.join("\n").match(/Ctrl\+O/g)).toHaveLength(1);
  view.toggleTools();
  expect(view.render(160).map(stripVTControlCharacters).join("\n")).toContain(command);
});

it("keeps file lines in order, shows the requested patch and replaces preliminary command output", () => {
  const view = new Transcript(() => {});
  const read = () => view.render(64).map(stripVTControlCharacters).join("\n");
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
    output: { ok: true, status: "running", progress: { output: "preliminary" } },
  });
  expect(read()).toContain("preliminary");
  view.tool({
    type: "tool-output-available",
    toolCallId: "bash",
    output: { ok: true, status: "completed", data: { output: "finished", exit_code: 0 } },
  });
  expect(read()).not.toContain("preliminary");
  expect(read()).toContain("top");
  expect(read()).not.toContain("bottom");
  expect(read()).toContain("src/demo.ts");
  view.toggleTools();
  expect(read()).toContain("bottom");
  expect(read()).toContain("+new");
  expect(read().match(/finished/g)).toHaveLength(1);
});
