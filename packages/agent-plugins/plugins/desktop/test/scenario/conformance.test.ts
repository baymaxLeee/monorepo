// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import assert from "node:assert/strict";
import test from "node:test";

import { fixture } from "../support/fixture.js";

const INPUTS = {
  status: {},
  check: { ref: "@s1:e1" },
  clear: { ref: "@s1:e1" },
  click: { ref: "@s1:e1" },
  clipboard_clear: {},
  clipboard_get: {},
  clipboard_set: { text: "-1" },
  close_app: { app: "Calculator" },
  collapse: { ref: "@s1:e1" },
  double_click: { ref: "@s1:e1" },
  drag: { from: "@s1:e1", to: "-10,40" },
  expand: { ref: "@s1:e1" },
  find: { app: "Calculator", role: "button", name: "7", exact: true, first: true },
  focus: { ref: "@s1:e1" },
  focus_window: { app: "Calculator" },
  get: { ref: "@s1:e1", property: "value" },
  hover: { target: "@s1:e1" },
  is: { ref: "@s1:e1", property: "enabled" },
  launch: { app: "Calculator", activate: true, timeout: 1000 },
  list_apps: { app: "Calc" },
  list_displays: {},
  list_surfaces: { app: "Calculator" },
  list_windows: { app: "Calculator" },
  maximize: { app: "Calculator" },
  minimize: { app: "Calculator" },
  mouse_click: { xy: "-10,40", button: "middle", count: 2 },
  mouse_move: { xy: "-10,40" },
  mouse_wheel: { xy: "-10,40", dy: -3, dx: -2 },
  move_window: { app: "Calculator", x: -100, y: 20 },
  press: { combo: "cmd+s", app: "Calculator" },
  resize_window: { app: "Calculator", width: 800, height: 600 },
  restore: { app: "Calculator" },
  right_click: { ref: "@s1:e1" },
  screenshot: { app: "Calculator" },
  scroll: { ref: "@s1:e1", direction: "up", amount: 2 },
  scroll_to: { ref: "@s1:e1" },
  select: { ref: "@s1:e1", value: "--none--" },
  set_value: { ref: "@s1:e1", value: "-1" },
  snapshot: {
    app: "Calculator",
    skeleton: true,
    maxDepth: 3,
    includeBounds: true,
    timeoutMs: 1000,
  },
  toggle: { ref: "@s1:e1" },
  triple_click: { ref: "@s1:e1" },
  type: { ref: "@s1:e1", text: "-1" },
  uncheck: { ref: "@s1:e1" },
  wait: { condition: "element", target: "@s1:e1", predicate: "value", value: "-1" },
};

test("single desktop actions dispatch once to the matching native tool", async () => {
  const f = fixture();
  await using resources = f.resources;
  assert.deepEqual([...Object.keys(INPUTS), "sequence"].sort(), Object.keys(f.tools).sort());
  assert.equal(f.starts(), 0);
  for (const [name, input] of Object.entries(INPUTS)) {
    await f.call(name, input);
    assert.equal(f.calls.at(-1)?.name, "desktop_" + name);
  }
  assert.equal(f.starts(), 1);
  assert.equal(f.calls.length, 44);
  const args = Object.fromEntries(f.calls.map((call) => [call.name, call.arguments]));
  assert.deepEqual(args.desktop_launch, INPUTS.launch);
  assert.deepEqual(args.desktop_click, { ref_id: "@s1:e1" });
  assert.deepEqual(args.desktop_drag, { from: "@s1:e1", to_xy: "-10,40" });
  assert.deepEqual(args.desktop_hover, { ref_id: "@s1:e1" });
  assert.deepEqual(args.desktop_mouse_wheel, { x: -10, y: 40, dx: -2, dy: -3 });
  assert.deepEqual(args.desktop_wait, { element: "@s1:e1", predicate: "value", value: "-1" });
  assert.deepEqual(args.desktop_snapshot, {
    app: "Calculator",
    skeleton: true,
    interactive_only: true,
    compact: true,
    max_depth: 3,
    include_bounds: true,
    timeout_ms: 1000,
  });
});
