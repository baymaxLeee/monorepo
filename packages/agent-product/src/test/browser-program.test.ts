// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import assert from "node:assert/strict";
import test from "node:test";

import { browserExtension } from "@repo/browser";

import { fixture } from "./browser-fixture.js";

const target = { url: "https://example.com/" };
const boundary = { nonce: "0123456789abcdef0123456789abcdef", origin: "https://example.com" };

test("the program advertises callable signatures and only exposes browser methods from the same catalog", async () => {
  const f = await fixture();
  try {
    const description = f.guide;
    assert.doesNotMatch(String(f.codeMode.tool!.description), /tools\.inspect_view/u);
    assert.match(description, /tools\.fill\(input: .*selector: string.*text: string/u);
    assert.match(description, /tools\.select\(input: .*values: string\[\]/u);
    assert.match(description, /tools\.wait_for_load\(input:/u);
    assert.match(description, /tools\.tab_list\(input\?:/u);
    assert.match(description, /tools\.tab_switch\(input: .*tab: string/u);
    assert.match(description, /tools\.wait_for_new_tab\(input: .*previous: string\[\]/u);
    assert.doesNotMatch(description, /tools\.tab_(close|new)\(/u);
    assert.match(description, /tools\.wait_for_view\(input: .*pending: string\[\]/u);
    assert.match(description, /tools\.inspect_view\(input\?: .*waitForLang\?: string.*elements:.*selector:string/u);
    assert.doesNotMatch(description, /tools\.wait_ms\(/u);
    assert.match(description, /tools\.search\(/u);
    assert.match(description, /tools\.is_checked\(input: .*checked: boolean/u);
    assert.match(description, /tools\.is_visible\(input: .*visible: boolean/u);
    assert.doesNotMatch(description, /tools\.get_box\(input:|waitTimeoutMs/u);
    assert.doesNotMatch(description, /tools\.(eval|upload|screenshot|open)\(input:|session\??:|extraArgs/u);
    await f.call("open", target);
    await assert.rejects(
      f.call("code_mode", { js: 'await tools.is({selector:"@e1",property:"visible"})' }),
      /tools\.is_visible.*tools\.is_checked/u,
    );
    const js = 'const out = await tools.eval({script:"document.body.innerText"}); return out;';
    await assert.rejects(f.call("code_mode", { js }), /tools\.eval.*tools\.snapshot/u);
    await assert.rejects(
      f.call("code_mode", { js: 'await tools["Example"]({})' }),
      (error: Error) => !error.message.includes("Example") && error.message.includes("code_mode"),
    );
    await assert.rejects(f.call("code_mode", { js: 'await tools.fill({selector:"@e1"})' }), /tools\.fill\(input:/u);
    assert.equal(f.calls.length, 1);
  } finally {
    await f.resources.disposeAsync();
  }
});

test("a single program can inspect markup, use a semantic locator and reload between checks", async () => {
  const f = await fixture();
  try {
    const description = f.guide;
    assert.match(description, /tools\.find\(input: .*locator: .*value: string/u);
    assert.match(description, /tools\.get_html\(input: .*html: string/u);
    assert.match(description, /tools\.reload\(input\?:/u);
    await f.call("open", target);
    const output = (await f.call("code_mode", {
      js: `await tools.get_html({selector:"main"});
        await tools.find({locator:"text",value:"Details",action:"click"});
        await tools.reload();
        return (await tools.snapshot()).snapshot;`,
    })) as { steps: string[] };
    assert.deepEqual(output.steps, ["get_html", "find", "reload", "snapshot"]);
    assert.deepEqual(f.calls[3], { name: "agent_browser_reload", arguments: { session: "browser" } });
    await assert.rejects(
      f.call("code_mode", { js: 'await tools.find({query:"Details"})' }),
      /locator: .*value: string/u,
    );
    assert.equal(f.calls.length, 5);
  } finally {
    await f.resources.disposeAsync();
  }
});

test("program search lists only allowed signatures and never operates the page", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    const output = (await f.call("code_mode", {
      js: 'return await tools.search({query:"get_box"})',
    })) as { result: { name: string; signature: string }[]; steps: string[] };
    assert.deepEqual(
      output.result.map((r) => r.name),
      ["get_box"],
    );
    assert.match(output.result[0]!.signature, /tools\.get_box\(input: .*width: number/u);
    assert.deepEqual(output.steps, []);
    const all = (await f.call("code_mode", {
      js: 'return (await tools.search({query:""})).map(item => item.name)',
    })) as { result: string[] };
    for (const name of ["get_value", "hover", "drag", "dblclick"]) assert.ok(all.result.includes(name));
    for (const name of ["eval", "upload", "open", "screenshot", "code_mode"]) assert.ok(!all.result.includes(name));
    assert.equal(f.calls.length, 1);
    await f.call("code_mode", { js: 'await tools.hover({selector:"@e2"})' });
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
    const output = await f.call("code_mode", {
      js: `await tools.click({selector:"#save"});
        return await tools.wait_for_change({selector:"#status",previous:"Editing",pending:["Saving","Syncing"]});`,
    });
    assert.partialDeepStrictEqual(output, { result: { text: outcome }, steps: ["click", "wait_for_change"] });
  }
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_click").length, 2);
  f.statusTexts.push("Saving");
  const firstChange = await f.call("code_mode", {
    js: 'return await tools.wait_for_change({selector:"#status",previous:"Editing"})',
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
    const output = await f.call("code_mode", {
      js: `await tools.click({selector:"button"});
        return await tools.wait_for_view({pending:["Saving","Syncing"], selector:"main"});`,
    });
    assert.partialDeepStrictEqual(output, {
      result: { snapshot: outcome, refs: { e8: { name: "Back" } } },
      steps: ["click", "wait_for_view"],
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
    await f.call("code_mode", { js: 'return await tools.wait_for_view({pending:["Loading"]})' }),
    { result: { snapshot: "Already finished" } },
  );
  await assert.rejects(
    f.call("code_mode", {
      js: 'await tools.wait_for_view({pending:["Example"],timeoutMs:100}); await tools.click({selector:"button"})',
    }),
    /Timed out/u,
  );
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_click").length, 2);
  await f.call("snapshot");
});

test("a pending status times out without dispatching the next action", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  await assert.rejects(
    f.call("code_mode", {
      js: `await tools.wait_for_change({selector:"output",previous:"Idle",pending:["Example"],timeoutMs:100});
        await tools.click({selector:"#next"});`,
    }),
    /Timed out waiting for page state/u,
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
      await f.call("code_mode", { js: `await tools.${name}(${JSON.stringify({ ...args, timeoutMs: 600 })})` });
      assert.deepEqual(f.calls.at(-1)?.arguments, { ...args, waitTimeoutMs: 600, session: "browser" });
    }
  } finally {
    await f.resources.disposeAsync();
  }
});

const menuProgram = `const path = [["button","Menu"],["menuitem","Reports"],["tab","Recent"]];
for (const [role,name] of path) await tools.click(await tools.locate({role,name}));
const view = await tools.inspect_view();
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
  const output = await f.call("code_mode", { js: menuProgram });
  assert.partialDeepStrictEqual(output, {
    steps: ["locate", "click", "locate", "click", "locate", "click", "inspect_view"],
    result: { headings: [{ name: "Last week" }] },
  });
  assert.deepEqual(
    f.calls.filter((c) => c.name === "agent_browser_click").map((c) => c.arguments.selector),
    ["@e7", "@e19", "@e23"],
  );
});

test("a pattern passed to locate stops before dispatch and suggests a guarded local lookup", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  const js = 'await tools.click(await tools.locate({role:"button",name:/private-label/}));';
  await assert.rejects(f.call("code_mode", { js }), (error: Error) => {
    assert.match(error.message, /tools\.locate.*literal.*inspect_view.*one match/u);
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
    f.call("code_mode", { js: menuProgram }),
    /Completed 2 actions: locate, click.*Multiple elements/u,
  );
  assert.deepEqual(
    f.calls.filter((c) => c.name === "agent_browser_click").map((c) => c.arguments.selector),
    ["@e7"],
  );
});

test("a locale mismatch stops before reading layout or repeating a selection", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  await assert.rejects(
    f.call("code_mode", {
      js: `await tools.click({selector:"@e1"});
        await tools.inspect_view({waitForLang:"en-GB", measure:true, timeoutMs:60});
        await tools.click({selector:"@e2"});`,
    }),
    /inspect_view.*Completed 1 actions: click.*Timed out/u,
  );
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_click").length, 1);
  assert.equal(
    f.calls.some((c) => c.name === "agent_browser_snapshot"),
    false,
  );
});

test("cancelling a language wait leaves the following action undispatched", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  const program = f.call(
    "code_mode",
    { js: 'await tools.inspect_view({waitForLang:"de"}); await tools.click({selector:"@e2"})' },
    (progress) => {
      if (progress && typeof progress === "object" && "message" in progress && progress.message === "等待内容更新")
        f.lifetime.abort();
    },
  );
  await assert.rejects(program, /abort/iu);
  assert.deepEqual(
    f.calls.map((call) => call.name),
    ["agent_browser_open", "agent_browser_get_attr"],
  );
});

test("inspection inventories all refs including duplicate names across read batches and keeps static text", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    const output = (await f.call("code_mode", {
      js: 'return await tools.inspect_view({selector:"#many",measure:true})',
    })) as { result: { snapshot: string; lang: string; elements: { selector: string; styles: unknown }[] } };
    assert.equal(output.result.lang, "en");
    assert.equal(output.result.snapshot, "Static labels");
    assert.deepEqual(
      output.result.elements.map((x) => x.selector),
      Array.from({ length: 43 }, (_, i) => "@e" + i),
    );
    assert.deepEqual(output.result.elements[42]?.styles, { width: "10px", "text-overflow": "ellipsis" });
    assert.equal(f.calls.filter((c) => c.name === "agent_browser_batch").length, 3);
    assert.ok(f.calls.some((c) => c.name === "agent_browser_snapshot" && c.arguments.interactive === false));
    assert.doesNotMatch(JSON.stringify(output.result), /private|lifecycle/u);
    await f.call("code_mode", { js: "return await tools.inspect_view()" });
    assert.equal(f.calls.filter((c) => c.name === "agent_browser_batch").length, 3);
  } finally {
    await f.resources.disposeAsync();
  }
});

test("native confirmations match the observed message before dispatch and never expose prompt defaults", async () => {
  const f = await fixture();
  try {
    await f.call("open_isolated", target);
    const current = await f.call("code_mode", { js: "return await tools.dialog_status()" });
    assert.doesNotMatch(JSON.stringify(current), /private/u);
    await assert.rejects(
      f.call("code_mode", {
        js: 'await tools.respond_dialog({message:"Other",accept:true})',
      }),
    );
    assert.equal(f.calls.at(-1)?.name, "agent_browser_dialog_status");
    for (const accept of [false, true]) {
      await f.call("code_mode", { js: 'await tools.respond_dialog({message:"Remove QA?",accept:' + accept + "})" });
    }
    assert.deepEqual(
      f.calls.map((c) => c.name).filter((n) => /dialog_(accept|dismiss)$/u.test(n)),
      ["agent_browser_dialog_dismiss", "agent_browser_dialog_accept"],
    );
    await assert.rejects(f.call("code_mode", { js: "await tools.dialog_accept({})" }));
    await assert.rejects(f.call("code_mode", { js: "await tools.set_viewport({width:-1,height:800})" }));
    assert.ok(!f.calls.some((c) => c.name === "agent_browser_set_viewport"));
  } finally {
    await f.resources.disposeAsync();
  }
});

test("one browser program branches, loops and reports only completed actions inside a fresh content boundary", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    const output = (await f.call("code_mode", {
      js: `const page = await tools.snapshot({});
        if (page.title !== "Example") return false;
        for (const text of ["one", "two"]) await tools.fill({ selector: "@e1", text });
        await tools.click({ selector: "@e2", observe: true });
        return page.title;`,
    })) as { result: string; steps: string[]; _boundary: typeof boundary };
    assert.equal(output.result, "Example");
    assert.deepEqual(output.steps, ["snapshot", "fill", "fill", "click"]);
    assert.notEqual(output._boundary.nonce, boundary.nonce);
    const model = await f.codeMode.tool!.toModelOutput!({
      input: { plugin: "browser@builtin" },
      output: { ok: true, status: "completed", data: output },
      toolCallId: "fixture-call",
    } as never);
    assert.equal(model.type, "text");
    assert.match(model.value, /AGENT_BROWSER_PAGE_CONTENT/u);
    assert.doesNotMatch(model.value, /_boundary|lifecycle/u);
    assert.deepEqual(
      f.calls
        .slice(1)
        .map((c) => c.name)
        .filter((name) => name !== "agent_browser_batch"),
      output.steps.map((s) => "agent_browser_" + s),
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
    await f.call("code_mode", { js: "await tools.snapshot(); return await tools.get_url();" });
    assert.deepEqual(f.calls.slice(1), [
      { name: "agent_browser_snapshot", arguments: { session: "browser" } },
      { name: "agent_browser_get_url", arguments: { session: "browser" } },
    ]);
    for (const js of ["await tools.scroll()", "await tools.fill()", "await tools.get_box()"])
      await assert.rejects(f.call("code_mode", { js }), /Expected tools\./u);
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
      'await tools.click({selector:"@e1",session:"other"})',
      'await tools.fill({selector:"@e1"})',
      "await tools.click({selector:42})",
      'await tools.eval({script:"1"})',
      'await tools.upload({selector:"input",files:["file"]})',
      "await tools.screenshot({})",
      'await tools.web_fetch({url:"https://example.com"})',
      'await tools.code_mode({js:"return 1"})',
    ])
      await assert.rejects(f.call("code_mode", { js }));
    assert.equal(f.calls.length, 1);
    await assert.rejects(
      f.call("code_mode", {
        js: 'await tools.click({selector:"@e1"}); try { await tools.get_title({}) } catch {} await tools.click({selector:"@e2"})',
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
      f.call("code_mode", {
        js: `await tools.select({selector:"@e4",by:"label",values:["English"]});
          await tools.snapshot({interactive:false});
          await tools.get_box({selector:"[role=dialog]"});
          await tools.click({selector:"@e5"});`,
      }),
      (error: Error) => {
        assert.match(error.message, /step 3 \(get_box\) failed/u);
        assert.match(error.message, /select, snapshot/u);
        assert.match(error.message, /tools\.get_count/u);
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
    const program = f.call("code_mode", {
      js: 'await tools.wait_for_selector({selector:"#loading"}); await tools.click({selector:"#submit"})',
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
      f.call("code_mode", { js: "const page = await tools.snapshot({}); throw new Error(page.title);" }),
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
    'await tools.read_elements({selectors:["--cdp"],fields:["box"]})',
    'await tools.read_elements({selectors:["#ok"],fields:["eval"]})',
    'await tools.read_elements({selectors:Array(21).fill("#ok"),fields:["text"]})',
    'await tools.batch({commands:[["eval","1"]]})',
  ])
    await assert.rejects(f.call("code_mode", { js }));
  assert.equal(f.calls.length, 1);
  const output = (await f.call("code_mode", {
    js: `const {selector}=await tools.locate({role:"button",name:"Save"});
    return await tools.read_elements({selectors:[selector,".duplicate","@e404"],fields:["visible","text"]});`,
  })) as { result: unknown };
  assert.deepEqual(output.result, [{ visible: true, text: "Example" }, null, null]);
  assert.equal(f.calls.filter((call) => call.name === "agent_browser_batch").length, 1);
  const values = await f.call("code_mode", {
    js: 'return await tools.read_elements({selectors:["@e1",".duplicate","@e404"],fields:["value","checked"]})',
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
  await f.call("code_mode", {
    options: { demonstrate: true },
    js: 'await tools.type({selector:"input",text:"ok"}); await tools.click({selector:"button",timeoutMs:800})',
  });
  assert.equal(f.calls.find((call) => call.name === "agent_browser_type")?.arguments.delayMs, 35);
  assert.deepEqual(f.calls.at(-1)?.arguments, { selector: "button", human: true, session: "browser" });
  await f.call("code_mode", {
    options: { demonstrate: true },
    js: 'await tools.click({selector:"#styled"}); await tools.scroll({amount:313,observe:true})',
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
  for (const read of ["", "await tools.snapshot();"]) {
    const f = await fixture();
    await using resources = f.resources;
    await f.call("open", target);
    await assert.rejects(
      f.call("code_mode", {
        js: `const target=await tools.locate({role:"button",name:"Save",selector:"#changing"});
      ${read}
      await tools.click(target)`,
      }),
      read ? /Stale ref/ : /page changed/,
    );
    assert.equal(f.calls.filter((c) => c.name === "agent_browser_click").length, 0);
  }
});

test("cancellation while a button is disabled cannot leak a delayed or queued click", { timeout: 5000 }, async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  const program = f.call("code_mode", {
    js: 'await tools.click({selector:"#blocked"}); await tools.click({selector:"#submit"})',
  });
  await f.waiting.promise;
  const queued = f.call("click", { selector: "#next" });
  f.lifetime.abort();
  await Promise.all([assert.rejects(program, /abort/iu), assert.rejects(queued, /abort/iu)]);
  assert.ok(!f.calls.some((c) => c.name === "agent_browser_click"));
});
