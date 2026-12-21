import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";

import catalog from "@agent-browser/sandbox/mcp-tools.json" with { type: "json" };
import { safeValidateTypes } from "@ai-sdk/provider-utils";
import { PluginUnavailableError } from "@repo/runtime-core";

import { instructions } from "../instructions.js";
import { screenshotImage } from "../lib/screenshot.js";
import { browserCalls, browserFixture, fixture } from "./testing.js";

const boundary = { nonce: "0123456789abcdef0123456789abcdef", origin: "https://example.com" };
const target = { url: "https://example.com/" };
const find = { locator: "role", name: "Save", action: "click", observe: true };

test("the model rejects a missing role value before dispatch, without changing valid arguments", async () => {
  const f = browserFixture();
  await using resources = new AsyncDisposableStack();
  const { manifests } = browserCalls(f.sandbox, resources, f.lifetime.signal);
  const schema = manifests.find((m) => m.name === "browser__find")!.tool!.inputSchema;
  assert.equal((await safeValidateTypes({ value: find, schema })).success, false);
  const value = { ...find, value: "button" };
  const result = await safeValidateTypes({ value, schema });
  assert.ok(result.success);
  assert.deepEqual(result.value, value);
  assert.equal(f.starts(), 0);
});

test("MCP request errors leave the current browser usable and never repeat an action", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  f.faults.push({ code: -32602, message: "value must be a string" }, { code: -32603, message: "request failed" });
  await assert.rejects(f.call("find", find), /value must be a string/);
  await assert.rejects(f.call("snapshot"), /request failed/);
  await f.call("find", { ...find, value: "button" });
  assert.equal(f.starts(), 1);
  assert.equal(f.stops(), 0);
  assert.deepEqual(
    f.calls.map((c) => c.name),
    ["agent_browser_open", "agent_browser_find", "agent_browser_snapshot", "agent_browser_find"],
  );
});

test("EOF after dispatch requires an explicit reopen in the same context, with one recovery per turn", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open_isolated", target);
  f.faults.push("eof");
  await assert.rejects(f.call("find", { ...find, value: "button" }), /browser__open_isolated/);
  await assert.rejects(f.call("snapshot"), /browser__open_isolated/);
  await assert.rejects(f.call("open", target), /browser__open_isolated/);
  assert.equal(f.starts(), 1);
  await f.call("open_isolated", target);
  await f.call("snapshot");
  f.faults.push("eof");
  await assert.rejects(f.call("snapshot"), (error) => {
    assert.ok(error instanceof PluginUnavailableError);
    assert.equal(error.issue.retryable, false);
    return true;
  });
  await assert.rejects(f.call("open_isolated", target), /ended/);
  assert.deepEqual(f.isolated, [true, true]);
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_find").length, 1);
  assert.equal(f.stops(), 2);
});

test("only an interrupted initialization can reconnect before sending the first command", async () => {
  const f = await fixture();
  await using resources = f.resources;
  f.faults.push("initialize-eof");
  await f.call("open", target);
  assert.equal(f.starts(), 2);
  assert.equal(f.stops(), 1);
  assert.deepEqual(
    f.calls.map((c) => c.name),
    ["agent_browser_open"],
  );
});

test("a failed recovery cannot start more controllers or fall back to another context", async () => {
  const f = await fixture();
  await using resources = f.resources;
  await f.call("open", target);
  f.faults.push("eof");
  await assert.rejects(f.call("snapshot"), /browser__open/);
  let attempts = 0;
  f.sandbox.start = async () => {
    attempts++;
    throw new Error("host unavailable");
  };
  await assert.rejects(f.call("open", target), PluginUnavailableError);
  await assert.rejects(f.call("open_isolated", target), PluginUnavailableError);
  assert.equal(attempts, 1);
});

test("a transport error inside a workflow preserves recovery guidance without replaying the child", async () => {
  const f = browserFixture();
  await using resources = new AsyncDisposableStack();
  const { call } = browserCalls(f.sandbox, resources, f.lifetime.signal);
  await call("open", target);
  f.faults.push("eof");
  await assert.rejects(call("workflow", { js: "return await tools.browser__snapshot()" }), /browser__open/);
  await call("open", target);
  assert.equal(f.starts(), 2);
  assert.equal(f.calls.filter((c) => c.name === "agent_browser_snapshot").length, 1);
});

test("a Chrome inventory failure inside a workflow withdraws the browser without exposing its endpoint", async () => {
  const f = browserFixture(undefined, true, "ws://127.0.0.1:1234/private");
  await using resources = new AsyncDisposableStack();
  const { call } = browserCalls(f.sandbox, resources, f.lifetime.signal);
  f.chrome.denied = false;
  await call("open", target);
  f.chrome.denied = true;
  await assert.rejects(call("workflow", { js: "return await tools.browser__tab_list()" }), (error: Error) => {
    assert.match(error.message, /ended/);
    assert.doesNotMatch(error.message, /private|127\.0\.0\.1/);
    return true;
  });
  await assert.rejects(call("open", target), /ended/);
  assert.equal(f.starts(), 1);
  assert.equal(f.stops(), 1);
});

test("a Chrome request error preserves the connection and a closed bridge cannot switch profiles", async () => {
  const endpoint = "ws://127.0.0.1:1234/private";
  const f = await fixture(undefined, true, endpoint);
  await using resources = f.resources;
  f.chrome.denied = false;
  f.faults.push({ code: -32602, message: "Invalid target " + endpoint });
  await assert.rejects(f.call("open", target), (error: Error) => {
    assert.doesNotMatch(error.message, /private|127\.0\.0\.1/);
    return true;
  });
  await f.call("open", target);
  assert.equal(f.starts(), 1);
  f.chrome.disconnected = true;
  const commands = f.calls.length;
  await assert.rejects(f.call("snapshot"), /browser__open/);
  const start = f.sandbox.start;
  f.sandbox.start = (signal) => start(signal, { isolated: true });
  await assert.rejects(f.call("open", target), PluginUnavailableError);
  assert.equal(f.calls.length, commands);
  assert.equal(f.stops(), 2);
});

test("exposes individual actions and points to the shared program runner", async () => {
  const f = await fixture();
  const files = readdirSync(new URL("../tools", import.meta.url)).map((file) => file.replace(/\.ts$/u, ""));
  assert.deepEqual(Object.keys(f.tools).sort(), files.sort());
  assert.equal(files.length, 43);
  for (const name of files) {
    const source = catalog.tools.find((t) => t.name === "agent_browser_" + (name === "open_isolated" ? "open" : name));
    assert.ok(source);
    const tool = f.tools[name]!;
    if (name === "screenshot") {
      assert.match(tool.description, /workspace_path/u);
      assert.doesNotMatch(tool.description, /only link/i);
      assert.match(tool.description, /review:true/u);
      assert.doesNotMatch(tool.description, /saved path/u);
    } else if (name === "open_isolated") assert.match(tool.description, /explicitly/u);
    else if (name === "open") assert.match(tool.description, /personal Chrome/u);
    else if (name === "snapshot") assert.match(tool.description, /no image/u);
    else if (name === "close") assert.match(tool.description, /ends the sandbox browser session/u);
    else if (name === "tab_list") assert.match(tool.description, /openedTabs.*activeTabId/u);
    else if (name === "tab_switch") assert.match(tool.description, /observed tabId/u);
    else if (name === "reload") assert.match(tool.description, /only when requested/);
    else if (name === "wait_for_load") assert.match(tool.description, /Verify the expected outcome/);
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
  assert.match(instructions, /workflow/u);
  for (const [, name] of instructions.matchAll(/`browser__([a-z_]+)`/gu)) assert.ok(name! in f.tools);
  assert.equal(f.starts(), 0);
  await f.resources.disposeAsync();
  assert.equal(f.releases(), 1);
});

test("opening a headless browser reports the lack of a visible sign-in window with the initial observation", async () => {
  for (const name of ["open", "open_isolated"]) {
    const f = await fixture();
    await using resources = f.resources;
    const receipt = await f.call(name, { url: target.url + "settings" });
    const output = f.tools[name]!.toModelOutput(receipt);
    assert.partialDeepStrictEqual(receipt, { browserContext: "headless" });
    assert.match(JSON.stringify(output), /headless/u);
    assert.match(JSON.stringify(output), /Settings/u);
    assert.equal(f.calls.length, 1);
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
    assert.doesNotMatch(JSON.stringify(f.tools[name]!.toModelOutput(receipt)), /workflow/u);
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
    assert.throws(
      () => f.tools.screenshot!.toModelOutput({ ...(result as object), _boundary: undefined }),
      /boundary/u,
    );
  } finally {
    await f.resources.disposeAsync();
  }
});

test("openers return only the page observation inside its trust boundary", async () => {
  const f = await fixture();
  await using resources = f.resources;
  const receipt = { _boundary: boundary, observation: { snapshot: { tree: "Untrusted", refs: {} } } };
  for (const name of ["open", "open_isolated"]) {
    const model = f.tools[name]!.toModelOutput(receipt);
    assert.equal(model.type, "text");
    assert.match(model.value, /Untrusted/u);
    assert.ok(model.value.endsWith("END_AGENT_BROWSER_PAGE_CONTENT nonce=" + boundary.nonce + " ---"));
    assert.deepEqual(model, f.tools.snapshot!.toModelOutput(receipt));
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
