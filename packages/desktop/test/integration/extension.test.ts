// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";

import { desktopExtension } from "../../src/index.js";
import { fixture } from "../support/fixture.js";

test("ships all desktop tools", () => {
  const tools = Object.fromEntries(desktopExtension.tools.map((tool) => [tool.name, tool]));
  assert.equal(desktopExtension.tools.length, 45);
  const files = readdirSync(new URL("../../src/tools", import.meta.url)).map((f) => f.replace(/\.ts$/, ""));
  assert.deepEqual(Object.keys(tools).sort(), files.sort());
});

test("activation keeps consent rules and leaves operation details on the requested tool", () => {
  const { instructions, tools } = desktopExtension;
  assert.match(instructions, /desktop__status/);
  assert.match(instructions, /clipboard.*screenshot.*request/i);
  assert.doesNotMatch(instructions, /window\.app_name|identity_unproven|workspace_path|STALE_REF/);
  const descriptions = new Map(tools.map(({ name, description }) => [name, description]));
  assert.match(descriptions.get("launch")!, /window\.app_name/);
  assert.match(descriptions.get("snapshot")!, /identity_unproven/);
  assert.match(descriptions.get("screenshot")!, /STALE_REF.*workspace_path/);
});

test("invalid calls and native-only options are rejected before starting the desktop", async () => {
  const f = fixture();
  await using resources = f.resources;
  for (const [tool, input] of [
    ["status", { computerId: "other" }],
    ["status", { screenshot: true }],
    ["launch", { app: "Calculator", host: "other" }],
    ["screenshot", { app: "Calculator", deviceId: "other" }],
    ["launch", { app: "/bin/sh" }],
    ["launch", { app: "file:///tmp/app" }],
    ["launch", { app: "Terminal", args: ["run.sh"] }],
    ["close_app", { app: "TextEdit", force: true }],
    ["screenshot", {}],
    ["screenshot", { screen: 0 }],
    ["launch", { app: "TextEdit", cwd: "/workspace" }],
    ["launch", { app: "TextEdit", env: ["HOME=/tmp"] }],
    ["launch", { app: "TextEdit", cdp: "http://example.com" }],
    ["screenshot", { output_path: "/workspace/screen.png" }],
    ["sequence", { app: "Calculator", buttons: ["7", "="] }],
    ["sequence", { app: "Calculator", windowId: "10", buttons: ["7", "="], command: "clipboard_get" }],
    ["press", { combo: "ctrl+s", force: true }],
    ["clipboard_set", { file_url: "file:///secret" }],
    ["wait", { condition: "window" }],
    ["wait", { condition: "time", ms: 1000, target: "unexpected" }],
    ["mouse_click", { xy: "hello" }],
    ["drag", { from: "bad", to: "1,2" }],
  ] as const)
    await assert.rejects(f.call(tool, input), { name: "ZodError" });
  assert.equal(f.starts(), 0);
  assert.deepEqual(f.permissions, []);
});

test("launches installed Mac applications by name or bundle identifier without shell flags", async () => {
  const f = fixture();
  await using resources = f.resources;
  for (const app of ["Calculator", "com.apple.TextEdit", "系统设置", "Visual Studio Code"]) {
    await f.call("launch", { app });
    assert.deepEqual(f.calls.at(-1)?.arguments, { app, activate: true });
  }
});

test("a stale ref retains the native refusal without replaying the click", async () => {
  const f = fixture();
  await using resources = f.resources;
  await assert.rejects(f.call("click", { ref: "@stale:e1" }), /STALE_REF[\s\S]*retry: unsafe/u);
  await f.call("snapshot");
  assert.deepEqual(
    f.calls.map((c) => c.name),
    ["desktop_status", "desktop_click", "desktop_snapshot"],
  );
  assert.equal(f.starts(), 1);
});

test("a mismatched CLI is closed before it executes a tool", async () => {
  const f = fixture("0.0.1");
  await assert.rejects(f.call("list_apps"), /version mismatch/u);
  await f.resources.disposeAsync();
  assert.equal(f.stops(), 1);
  assert.equal(f.calls.length, 0);
});

for (const method of ["abort", "dispose"])
  test(method + " interrupts in-flight and queued actions only for this control session", async () => {
    const f = fixture();
    const other = fixture();
    await using resources = other.resources;
    const blocked = f.call("wait", { condition: "time", ms: 30000 });
    const queued = f.call("click", { ref: "@s1:e1" });
    const checked = Promise.all([blocked, queued].map((result) => assert.rejects(result, { name: "AbortError" })));
    await f.waiting.promise;
    if (method === "abort") f.lifetime.abort();
    await f.resources.disposeAsync();
    await checked;
    assert.equal(f.stops(), 1);
    assert.deepEqual(
      f.calls.map((c) => c.name),
      ["desktop_status", "desktop_wait"],
    );
    await other.call("list_apps");
    assert.equal(other.stops(), 0);
  });

test("blocked Mac access cannot launch, read, click or capture, and permission checks expose no local paths", async () => {
  const access = { accessibility: "denied", screenRecording: "denied" };
  const f = fixture(undefined, access);
  await using resources = f.resources;
  await assert.rejects(f.call("launch", { app: "Calculator" }), /enable Accessibility for Comer/u);
  assert.deepEqual(f.permissions, ["accessibility"]);
  await assert.rejects(f.call("click", { ref: "@s1:e1" }), /enable Accessibility for Comer/u);
  const status = await f.call("status");
  assert.doesNotMatch(JSON.stringify(status), /secret|state_root/u);
  access.accessibility = "granted";
  await f.call("status");
  await assert.rejects(f.call("screenshot", { app: "Calculator" }), /Screen & System Audio Recording/u);
  await f.call("snapshot", { app: "Calculator" });
  assert.deepEqual(f.permissions, ["accessibility", "screenRecording"]);
  assert.deepEqual(
    f.calls.map((c) => c.name),
    ["desktop_status", "desktop_status", "desktop_status", "desktop_status", "desktop_status", "desktop_snapshot"],
  );
});

test("a status-first turn prompts once for the missing prerequisite even if the agent stops there", async () => {
  const access = { accessibility: "denied", screenRecording: "denied" };
  const f = fixture(undefined, access);
  await using resources = f.resources;
  await f.call("status");
  assert.deepEqual(f.permissions, ["accessibility"]);
  await f.call("status");
  assert.deepEqual(f.permissions, ["accessibility"]);
  access.accessibility = "granted";
  await f.call("status");
  await f.call("snapshot", { app: "Calculator" });
  assert.deepEqual(f.permissions, ["accessibility"]);
  const status = await f.call("status");
  assert.deepEqual(status, { platform: "macos", accessibility: "granted", screenRecording: "denied" });
  assert.deepEqual(f.permissions, ["accessibility"]);
  await assert.rejects(f.call("screenshot", { app: "Calculator" }), /Screen & System Audio Recording/u);
  assert.deepEqual(f.permissions, ["accessibility", "screenRecording"]);
  assert.ok(f.calls.every((call) => call.name !== "desktop_screenshot"));
  assert.ok(
    f.calls.filter((call) => call.name === "desktop_status").every((call) => Object.keys(call.arguments).length === 0),
  );
  access.screenRecording = "granted";
  await f.call("screenshot", { app: "Calculator" });
  assert.equal(f.calls.filter((call) => call.name === "desktop_screenshot").length, 1);
  assert.deepEqual(f.permissions, ["accessibility", "screenRecording"]);
});

test("an ordinary action after granting control rechecks a denied status and never prompts for recording", async () => {
  const access = { accessibility: "denied", screenRecording: "denied" };
  const f = fixture(undefined, access);
  await using resources = f.resources;
  await f.call("status");
  access.accessibility = "granted";
  await f.call("launch", { app: "Calculator" });
  await f.call("snapshot", { app: "Calculator" });
  assert.deepEqual(f.permissions, ["accessibility"]);
  assert.deepEqual(
    f.calls.map((call) => call.name),
    ["desktop_status", "desktop_status", "desktop_launch", "desktop_snapshot"],
  );
});

test("a recording grant before the first capture is honored without another prompt", async () => {
  const access = { accessibility: "granted", screenRecording: "denied" };
  const f = fixture(undefined, access);
  await using resources = f.resources;
  await f.call("status");
  access.screenRecording = "granted";
  await f.call("screenshot", { app: "Calculator" });
  assert.deepEqual(f.permissions, []);
  assert.deepEqual(
    f.calls.map((call) => call.name),
    ["desktop_status", "desktop_status", "desktop_screenshot"],
  );
});

test("a native denial after a grant rechecks the actual permission without replaying the click", async () => {
  const access = { accessibility: "granted", screenRecording: "granted" };
  const f = fixture(undefined, access);
  await using resources = f.resources;
  await f.call("status");
  access.accessibility = "denied";
  await assert.rejects(f.call("click", { ref: "@s1:e1" }), /PERM_DENIED/u);
  assert.deepEqual(f.permissions, ["accessibility"]);
  assert.deepEqual(
    f.calls.map((call) => call.name),
    ["desktop_status", "desktop_click", "desktop_status"],
  );
});

test("a sequence owns one queue slot, resolves every button afresh and stops at an ambiguous or changed window", async () => {
  const f = fixture();
  await using resources = f.resources;
  const window = { app: "Calculator", windowId: "10" };
  const result = f.call("sequence", { ...window, buttons: ["7", "×", "6", "="] });
  const next = f.call("list_apps");
  assert.equal(((await result) as { completed: number }).completed, 4);
  await next;
  assert.equal(f.calls.at(-1)?.name, "desktop_list_apps");
  const clicks = () => f.calls.filter((c) => c.name === "desktop_click").map((c) => c.arguments.ref_id);
  assert.deepEqual(clicks(), ["@s1:e1", "@s2:e2", "@s3:e3", "@s4:e4"]);
  await assert.rejects(f.call("sequence", { ...window, buttons: ["7", "duplicate", "="] }), /Completed 1 button/);
  await assert.rejects(f.call("sequence", { ...window, app: "Other", buttons: ["7"] }), /window changed/);
  assert.equal(clicks().length, 5);
});
