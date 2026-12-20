// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import assert from "node:assert/strict";
import test from "node:test";

import { inlineScreenshot, screenshotModelOutput } from "../../src/lib/screenshot.js";
import { fixture } from "../support/fixture.js";

test("returns a UI preview and a native model image without leaking the local path", async () => {
  const f = fixture();
  await using resources = f.resources;
  const result = await f.call("screenshot", { app: "TextEdit" });
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
  assert.deepEqual(result, { width: 200, height: 120, imageDataUrl: "data:image/png;base64," + data });
  assert.ok("toModelOutput" in f.tools.screenshot);
  assert.deepEqual(f.tools.screenshot.toModelOutput?.(result), {
    type: "content",
    value: [
      { type: "text", text: "Screenshot 200x120 captured." },
      { type: "file", mediaType: "image/png", data: { type: "data", data } },
    ],
  });
});
test("unreadable or oversized captures fall back to metadata", () => {
  for (const [data, why] of [
    ["bad", "unreadable"],
    ["iVBORw0KGgo" + "A".repeat(4 * 1024 * 1024), "too_large"],
  ]) {
    const image = { type: "image", mimeType: "image/png", data };
    const result = inlineScreenshot({ width: 800, height: 600 }, [image]);
    assert.deepEqual(result, { width: 800, height: 600, imageOmitted: why });
    const output = screenshotModelOutput(result);
    assert.equal(output.type, "text");
    assert.match(output.value, /snapshot/u);
  }
});
