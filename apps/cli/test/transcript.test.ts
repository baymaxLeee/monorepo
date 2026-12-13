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
  view.tool("read_file");
  view.assistant("下一段", "a");
  view.finish();
  view.assistant("重开的会话", "a");
  expect(read(64).match(/● Baymax/g)).toHaveLength(3);
  expect(read(64)).toContain("◇ 工具  读取文件");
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
