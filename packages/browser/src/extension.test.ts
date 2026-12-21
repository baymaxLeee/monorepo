// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";

import { AGENT_BROWSER_SANDBOX_VERSION } from "@agent-browser/sandbox";
import catalog from "@agent-browser/sandbox/mcp-tools.json" with { type: "json" };

import { browserExtension, type BrowserSandbox } from "./index.js";
import { inspection, instructions } from "./instructions.js";
import { screenshotImage } from "./lib/screenshot.js";

const boundary = { nonce: "0123456789abcdef0123456789abcdef", origin: "https://example.com" };
const target = { url: "https://example.com/" };
// Drive the official process client. One fixture is one isolated guest.
async function fixture(version = AGENT_BROWSER_SANDBOX_VERSION, headed = false, cdpEndpoint?: string) {
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  const statusTexts: string[] = [];
  const languages: (string | null)[] = [];
  const snapshots: unknown[] = [];
  let stops = 0;
  const waiting = Promise.withResolvers<void>();
  const lifetime = new AbortController();
  const reply = (name: string, args: Record<string, unknown>): unknown => {
    if (cdpEndpoint && name === "agent_browser_tab_list")
      return { isError: true, content: [{ type: "text", text: "Connection refused " + cdpEndpoint }] };
    if (name === "agent_browser_batch") {
      const commands = args.commands as string[][];
      if (commands.some((args) => args[2] === "#blocked")) waiting.resolve();
      const response = commands.map(([, field, selector], index) => {
        const success = selector !== "@e404";
        const value = {
          count: selector === ".duplicate" ? 2 : 1,
          box: { x: 1, y: 2, width: 10, height: 14 },
          styles: { "text-overflow": "ellipsis", width: "10px", "background-image": "private" },
          attr: { value: selector === "#styled" ? "outline:solid" : null },
          enabled: selector !== "#blocked",
          visible: true,
          value: "example draft",
          checked: false,
          text: field === "text" && selector === "#status" ? statusTexts.shift() : "Example",
        }[field];
        const result = field === "box" || field === "attr" ? value : { [field]: value };
        return {
          index,
          success,
          result: success ? { ...(result as object), lifecycle: { endpoint: "private" } } : null,
        };
      });
      return { structuredContent: { response } };
    }
    if (name === "agent_browser_click" && args.selector === "#unknown")
      return { isError: true, content: [{ type: "text", text: "unknown delivery" }] };
    if (name === "agent_browser_open" && args.url === target.url + "settings" && args.observe) {
      const snapshot = { tree: 'button "Settings" [ref=e12]', refs: { e12: { role: "button", name: "Settings" } } };
      return {
        structuredContent: { response: { data: { title: "Example", observation: { snapshot } }, _boundary: boundary } },
      };
    }
    if (name === "agent_browser_get_attr" && args.name === "lang") {
      const value = languages.length ? languages.shift() : "en";
      return { structuredContent: { response: { data: { value }, _boundary: boundary } } };
    }
    if (name === "agent_browser_snapshot" && args.selector === "#many") {
      const refs = Object.fromEntries(
        Array.from({ length: 43 }, (_, i) => ["e" + i, { role: "button", name: "Save" }]),
      );
      return { structuredContent: { response: { data: { snapshot: "Static labels", refs }, _boundary: boundary } } };
    }
    if (name === "agent_browser_dialog_status") {
      const data = { hasDialog: true, type: "confirm", message: "Remove QA?", defaultPrompt: "private" };
      return { structuredContent: { response: { data, _boundary: boundary } } };
    }
    if (name === "agent_browser_dialog_accept" || name === "agent_browser_dialog_dismiss") {
      const data = { handled: true, accepted: name === "agent_browser_dialog_accept" };
      return { structuredContent: { response: { data, _boundary: boundary } } };
    }
    if (name === "agent_browser_snapshot" && args.selector === "#changing") {
      const first = calls.filter((c) => c.name === name).length === 1;
      return {
        structuredContent: {
          response: {
            data: {
              origin: first ? target.url : target.url + "other",
              snapshot: "Page",
              refs: { [first ? "e404" : "e1"]: { role: "button", name: "Save" } },
            },
            _boundary: boundary,
          },
        },
      };
    }
    if (name === "agent_browser_snapshot" && snapshots.length) {
      const snapshot = snapshots.shift() as { refs?: unknown };
      return {
        structuredContent: { response: { data: { snapshot, refs: snapshot.refs ?? {} }, _boundary: boundary } },
      };
    }
    if (name === "agent_browser_snapshot")
      return {
        structuredContent: {
          response: {
            data: { title: "Example", snapshot: "Example", refs: { e1: { name: "Save", role: "button" } } },
            _boundary: boundary,
          },
        },
      };
    if (name === "agent_browser_get_box" && args.selector === "[role=dialog]")
      return { isError: true, content: [{ type: "text", text: "Untrusted page error" }] };
    if (name === "agent_browser_wait_ms" || args.selector === "#loading") {
      waiting.resolve();
      return;
    }
    const data = name === "agent_browser_screenshot" ? { path: "/tmp/capture.png" } : { title: "Example" };
    return {
      structuredContent: { response: { data, _boundary: name === "agent_browser_get_title" ? undefined : boundary } },
      content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
    };
  };
  let starts = 0;
  let releases = 0;
  const published: string[] = [];
  const sandbox: BrowserSandbox = {
    async publishScreenshot({ filename, bytes, toolCallId }, signal) {
      signal.throwIfAborted();
      assert.equal(toolCallId, "fixture-call");
      assert.equal(Buffer.from(bytes).toString("base64"), "iVBORw0KGgo=");
      published.push(filename);
      return { workspace_path: filename };
    },
    headed,
    async start(_signal, options) {
      starts++;
      const stopped = Promise.withResolvers<{ exitCode: number }>();
      let out!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          out = controller;
        },
      });
      let closed = false;
      const end = () => {
        if (closed) return;
        closed = true;
        stops++;
        out.close();
        stopped.resolve({ exitCode: 0 });
      };
      return {
        cdpEndpoint: options?.isolated ? undefined : cdpEndpoint,
        stdout,
        wait: () => stopped.promise,
        kill: async () => end(),
        stdin: new WritableStream<Uint8Array>({
          write(chunk) {
            const request = JSON.parse(new TextDecoder().decode(chunk));
            if (request.method === "notifications/initialized") return;
            if (request.method === "tools/call") calls.push(request.params);
            const result =
              request.method === "initialize"
                ? { serverInfo: { name: "agent-browser", version } }
                : reply(request.params.name, request.params.arguments);
            if (result)
              out.enqueue(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n"));
          },
          close: end,
        }),
      };
    },
    async uploadFiles() {
      throw new Error("unavailable");
    },
    async dispose() {
      releases++;
    },
  };
  const resources = new AsyncDisposableStack();
  const session = browserExtension.activate(sandbox, resources, lifetime.signal);
  const tools = Object.fromEntries(browserExtension.tools.map((tool) => [tool.name, tool]));
  const call = async (name: string, input: Record<string, unknown> = {}, reportProgress?: (value: unknown) => void) =>
    tools[name]!.execute(input, session, lifetime.signal, { toolCallId: "fixture-call", reportProgress });
  return {
    resources,
    sandbox,
    published,
    statusTexts,
    languages,
    snapshots,
    calls,
    tools,
    call,
    waiting,
    lifetime,
    starts: () => starts,
    stops: () => stops,
    releases: () => releases,
  };
}

test("offers one program for page interactions and keeps individual actions discoverable", async () => {
  const f = await fixture();
  const files = readdirSync(new URL("./tools", import.meta.url)).map((file) => file.replace(/\.ts$/u, ""));
  assert.deepEqual(Object.keys(f.tools).sort(), files.sort());
  assert.equal(files.length, 44);
  assert.deepEqual(
    files.filter((name) => !f.tools[name]!.deferred),
    ["close", "code_mode", "open", "open_isolated", "read", "screenshot", "snapshot"],
  );
  for (const name of files) {
    if (name === "code_mode") continue;
    const source = catalog.tools.find((t) => t.name === "agent_browser_" + (name === "open_isolated" ? "open" : name));
    assert.ok(source);
    const tool = f.tools[name]!;
    if (name === "screenshot") {
      assert.match(tool.description, /workspace_path/u);
      assert.doesNotMatch(tool.description, /saved path/u);
    } else if (name === "open_isolated") assert.match(tool.description, /explicitly/u);
    else if (name === "open") assert.match(tool.description, /personal Chrome/u);
    else if (name === "snapshot") assert.match(tool.description, /no image/u);
    else assert.equal(tool.description, source.description);
    const schema = tool.inputSchema;
    for (const hidden of [
      "session",
      "allowedDomains",
      "isolated",
      "extraArgs",
      "path",
      "screenshotDir",
      "webmcp",
      "relaunch",
      "headed",
      "restore",
      "capture",
      "all",
    ]) {
      assert.ok(!(hidden in schema.properties!), name + " leaked " + hidden);
    }
  }
  for (const prompt of [instructions, inspection]) {
    assert.match(prompt, /browser__code_mode/u);
    for (const [, name] of prompt.matchAll(/`browser__([a-z_]+)`/gu)) assert.ok(name! in f.tools);
  }
  assert.equal(f.starts(), 0);
  await f.resources.disposeAsync();
  assert.equal(f.releases(), 1);
});

test("inspection reports group evidence by finding and identify the view and locale", () => {
  assert.match(inspection, /each confirmed issue a short heading/iu);
  assert.match(inspection, /each issue with the relevant screenshot links.*workspace_path/iu);
  assert.match(inspection, /label each view and locale/iu);
  assert.match(instructions, /descriptive link \[[^\]]+\]\(workspace_path\) with the corresponding result/iu);
});

test("the program advertises callable signatures and only exposes browser methods from the same catalog", async () => {
  const f = await fixture();
  try {
    const { description } = f.tools.code_mode!;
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
      (error: Error) => !error.message.includes("Example") && error.message.includes("browser__code_mode"),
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
    const { description } = f.tools.code_mode!;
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
      const schema = f.tools[name]!.inputSchema.properties!;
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

test("a headed sandbox keeps the page rendering when minimized without exposing tab policy", async () => {
  const f = await fixture(undefined, true);
  try {
    await f.call("open", target);
    await f.call("snapshot");
    await f.call("tab_new");
    await f.call("tab_switch", { tab: "t1" });
    assert.equal(f.tools.tab_keep, undefined);
    assert.deepEqual(
      f.calls.map((c) => c.name),
      [
        "agent_browser_open",
        "agent_browser_tab_keep",
        "agent_browser_snapshot",
        "agent_browser_tab_new",
        "agent_browser_tab_keep",
        "agent_browser_tab_switch",
        "agent_browser_tab_keep",
      ],
    );
    assert.deepEqual(f.calls.at(-1)?.arguments, { session: "browser", keep: "live" });
  } finally {
    await f.resources.disposeAsync();
  }
});

test("a failed host lookup does not poison an explicitly isolated open in the same turn", async () => {
  const f = await fixture(undefined, true);
  const start = f.sandbox.start;
  const lookup = new Error("Chrome discovery failed");
  f.sandbox.start = (signal, options) => {
    if (!options?.isolated) return Promise.reject(lookup);
    return start(signal, options);
  };
  try {
    await assert.rejects(f.call("open", target), lookup);
    assert.equal(f.starts(), 0);
    const opened = await f.call("open_isolated", target);
    assert.deepEqual(opened, { title: "Example", _boundary: boundary, browserContext: "temporary" });
    assert.equal(f.starts(), 1);
  } finally {
    await f.resources.disposeAsync();
  }
});

test("a denied Chrome connection is released without exposing the endpoint, prompting again or launching a private browser", async () => {
  const f = await fixture(undefined, true, "ws://127.0.0.1:1234/devtools/browser/private");
  try {
    await assert.rejects(f.call("open", target), (error: Error) => {
      assert.match(error.message, /remote-debugging/u);
      assert.doesNotMatch(error.message, /private|127\.0\.0\.1/u);
      return true;
    });
    assert.equal(f.stops(), 1);
    await assert.rejects(f.call("open", target), /ended/u);
    assert.deepEqual(
      f.calls.map((c) => c.name),
      ["agent_browser_tab_list"],
    );
  } finally {
    await f.resources.disposeAsync();
  }
});

test("only a request for isolation can opt out of the host browser and no attachment option reaches the CLI", async () => {
  const f = await fixture(undefined, true, "ws://127.0.0.1:1234/devtools/browser/private");
  try {
    await assert.rejects(f.call("open", { ...target, isolated: true }), /unsupported/iu);
    await assert.rejects(f.call("open_isolated", { ...target, cdpEndpoint: "invalid", pinTab: true }), /unsupported/iu);
    assert.equal(f.starts(), 0);
    const result = await f.call("open_isolated", target);
    assert.deepEqual(f.calls[0]?.arguments, { ...target, observe: true, session: "browser" });
    assert.deepEqual(result, { title: "Example", _boundary: boundary, browserContext: "temporary" });
  } finally {
    await f.resources.disposeAsync();
  }
});

test("model input cannot replace launch policy, an upload source or another session", async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.call("snapshot"), /open/u);
    for (const url of ["file:///etc/hosts", "javascript:alert(1)", "https://user:pass@example.com/"])
      await assert.rejects(f.call("open", { url }), /HTTP/u);
    assert.equal(f.starts(), 0);
    await assert.rejects(
      f.call("open", { ...target, session: "user", extraArgs: ["--help"], relaunch: true, unknown: true }),
      /unsupported/iu,
    );
    assert.equal(f.starts(), 0);
    await f.call("open", target);
    await assert.rejects(f.call("upload", { files: ["bad"] }), /unavailable/u);
    await f.call("close", { all: true });
    await assert.rejects(f.call("snapshot"), /open/u);
    assert.deepEqual(f.calls, [
      { name: "agent_browser_open", arguments: { ...target, observe: true, session: "browser" } },
      { name: "agent_browser_close", arguments: { session: "browser" } },
    ]);
  } finally {
    await f.resources.disposeAsync();
  }
});

test("navigation can explicitly skip the initial observation", async () => {
  for (const name of ["open", "open_isolated"]) {
    const f = await fixture();
    await using resources = f.resources;
    const receipt = await f.call(name, { url: target.url + "settings", observe: false });
    assert.doesNotMatch(JSON.stringify(f.tools[name]!.toModelOutput(receipt)), /browser__code_mode/u);
    assert.deepEqual(f.calls[0]?.arguments, { url: target.url + "settings", observe: false, session: "browser" });
    assert.equal(f.calls.length, 1);
  }
});

test("ordinary screenshots keep pixels out of model output and preserve the page boundary", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    const result = (await f.call("screenshot")) as Record<string, unknown>;
    assert.equal(f.published.length, 1);
    assert.deepEqual(result.files, [{ workspace_path: f.published[0] }]);
    assert.doesNotMatch(JSON.stringify(result), /iVBOR|capture.png|imageDataUrl/);
    assert.equal(result.path, undefined);
    const model = f.tools.screenshot!.toModelOutput(result);
    assert.equal(model.type, "text");
    assert.ok(model.value.includes("END_AGENT_BROWSER_PAGE_CONTENT nonce=" + boundary.nonce));
    assert.ok(model.value.includes(f.published[0]!));
    assert.doesNotMatch(model.value, /iVBOR|capture.png/u);
    await assert.rejects(f.call("get_title"), /boundary/u);
  } finally {
    await f.resources.disposeAsync();
  }
});

test("review delivers only the published path to the UI and the same capture as a native model file", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    const result = await f.call("screenshot", { review: true, selector: "#save", format: "png" });
    assert.deepEqual(f.calls.at(-1)?.arguments, { session: "browser", selector: "#save", format: "png" });
    assert.equal(f.published.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /iVBOR|capture.png|imageDataUrl/);
    const out = f.tools.screenshot!.toModelOutput(result);
    assert.equal(out.type, "content");
    assert.equal(out.value.length, 2);
    const [summary, image] = out.value;
    assert.equal(summary?.type, "text");
    assert.match(summary.text, /AGENT_BROWSER_PAGE_CONTENT/u);
    assert.ok(summary.text.includes(f.published[0]!));
    assert.ok(summary.text.includes("END_AGENT_BROWSER_PAGE_CONTENT nonce=" + boundary.nonce));
    assert.doesNotMatch(summary.text, /capture.png|iVBOR|reply now/u);
    assert.deepEqual(image, { type: "file", mediaType: "image/png", data: { type: "data", data: "iVBORw0KGgo=" } });
    assert.throws(() => f.tools.screenshot!.toModelOutput({ ...result, _boundary: undefined }), /boundary/u);
  } finally {
    await f.resources.disposeAsync();
  }
});

test("both openers give the model a fixed example outside page data, without changing the receipt", async () => {
  const f = await fixture();
  await using resources = f.resources;
  const receipt = { _boundary: boundary, observation: { snapshot: { tree: "Untrusted", refs: {} } } };
  for (const name of ["open", "open_isolated"]) {
    const model = f.tools[name]!.toModelOutput(receipt);
    assert.equal(model.type, "text");
    const [page, example] = model.value.split("END_AGENT_BROWSER_PAGE_CONTENT nonce=" + boundary.nonce + " ---");
    assert.match(page!, /Untrusted/u);
    assert.ok(example?.includes("browser__code_mode"));
    assert.doesNotMatch(example, /Untrusted/u);
    const other = f.tools[name]!.toModelOutput({ ...receipt, observation: { snapshot: { tree: "Different" } } });
    assert.equal(other.type, "text");
    assert.ok(other.value.endsWith(example));
  }
  assert.doesNotMatch(JSON.stringify(receipt), /browser__code_mode/u);
  assert.doesNotMatch(JSON.stringify(f.tools.snapshot!.toModelOutput(receipt)), /browser__code_mode/u);
});

test("the opening menu example uses new refs at each step in a single program", async () => {
  const f = await fixture();
  await using resources = f.resources;
  const model = f.tools.open!.toModelOutput(await f.call("open", { url: target.url + "settings" }));
  assert.equal(model.type, "text");
  const line = model.value.split("\n").find((l) => l.startsWith('{"js":'));
  assert.ok(line);
  for (const [i, role, name] of [
    [7, "button", "Menu"],
    [19, "menuitem", "Reports"],
    [23, "tab", "Recent"],
    [30, "heading", "Last week"],
  ] as const) {
    f.snapshots.push({ kind: "full", revision: i, tree: name, refs: { ["e" + i]: { role, name } } });
  }
  const output = await f.call("code_mode", JSON.parse(line));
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
  const model = f.tools.open!.toModelOutput(await f.call("open", { url: target.url + "settings" }));
  assert.equal(model.type, "text");
  const line = model.value.split("\n").find((l) => l.startsWith('{"js":'));
  assert.ok(line);
  const reports = { role: "menuitem", name: "Reports" };
  f.snapshots.push(
    { kind: "full", revision: 1, tree: "Menu", refs: { e7: { role: "button", name: "Menu" } } },
    { kind: "full", revision: 2, tree: "Reports", refs: { e8: reports, e9: reports } },
  );
  await assert.rejects(f.call("code_mode", JSON.parse(line)), /Completed 2 actions: locate, click.*Multiple elements/u);
  assert.deepEqual(
    f.calls.filter((c) => c.name === "agent_browser_click").map((c) => c.arguments.selector),
    ["@e7"],
  );
});

test("the opening example runs through a re-render and waits for the locale before measuring", async () => {
  const f = await fixture();
  await using resources = f.resources;
  const model = f.tools.open!.toModelOutput(await f.call("open", { url: target.url + "settings" }));
  assert.equal(model.type, "text");
  const input = model.value.split("\n").findLast((line) => line.startsWith('{"js":'));
  assert.ok(input, "the opening result needs an executable walkthrough");
  const { js } = JSON.parse(input) as { js: string };
  f.languages.push("zh", "zh", null, "english", "en-CA");
  f.snapshots.push(
    { kind: "full", revision: 1, tree: "设置", refs: { e8: { role: "combobox", name: "语言" } } },
    { kind: "full", revision: 2, tree: "Settings", refs: { e23: { role: "button", name: "Close" } } },
  );
  const output = await f.call("code_mode", { js });
  assert.partialDeepStrictEqual(output, {
    steps: ["click", "inspect_view", "select", "inspect_view"],
    result: { lang: "en-CA", buttons: [{ selector: "@e23", name: "Close", box: { width: 10 } }] },
  });
  const actions = f.calls.filter((c) => ["agent_browser_click", "agent_browser_select"].includes(c.name));
  assert.equal(actions.length, 2);
  assert.partialDeepStrictEqual(actions[1]!.arguments, { selector: "@e8", by: "label", values: ["English"] });
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_snapshot").length, 2);
  assert.equal(f.languages.length, 0);

  for (const refs of [{}, { e8: { role: "combobox", name: "Language" }, e9: { role: "combobox", name: "Language" } }]) {
    f.snapshots.push({ kind: "full", revision: 3, tree: "Settings", refs });
    assert.partialDeepStrictEqual(await f.call("code_mode", { js }), { steps: ["click", "inspect_view"] });
  }
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_select").length, 1);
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

test("rejects CLI version drift before navigation", async () => {
  const f = await fixture("0.0.0");
  try {
    await assert.rejects(f.call("open", target), /versions/u);
    assert.equal(f.calls.length, 0);
  } finally {
    await f.resources.disposeAsync();
  }
});

test("close releases the server immediately and a later open starts a fresh one", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    await f.call("close");
    assert.equal(f.stops(), 1);
    await f.call("open", target);
    assert.equal(f.starts(), 2);
  } finally {
    await f.resources.disposeAsync();
  }
  assert.equal(f.stops(), 2);
});

test("cancelling a pending call disposes only its own process and drops queued actions", async () => {
  const first = await fixture();
  const second = await fixture();
  try {
    await Promise.all([first.call("open", target), second.call("open", target)]);
    const waiting = first.call("wait_ms", { ms: 10000 });
    await first.waiting.promise;
    const queued = first.call("click", { selector: "button" });
    first.lifetime.abort();
    await Promise.allSettled([waiting, queued]);
    assert.equal(first.calls.length, 2);
    assert.equal(((await second.call("snapshot")) as { title: string }).title, "Example");
    assert.equal(second.starts(), 1);
  } finally {
    await Promise.all([first.resources.disposeAsync(), second.resources.disposeAsync()]);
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
    const model = f.tools.code_mode!.toModelOutput(output);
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
    demonstrate: true,
    js: 'await tools.type({selector:"input",text:"ok"}); await tools.click({selector:"button",timeoutMs:800})',
  });
  assert.equal(f.calls.find((call) => call.name === "agent_browser_type")?.arguments.delayMs, 35);
  assert.deepEqual(f.calls.at(-1)?.arguments, { selector: "button", human: true, session: "browser" });
  await f.call("code_mode", {
    demonstrate: true,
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

test("a failed publication cannot claim delivery or trigger a second capture", async () => {
  const f = await fixture();
  try {
    await f.call("open", target);
    f.sandbox.publishScreenshot = async () => {
      throw new Error("publication failed");
    };
    await assert.rejects(f.call("screenshot", { review: true }), /publication failed/);
    assert.equal(f.calls.filter((item) => item.name === "agent_browser_screenshot").length, 1);
  } finally {
    await f.resources.disposeAsync();
  }
});

test("rejects an oversized, malformed or mislabeled capture before publication", () => {
  for (const data of [
    "%%%",
    "iVBORw0KGgo",
    "iVBORw0KGgo=" + "A".repeat(6 * 1024 * 1024),
    Buffer.from("page text").toString("base64"),
  ]) {
    const block = { type: "image", mimeType: "image/png", data };
    assert.throws(() => screenshotImage([block]), /screenshot/iu);
  }
  const jpeg = { type: "image", mimeType: "image/jpeg", data: "iVBORw0KGgo=" };
  assert.throws(() => screenshotImage([jpeg]), /screenshot/iu);
});
