import assert from "node:assert/strict";
import test from "node:test";

import { browserExtension } from "../index.js";
import { panelExample } from "../instructions.js";
import { fixture } from "./browser-fixture.js";

const target = { url: "https://example.com/" };

test("the advertised panel program locates, acts and verifies, stopping on ambiguity", async () => {
  assert.ok(browserExtension.programInstructions.includes(panelExample));
  for (const ambiguous of [false, true]) {
    const f = await fixture();
    await using resources = f.resources;
    await f.call("open", target);
    const theme = { role: "combobox", name: "Theme" };
    f.snapshots.push(
      { kind: "full", revision: 1, tree: "Preferences", refs: { e1: { role: "button", name: "Preferences" } } },
      { kind: "full", revision: 2, tree: "Theme", refs: { e2: theme, ...(ambiguous && { e3: theme }) } },
      { kind: "full", revision: 3, tree: "Theme", refs: { e4: theme } },
    );
    const output = await f.call("workflow", { js: panelExample });
    const opening = ["browser__locate", "browser__click", "browser__inspect_view"];
    if (ambiguous) {
      assert.deepEqual(output, { steps: opening, result: { matches: 2 } });
    } else {
      assert.deepEqual(output.steps, [...opening, "browser__select", "browser__inspect_view"]);
      assert.partialDeepStrictEqual(output.result, [{ selector: "@e4" }]);
    }
  }
});

test("the program advertises callable signatures and only exposes browser methods from the same catalog", async () => {
  const f = await fixture();
  try {
    assert.doesNotMatch(String(f.workflow.tool!.description), /browser__|desktop__/u);
    const result = await f.call("workflow", {
      js: 'return (await tools.tool_search({query:"browser__",limit:50})).tools',
    });
    const entries = result.result as { name: string; description: string }[];
    for (const action of [
      "fill",
      "select",
      "wait_for_load",
      "tab_list",
      "tab_switch",
      "wait_for_new_tab",
      "wait_for_view",
      "inspect_view",
      "is_checked",
      "is_visible",
      "get_box",
      "find",
      "get_html",
      "reload",
    ]) {
      const match = entries.find((item) => item.name === "browser__" + action);
      assert.ok(match?.description.includes("tools." + match.name + "("), action);
    }
    assert.doesNotMatch(
      JSON.stringify(entries),
      /waitTimeoutMs|session"|extraArgs|browser__tab_close|browser__screenshot|browser__eval|browser__wait_ms/u,
    );
    assert.equal(f.starts(), 0);
    await f.call("open", target);
    await assert.rejects(
      f.call("workflow", { js: 'await tools.browser__is({selector:"@e1",property:"visible"})' }),
      /Unavailable tool.*search/u,
    );
    const js = 'const out = await tools.browser__eval({script:"document.body.innerText"}); return out;';
    await assert.rejects(f.call("workflow", { js }), /browser__eval.*directly/u);
    await assert.rejects(
      f.call("workflow", { js: 'await tools["Example"]({})' }),
      (error: Error) => !error.message.includes("Example") && error.message.includes("search"),
    );
    await assert.rejects(
      f.call("workflow", { js: 'await tools.browser__fill({selector:"@e1"})' }),
      /Invalid input for browser__fill/u,
    );
    assert.equal(f.calls.length, 1);
  } finally {
    await f.resources.disposeAsync();
  }
});

test("a single program can inspect markup, use a semantic locator and reload between checks", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    const output = (await f.call("workflow", {
      js: `await tools.browser__get_html({selector:"main"});
        await tools.browser__find({locator:"text",value:"Details",action:"click"});
        await tools.browser__reload();
        return (await tools.browser__snapshot()).snapshot;`,
    })) as { steps: string[] };
    assert.deepEqual(output.steps, ["browser__get_html", "browser__find", "browser__reload", "browser__snapshot"]);
    assert.deepEqual(f.calls[3], { name: "agent_browser_reload", arguments: { session: "browser" } });
    await assert.rejects(
      f.call("workflow", { js: 'await tools.browser__find({query:"Details"})' }),
      /Invalid input for browser__find/u,
    );
    assert.equal(f.calls.length, 5);
  } finally {
    await f.resources.disposeAsync();
  }
});

test("parallel program lookups before opening a page expose only callable tools and never launch a browser", async () => {
  const f = await fixture();
  await using resources = f.resources;
  const output = await f.call("workflow", {
    js: `const names = ["open","inspect_view","locate","click","fill","screenshot","set_viewport","snapshot"];
      const matches = await Promise.all(names.map(name => tools.tool_search({query:"browser__" + name})));
      return matches.map(({tools}) => tools.map(t => t.name));`,
  });
  assert.deepEqual(output, {
    steps: [],
    result: [
      [],
      ["browser__inspect_view"],
      ["browser__locate"],
      ["browser__click"],
      ["browser__fill"],
      [],
      ["browser__set_viewport"],
      ["browser__snapshot"],
    ],
  });
  await assert.rejects(
    f.call("workflow", { js: 'await tools.browser__open({url:"https://example.com/"})' }),
    /browser__open.*directly/u,
  );
  assert.equal(f.starts(), 0);
});

test("a direct-only wait after a click reports the completed action without replay", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  await assert.rejects(
    f.call("workflow", { js: 'await tools.browser__click({selector:"@e1"}); await tools.browser__wait_ms({ms:200});' }),
    /browser__wait_ms.*directly.*Completed 1 actions: browser__click/u,
  );
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_click").length, 1);
  assert.ok(!f.calls.some((c) => c.name === "agent_browser_wait_ms"));
});

test("a program can correct a rejected method or input before dispatch without replaying the click", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  const output = await f.call("workflow", {
    js: `await tools.browser__click({selector:"@e1"});
      const issues = [];
      for (const name of ["browser__wait_ms", "browser__unknown", "browser__wait_for_selector"]) {
        try { await tools[name]({ms:200}); } catch (e) { issues.push([e.name,e.message]); }
      }
      await tools.browser__wait_for_selector({selector:"#modal", state:"visible"});
      await tools.browser__snapshot({selector:"#modal", interactive:false});
      return issues;`,
  });
  assert.deepEqual(output.steps, ["browser__click", "browser__wait_for_selector", "browser__snapshot"]);
  const issues = output.result as [string, string][];
  assert.deepEqual(
    issues.map(([name]) => name),
    ["ToolError", "ToolError", "ToolError"],
  );
  assert.match(issues[0]![1], /browser__wait_ms.*directly/u);
  assert.match(issues[1]![1], /Unavailable tool.*tool_search/u);
  assert.match(issues[2]![1], /Invalid input for browser__wait_for_selector/u);
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_click").length, 1);
  assert.ok(!f.calls.some((c) => c.name === "agent_browser_wait_ms"));
});

test("a program cannot forward guest text through a rethrown tool error", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await assert.rejects(
    f.call("workflow", {
      js: 'try { await tools.browser__wait_ms({ms:200}) } catch (e) { e.message = "private page text"; throw e; }',
    }),
    (error: Error) => !error.message.includes("private page text"),
  );
  assert.equal(f.starts(), 0);
});

test("a rejected sibling must not turn a parallel click into a single authorized action", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  await assert.rejects(
    f.call("workflow", {
      js: 'await Promise.all([tools.browser__click({selector:"@e1"}), tools.browser__wait_ms({ms:200})]);',
    }),
    /Await actions in order/,
  );
  assert.equal(f.calls.length, 1);
});

test("a caught admission error leaves an independent read pending exactly once", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  const output = await f.call("workflow", {
    js: `const [view, issue] = await Promise.all([
      tools.browser__snapshot({}),
      tools.browser__wait_ms({ms:200}).catch(e => e.name),
    ]);
    return [view.snapshot, issue];`,
  });
  assert.deepEqual(output, { steps: ["browser__snapshot"], result: ["Example", "ToolError"] });
  assert.deepEqual(
    f.calls.map((c) => c.name),
    ["agent_browser_open", "agent_browser_snapshot"],
  );
});

test("program search lists only allowed signatures and never operates the page", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    const output = (await f.call("workflow", {
      js: 'return (await tools.tool_search({query:"browser__get_box"})).tools',
    })) as { result: { name: string; description: string }[]; steps: string[] };
    assert.deepEqual(
      output.result.map((r) => r.name),
      ["browser__get_box"],
    );
    assert.match(output.result[0]!.description, /tools\.browser__get_box\(.*selector/u);
    assert.deepEqual(output.steps, []);
    const all = (await f.call("workflow", {
      js: 'return (await tools.tool_search({query:"browser__",limit:50})).tools.map(item => item.name)',
    })) as { result: string[] };
    for (const name of ["get_value", "hover", "drag", "dblclick"]) assert.ok(all.result.includes("browser__" + name));
    for (const name of ["eval", "upload", "open", "screenshot", "workflow"])
      assert.ok(!all.result.includes("browser__" + name));
    assert.equal(f.calls.length, 1);
    await f.call("workflow", { js: 'await tools.browser__hover({selector:"@e2"})' });
    assert.equal(f.calls.at(-1)?.name, "agent_browser_hover");
  } finally {
    await f.resources.disposeAsync();
  }
});

test("a program waits through known intermediate states and reports the observed outcome without repeating a save", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  for (const outcome of ["Saved", "Save failed"]) {
    f.statusTexts.push("Editing", "Saving", "Syncing", outcome);
    const output = await f.call("workflow", {
      js: `await tools.browser__click({selector:"#save"});
        return await tools.browser__wait_for_change({selector:"#status",previous:"Editing",pending:["Saving","Syncing"]});`,
    });
    assert.partialDeepStrictEqual(output, {
      result: { text: outcome },
      steps: ["browser__click", "browser__wait_for_change"],
    });
  }
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_click").length, 2);
  f.statusTexts.push("Saving");
  const firstChange = await f.call("workflow", {
    js: 'return await tools.browser__wait_for_change({selector:"#status",previous:"Editing"})',
  });
  assert.partialDeepStrictEqual(firstChange, { result: { text: "Saving" } });
});

test("a visual wait skips transient text without guessing a selector, leaking a baseline or replaying a click", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  for (const outcome of ["Saved", "Save failed"]) {
    f.snapshots.push(
      { kind: "full", revision: 1, tree: "Saving…", refs: {} },
      { kind: "unchanged", baseRevision: 1, revision: 1 },
      { kind: "delta", baseRevision: 1, revision: 2, changes: [] },
      { kind: "full", revision: 2, tree: "Syncing…", refs: {} },
      { kind: "full", revision: 3, tree: outcome, refs: { e8: { role: "button", name: "Back" } } },
    );
    const output = await f.call("workflow", {
      js: `await tools.browser__click({selector:"button"});
        return await tools.browser__wait_for_view({pending:["Saving","Syncing"], selector:"main"});`,
    });
    assert.partialDeepStrictEqual(output, {
      result: { snapshot: outcome, refs: { e8: { name: "Back" } } },
      steps: ["browser__click", "browser__wait_for_view"],
    });
    assert.doesNotMatch(JSON.stringify((output as { result: unknown }).result), /_boundary|lifecycle/u);
  }
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_click").length, 2);
  const reads = f.calls.filter((c) => c.name === "agent_browser_snapshot");
  assert.ok(reads.every((c) => c.arguments.selector === "main" && c.arguments.compact === true));
  assert.deepEqual(
    reads.slice(0, 5).map((c) => c.arguments.delta === true),
    [false, true, true, false, true],
  );
  f.snapshots.push("Already finished");
  assert.partialDeepStrictEqual(
    await f.call("workflow", { js: 'return await tools.browser__wait_for_view({pending:["Loading"]})' }),
    { result: { snapshot: "Already finished" } },
  );
  await assert.rejects(
    f.call("workflow", {
      js: 'await tools.browser__wait_for_view({pending:["Example"],timeoutMs:100}); await tools.browser__click({selector:"button"})',
    }),
    /browser__wait_for_view did not complete/u,
  );
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_click").length, 2);
  await f.call("snapshot");
});

test("a pending status times out without dispatching the next action", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  await assert.rejects(
    f.call("workflow", {
      js: `await tools.browser__wait_for_change({selector:"output",previous:"Idle",pending:["Example"],timeoutMs:100});
        await tools.browser__click({selector:"#next"});`,
    }),
    /browser__wait_for_change did not complete/u,
  );
  assert.ok(!f.calls.some((c) => c.name === "agent_browser_click"));
  await f.call("snapshot");
  assert.equal(f.starts(), 1);
});

test("condition waits limit the browser operation, never the MCP subprocess", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    for (const [name, args] of [
      ["wait_for_text", { text: "Ready" }],
      ["wait_for_selector", { selector: "#ready" }],
      ["wait_for_load", { state: "load" }],
    ] as const) {
      const schema = browserExtension.tools.find((t) => t.name === name)!.inputSchema.properties!;
      assert.ok(!("waitTimeoutMs" in schema));
      assert.ok("timeoutMs" in schema);
      assert.deepEqual(schema.timeoutMs, {
        type: "integer",
        minimum: 1,
        default: 2000,
        description: "Maximum time for the browser wait condition.",
      });
      await f.call(name, args);
      assert.deepEqual(f.calls.at(-1)?.arguments, { ...args, waitTimeoutMs: 2000, session: "browser" });
      await f.call("workflow", { js: `await tools.browser__${name}(${JSON.stringify({ ...args, timeoutMs: 600 })})` });
      assert.deepEqual(f.calls.at(-1)?.arguments, { ...args, waitTimeoutMs: 600, session: "browser" });
    }
  } finally {
    await f.resources.disposeAsync();
  }
});

const menuProgram = `const path = [["button","Menu"],["menuitem","Reports"],["tab","Recent"]];
for (const [role,name] of path) await tools.browser__click(await tools.browser__locate({role,name}));
const view = await tools.browser__inspect_view();
return {headings:view.elements.filter(e => e.role === "heading"),text:view.snapshot};`;

test("a menu traversal uses new refs at each step in a single program", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  for (const [i, role, name] of [
    [7, "button", "Menu"],
    [19, "menuitem", "Reports"],
    [23, "tab", "Recent"],
    [30, "heading", "Last week"],
  ] as const) {
    f.snapshots.push({ kind: "full", revision: i, tree: name, refs: { ["e" + i]: { role, name } } });
  }
  const output = await f.call("workflow", { js: menuProgram });
  assert.partialDeepStrictEqual(output, {
    steps: [
      "browser__locate",
      "browser__click",
      "browser__locate",
      "browser__click",
      "browser__locate",
      "browser__click",
      "browser__inspect_view",
    ],
    result: { headings: [{ name: "Last week" }] },
  });
  assert.deepEqual(
    f.calls.filter((c) => c.name === "agent_browser_click").map((c) => c.arguments.selector),
    ["@e7", "@e19", "@e23"],
  );
});

test("a pattern passed to locate stops before dispatch without leaking the invalid label", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  const js = 'await tools.browser__click(await tools.browser__locate({role:"button",name:/private-label/}));';
  await assert.rejects(f.call("workflow", { js }), (error: Error) => {
    assert.match(error.message, /Invalid input for browser__locate/u);
    assert.doesNotMatch(error.message, /private-label/u);
    return true;
  });
  assert.equal(f.calls.length, 1);
});

test("a reused menu route stops at a newly ambiguous step without replaying earlier clicks", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  const reports = { role: "menuitem", name: "Reports" };
  f.snapshots.push(
    { kind: "full", revision: 1, tree: "Menu", refs: { e7: { role: "button", name: "Menu" } } },
    { kind: "full", revision: 2, tree: "Reports", refs: { e8: reports, e9: reports } },
  );
  await assert.rejects(
    f.call("workflow", { js: menuProgram }),
    /browser__locate.*Completed 2 actions: browser__locate, browser__click/u,
  );
  assert.deepEqual(
    f.calls.filter((c) => c.name === "agent_browser_click").map((c) => c.arguments.selector),
    ["@e7"],
  );
});

test("a failed selector wait stops before reading layout or repeating an action", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  await assert.rejects(
    f.call("workflow", {
      js: `await tools.browser__click({selector:"@e1"});
        await tools.browser__wait_for_selector({selector:"#missing",timeoutMs:60});
        await tools.browser__inspect_view({measure:true});
        await tools.browser__click({selector:"@e2"});`,
    }),
    /browser__wait_for_selector.*Completed 1 actions: browser__click/u,
  );
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_click").length, 1);
  assert.equal(
    f.calls.some((c) => c.name === "agent_browser_snapshot"),
    false,
  );
});

test("inspection inventories all refs including duplicate names across read batches and keeps static text", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    const output = (await f.call("workflow", {
      js: 'return await tools.browser__inspect_view({selector:"#many",measure:true})',
    })) as { result: { snapshot: string; elements: { selector: string; styles: unknown }[] } };
    assert.ok(!f.calls.some((call) => call.name === "agent_browser_get_attr"));
    assert.equal(output.result.snapshot, "Static labels");
    assert.deepEqual(
      output.result.elements.map((x) => x.selector),
      Array.from({ length: 43 }, (_, i) => "@e" + i),
    );
    assert.deepEqual(output.result.elements[42]?.styles, { width: "10px", "text-overflow": "ellipsis" });
    assert.equal(f.calls.filter((c) => c.name === "agent_browser_batch").length, 3);
    assert.ok(f.calls.some((c) => c.name === "agent_browser_snapshot" && c.arguments.interactive === false));
    assert.doesNotMatch(JSON.stringify(output.result), /private|lifecycle/u);
    await f.call("workflow", { js: "return await tools.browser__inspect_view()" });
    assert.equal(f.calls.filter((c) => c.name === "agent_browser_batch").length, 3);
  } finally {
    await f.resources.disposeAsync();
  }
});

test("native confirmations match the observed message before dispatch and never expose prompt defaults", async () => {
  const f = await fixture();
  try {
    await f.call("open_isolated", target);
    const current = await f.call("workflow", { js: "return await tools.browser__dialog_status()" });
    assert.doesNotMatch(JSON.stringify(current), /private/u);
    await assert.rejects(
      f.call("workflow", {
        js: 'await tools.browser__respond_dialog({message:"Other",accept:true})',
      }),
    );
    assert.equal(f.calls.at(-1)?.name, "agent_browser_dialog_status");
    for (const accept of [false, true]) {
      await f.call("workflow", {
        js: 'await tools.browser__respond_dialog({message:"Remove QA?",accept:' + accept + "})",
      });
    }
    assert.deepEqual(
      f.calls.map((c) => c.name).filter((n) => /dialog_(accept|dismiss)$/u.test(n)),
      ["agent_browser_dialog_dismiss", "agent_browser_dialog_accept"],
    );
    await assert.rejects(f.call("workflow", { js: "await tools.browser__dialog_accept({})" }));
    await assert.rejects(f.call("workflow", { js: "await tools.browser__set_viewport({width:-1,height:800})" }));
    assert.ok(!f.calls.some((c) => c.name === "agent_browser_set_viewport"));
  } finally {
    await f.resources.disposeAsync();
  }
});

test("one browser program branches, loops and reports only completed actions inside a fresh content boundary", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    const output = (await f.call("workflow", {
      js: `const page = await tools.browser__snapshot({});
        if (page.title !== "Example") return false;
        for (const text of ["one", "two"]) await tools.browser__fill({ selector: "@e1", text });
        await tools.browser__click({ selector: "@e2", observe: true });
        return page.title;`,
    })) as { result: string; steps: string[] };
    assert.equal(output.result, "Example");
    assert.deepEqual(output.steps, ["browser__snapshot", "browser__fill", "browser__fill", "browser__click"]);
    assert.ok(!("_boundary" in output));
    const model = await f.workflow.tool!.toModelOutput!({
      input: { js: "return null" },
      output: { ok: true, status: "completed", data: output },
      toolCallId: "fixture-call",
    } as never);
    assert.equal(model.type, "text");
    assert.match(model.value, /UNTRUSTED_TOOL_CONTENT nonce=[a-f0-9]{32}/u);
    assert.doesNotMatch(model.value, /_boundary|lifecycle/u);
    assert.deepEqual(
      f.calls
        .slice(1)
        .map((c) => c.name)
        .filter((name) => name !== "agent_browser_batch"),
      output.steps.map((s) => "agent_browser_" + s.slice("browser__".length)),
    );
    assert.equal(f.calls.at(-1)?.arguments.observe, true);
    assert.equal(f.starts(), 1);
  } finally {
    await f.resources.disposeAsync();
  }
});

test("a program can omit an empty read input without weakening validation of actions", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    await f.call("workflow", { js: "await tools.browser__snapshot(); return await tools.browser__get_url();" });
    assert.deepEqual(f.calls.slice(1), [
      { name: "agent_browser_snapshot", arguments: { session: "browser" } },
      { name: "agent_browser_get_url", arguments: { session: "browser" } },
    ]);
    for (const js of [
      'await tools.browser__scroll({amount:-1,session:"other"})',
      "await tools.browser__fill()",
      "await tools.browser__get_box()",
    ])
      await assert.rejects(f.call("workflow", { js }), /Invalid input for browser__/u);
    assert.equal(f.calls.length, 3);
  } finally {
    await f.resources.disposeAsync();
  }
});

test("programs cannot escape browser scope or execute a second action after a failed call", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    for (const js of [
      'await tools.browser__click({selector:"@e1",session:"other"})',
      'await tools.browser__fill({selector:"@e1"})',
      "await tools.browser__click({selector:42})",
      'await tools.browser__eval({script:"1"})',
      'await tools.browser__upload({selector:"input",files:["file"]})',
      "await tools.browser__screenshot({})",
      'await tools.browser__web_fetch({url:"https://example.com"})',
      'await tools.browser__workflow({js:"return 1"})',
    ])
      await assert.rejects(f.call("workflow", { js }));
    assert.equal(f.calls.length, 1);
    await assert.rejects(
      f.call("workflow", {
        js: 'await tools.browser__click({selector:"@e1"}); try { await tools.browser__get_title({}) } catch {} await tools.browser__click({selector:"@e2"})',
      }),
      /get_title/u,
    );
    assert.deepEqual(
      f.calls.map((c) => c.name).filter((name) => name !== "agent_browser_batch"),
      ["agent_browser_open", "agent_browser_click", "agent_browser_get_title"],
    );
  } finally {
    await f.resources.disposeAsync();
  }
});

test("a missing layout target reports completed actions without replaying the change or quoting the page", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    await assert.rejects(
      f.call("workflow", {
        js: `await tools.browser__select({selector:"@e4",by:"label",values:["English"]});
          await tools.browser__snapshot({interactive:false});
          await tools.browser__get_box({selector:"[role=dialog]"});
          await tools.browser__click({selector:"@e5"});`,
      }),
      (error: Error) => {
        assert.match(error.message, /browser__get_box did not complete/u);
        assert.match(error.message, /browser__select, browser__snapshot/u);
        assert.match(error.message, /Verify state/u);
        assert.doesNotMatch(error.message, /Untrusted page error/u);
        return true;
      },
    );
    assert.deepEqual(
      f.calls.map((c) => c.name).filter((name) => name !== "agent_browser_batch"),
      ["agent_browser_open", "agent_browser_select", "agent_browser_snapshot", "agent_browser_get_box"],
    );
  } finally {
    await f.resources.disposeAsync();
  }
});

test("cancellation drains a running program and prevents the next browser action", { timeout: 5000 }, async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    const program = f.call("workflow", {
      js: 'await tools.browser__wait_for_selector({selector:"#loading"}); await tools.browser__click({selector:"#submit"})',
    });
    await f.waiting.promise;
    const queued = f.call("click", { selector: "#other" });
    f.lifetime.abort();
    await Promise.all([assert.rejects(program, /abort/iu), assert.rejects(queued, /abort/iu)]);
    assert.equal(f.stops(), 1);
    assert.deepEqual(
      f.calls.map((call) => call.name),
      ["agent_browser_open", "agent_browser_wait_for_selector"],
    );
  } finally {
    await f.resources.disposeAsync();
  }
});

test("program exceptions cannot turn page content into an unmarked model error", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    await assert.rejects(
      f.call("workflow", { js: "const page = await tools.browser__snapshot({}); throw new Error(page.title);" }),
      (error: Error) => {
        assert.doesNotMatch(error.message, /Example/u);
        assert.match(error.message, /snapshot/u);
        return true;
      },
    );
  } finally {
    await f.resources.disposeAsync();
  }
});

test("only typed observations reach the batch and clicks with unknown delivery are never resent", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  for (const js of [
    'await tools.browser__read_elements({selectors:["--cdp"],fields:["box"]})',
    'await tools.browser__read_elements({selectors:["#ok"],fields:["eval"]})',
    'await tools.browser__read_elements({selectors:Array(21).fill("#ok"),fields:["text"]})',
    'await tools.browser__batch({commands:[["eval","1"]]})',
  ])
    await assert.rejects(f.call("workflow", { js }));
  assert.equal(f.calls.length, 1);
  const output = (await f.call("workflow", {
    js: `const {selector}=await tools.browser__locate({role:"button",name:"Save"});
    return await tools.browser__read_elements({selectors:[selector,".duplicate","@e404"],fields:["visible","text"]});`,
  })) as { result: unknown };
  assert.deepEqual(output.result, [{ visible: true, text: "Example" }, null, null]);
  assert.equal(f.calls.filter((call) => call.name === "agent_browser_batch").length, 1);
  const values = await f.call("workflow", {
    js: 'return await tools.browser__read_elements({selectors:["@e1",".duplicate","@e404"],fields:["value","checked"]})',
  });
  assert.partialDeepStrictEqual(values, { result: [{ value: "example draft", checked: false }, null, null] });
  assert.deepEqual((f.calls.at(-1)!.arguments.commands as string[][]).slice(0, 2), [
    ["get", "value", "@e1"],
    ["is", "checked", "@e1"],
  ]);
  await assert.rejects(f.call("click", { selector: ".duplicate" }), /Multiple/);
  await assert.rejects(f.call("click", { selector: "@e404" }), /Stale/);
  await assert.rejects(f.call("click", { selector: "#unknown" }), /unknown delivery/);
  assert.equal(f.calls.filter((call) => call.name === "agent_browser_click").length, 1);
});

test("demonstration pacing is opt-in and action timeouts never reach the MCP process", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  await f.call("workflow", {
    js: 'await tools.browser__type({selector:"input",text:"ok",demonstrate:true}); await tools.browser__click({selector:"button",timeoutMs:800,demonstrate:true})',
  });
  assert.equal(f.calls.find((call) => call.name === "agent_browser_type")?.arguments.delayMs, 35);
  assert.deepEqual(f.calls.at(-1)?.arguments, { selector: "button", human: true, session: "browser" });
  await f.call("workflow", {
    js: 'await tools.browser__click({selector:"#styled",demonstrate:true}); await tools.browser__scroll({amount:313,observe:true,demonstrate:true})',
  });
  assert.deepEqual(
    f.calls.filter((c) => c.name === "agent_browser_highlight").map((c) => c.arguments.selector),
    ["button"],
  );
  const scrolls = f.calls.filter((c) => c.name === "agent_browser_scroll");
  assert.ok(scrolls.length > 1);
  assert.equal(
    scrolls.reduce((sum, c) => sum + Number(c.arguments.amount), 0),
    313,
  );
  assert.equal(scrolls.filter((c) => c.arguments.observe).length, 1);
});

test("a stale locator cannot follow navigation or survive an intervening page operation", async () => {
  for (const read of ["", "await tools.browser__snapshot();"]) {
    const f = await fixture();
    await using resources = f.resources;
    await f.call("open", target);
    await assert.rejects(
      f.call("workflow", {
        js: `const target=await tools.browser__locate({role:"button",name:"Save",selector:"#changing"});
      ${read}
      await tools.browser__click(target)`,
      }),
      /browser__click did not complete/,
    );
    assert.equal(f.calls.filter((c) => c.name === "agent_browser_click").length, 0);
  }
});

test("cancellation while a button is disabled cannot leak a delayed or queued click", { timeout: 5000 }, async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  const program = f.call("workflow", {
    js: 'await tools.browser__click({selector:"#blocked"}); await tools.browser__click({selector:"#submit"})',
  });
  await f.waiting.promise;
  const queued = f.call("click", { selector: "#next" });
  f.lifetime.abort();
  await Promise.all([assert.rejects(program, /abort/iu), assert.rejects(queued, /abort/iu)]);
  assert.ok(!f.calls.some((c) => c.name === "agent_browser_click"));
});
