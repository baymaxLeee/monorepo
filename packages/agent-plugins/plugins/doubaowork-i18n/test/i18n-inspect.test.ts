import assert from "node:assert/strict";
import test from "node:test";

import packages from "@repo/agent-plugins/package";

import { fixture } from "../../browser/test/browser-fixture.js";
import { reportParentToken } from "../lark.js";

const skill = packages.readBuiltin("doubaowork-i18n").skills!.find((skill) => skill.name === "i18n-inspect")!;
const inspection = skill.body;
const target = { url: "https://example.com/" };
test("the inspection skill and Feishu guide publish to the same fixed wiki root", () => {
  const guide = skill.files!.find((file) => file.path === "references/feishu.md")!.content;
  for (const text of [inspection, guide]) {
    assert.ok(text.includes("https://bytedance.larkoffice.com/wiki/" + reportParentToken));
    assert.ok(text.includes("豆包工作国际化巡检日报-2026-12-26 14:00:00"));
    assert.doesNotMatch(text, /parentToken/u);
  }
});

test("inspection loads the finding format and only the requested export guide from its package", () => {
  const files = new Map(skill.files?.map(({ path, content }) => [path, content]));
  assert.match(inspection, /read_skill_file/u);
  for (const path of [
    "references/findings.md",
    "references/markdown.md",
    "references/html.md",
    "references/feishu.md",
  ]) {
    assert.ok(inspection.includes(path));
    assert.ok(files.has(path));
  }
  assert.doesNotMatch(inspection, /never.*suggest fixes|end each issue with the relevant screenshot links/iu);
  const finding = files.get("references/findings.md")!;
  assert.match(finding, /\*\*\[P1\] .+\*\*\n\n问题描述[\s\S]+根因[\s\S]+截图证据[\s\S]+修复建议/u);
  const priorities = Array.from(finding.matchAll(/^- \*\*(P\d+)\*\*/gmu), (m) => m[1]);
  assert.deepEqual(priorities, ["P0", "P1"]);
  for (const priority of priorities) assert.ok(inspection.includes("**" + priority + "**"));
  assert.match(finding, /(?<!!)\[[^\]]+\]\(screenshots\/[^)]+\.png\)/u);
  assert.match(finding, /根因待验证/u);
  assert.ok(!inspection.includes(finding));
});

test("file examples embed the same evidence relative to reports/ and use static HTML", () => {
  const guide = (name: string) => skill.files!.find((file) => file.path === "references/" + name + ".md")!.content;
  const markdown = guide("markdown");
  const html = guide("html");
  const paths = Array.from(markdown.matchAll(/^!\[[^\]]+\]\((\.\.\/screenshots\/[^)]+\.png)\)$/gmu), (m) => m[1]!);
  assert.equal(new Set(paths).size, 2);
  for (const path of paths) assert.ok(html.includes('<img src="' + path + '"'));
  assert.doesNotMatch(html, /<script|onclick=|src="(?:file:|https?:|data:)/iu);
});

test("the inspection example preserves different dialog labels at the same URL and document language", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  const js = [...inspection.matchAll(/```js\n([\s\S]*?)\n```/gu)].find(([, body]) =>
    body?.includes("[role=dialog]"),
  )?.[1];
  assert.ok(js);
  for (const [revision, names] of [
    ["Cancel", "OK"],
    ["取消", "确定"],
  ].entries()) {
    f.attributeValues.push("zh");
    f.snapshots.push({
      kind: "full",
      revision: revision + 1,
      tree: "Delete scheduled task",
      refs: Object.fromEntries(names.map((name, i) => ["e" + (revision * 2 + i + 1), { role: "button", name }])),
    });
    assert.partialDeepStrictEqual(await f.call("workflow", { js }), {
      steps: ["browser__get_attr", "browser__inspect_view"],
      result: { documentLang: "zh", buttons: names },
    });
  }
  assert.deepEqual(
    f.calls.filter((call) => call.name === "agent_browser_snapshot").map((call) => call.arguments.selector),
    ["[role=dialog]", "[role=dialog]"],
  );
});

test("the language dropdown example runs through a re-render and waits for the locale before measuring", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  const js = [...inspection.matchAll(/```js\n([\s\S]*?)\n```/gu)].find(([, body]) =>
    body?.includes("tools.browser__select("),
  )?.[1];
  assert.ok(js);
  f.attributeValues.push("en-CA");
  f.snapshots.push(
    { kind: "full", revision: 1, tree: "设置", refs: { e8: { role: "combobox", name: "语言" } } },
    { kind: "full", revision: 2, tree: "Settings", refs: { e23: { role: "button", name: "Close" } } },
  );
  const output = await f.call("workflow", { js });
  assert.partialDeepStrictEqual(output, {
    steps: [
      "browser__click",
      "browser__inspect_view",
      "browser__select",
      "browser__wait_for_selector",
      "browser__get_attr",
      "browser__inspect_view",
    ],
    result: { lang: "en-CA", buttons: [{ selector: "@e23", name: "Close", box: { width: 10 } }] },
  });
  const actions = f.calls.filter((c) => ["agent_browser_click", "agent_browser_select"].includes(c.name));
  assert.equal(actions.length, 2);
  assert.partialDeepStrictEqual(actions[1]!.arguments, { selector: "@e8", by: "label", values: ["English"] });
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_snapshot").length, 2);
  assert.equal(f.attributeValues.length, 0);
  assert.equal(
    f.calls.find((c) => c.name === "agent_browser_wait_for_selector")?.arguments.selector,
    'html[lang|="en" i]',
  );

  for (const refs of [{}, { e8: { role: "combobox", name: "Language" }, e9: { role: "combobox", name: "Language" } }]) {
    f.snapshots.push({ kind: "full", revision: 3, tree: "Settings", refs });
    assert.partialDeepStrictEqual(await f.call("workflow", { js }), {
      steps: ["browser__click", "browser__inspect_view"],
    });
  }
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_select").length, 1);
});
