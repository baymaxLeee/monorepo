import assert from "node:assert/strict";
import test from "node:test";

import packages from "@repo/agent-plugins/package";

import { fixture } from "./browser-fixture.js";

const inspection = packages.readBuiltin("browser").skills!.find((skill) => skill.name === "i18n-inspect")!.body;
const target = { url: "https://example.com/" };
test("inspection reports group evidence by finding and identify the view and locale", () => {
  assert.match(inspection, /each confirmed issue a short heading/iu);
  assert.match(inspection, /each issue with the relevant screenshot links.*workspace_path/iu);
  assert.match(inspection, /label each view and locale/iu);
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
    f.languages.push("zh");
    f.snapshots.push({
      kind: "full",
      revision: revision + 1,
      tree: "Delete scheduled task",
      refs: Object.fromEntries(names.map((name, i) => ["e" + (revision * 2 + i + 1), { role: "button", name }])),
    });
    assert.partialDeepStrictEqual(await f.call("workflow", { js }), {
      steps: ["browser__inspect_view"],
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
  f.languages.push("zh", "zh", null, "english", "en-CA");
  f.snapshots.push(
    { kind: "full", revision: 1, tree: "设置", refs: { e8: { role: "combobox", name: "语言" } } },
    { kind: "full", revision: 2, tree: "Settings", refs: { e23: { role: "button", name: "Close" } } },
  );
  const output = await f.call("workflow", { js });
  assert.partialDeepStrictEqual(output, {
    steps: ["browser__click", "browser__inspect_view", "browser__select", "browser__inspect_view"],
    result: { lang: "en-CA", buttons: [{ selector: "@e23", name: "Close", box: { width: 10 } }] },
  });
  const actions = f.calls.filter((c) => ["agent_browser_click", "agent_browser_select"].includes(c.name));
  assert.equal(actions.length, 2);
  assert.partialDeepStrictEqual(actions[1]!.arguments, { selector: "@e8", by: "label", values: ["English"] });
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_snapshot").length, 2);
  assert.equal(f.languages.length, 0);

  for (const refs of [{}, { e8: { role: "combobox", name: "Language" }, e9: { role: "combobox", name: "Language" } }]) {
    f.snapshots.push({ kind: "full", revision: 3, tree: "Settings", refs });
    assert.partialDeepStrictEqual(await f.call("workflow", { js }), {
      steps: ["browser__click", "browser__inspect_view"],
    });
  }
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_select").length, 1);
});
