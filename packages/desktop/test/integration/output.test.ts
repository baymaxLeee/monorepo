// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import assert from "node:assert/strict";
import test from "node:test";

import { publishScreenshot, screenshotModelOutput } from "../../src/lib/screenshot.js";
import { fixture } from "../support/fixture.js";

test("publishes a Mac capture once and limits pixel data to the native model receipt", async () => {
  const f = fixture();
  await using resources = f.resources;
  const result = await f.call("screenshot", { app: "TextEdit" });
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
  const path = "screenshots/view.png";
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    width: 200,
    height: 120,
    files: [{ workspace_path: path }],
  });
  assert.ok("uiKind" in f.tools.screenshot && f.tools.screenshot.uiKind === "artifact");
  assert.deepEqual(
    f.captures.map((file) => Buffer.from(file).toString("base64")),
    [data],
  );
  assert.ok("toModelOutput" in f.tools.screenshot);
  assert.deepEqual(f.tools.screenshot.toModelOutput?.(result), {
    type: "content",
    value: [
      { type: "text", text: JSON.stringify({ workspace_path: path, width: 200, height: 120 }) },
      { type: "file", mediaType: "image/png", data: { type: "data", data } },
    ],
  });
});
test("a large PNG remains linkable without sending pixels, and invalid or cancelled screenshots never publish", async () => {
  const saved: Uint8Array[] = [];
  const host = {
    async start(): Promise<never> {
      throw new Error("Unexpected app access");
    },
    async publishScreenshot(bytes: Uint8Array) {
      saved.push(bytes);
      return { workspace_path: "screenshots/large.png" };
    },
  };
  const capture = (data: string, signal = new AbortController().signal) =>
    publishScreenshot(
      host,
      { width: 800, height: 600 },
      [{ type: "image", mimeType: "image/png", data }] as const,
      signal,
    );
  await assert.rejects(capture("bad"), /Invalid window screenshot/);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
  await assert.rejects(capture(png, AbortSignal.abort()), /abort/i);
  assert.equal(saved.length, 0);
  const result = await capture(png + "A".repeat(4 * 1024 * 1024));
  assert.equal(saved.length, 1);
  assert.deepEqual(result.files, [{ workspace_path: "screenshots/large.png" }]);
  const output = screenshotModelOutput(result);
  assert.equal(output.type, "text");
  assert.match(output.value, /large\.png.*\nPixels/u);
  assert.doesNotMatch(output.value, /iVBOR/u);
});
