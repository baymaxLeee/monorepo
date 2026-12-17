import assert from "node:assert/strict";
import { promises as dns } from "node:dns";
import test from "node:test";

import { downloadMedia } from "./media-download.js";

test("rejects non-public media, credentials and non-HTTP schemes before dispatch", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => new Response(""));
  for (const url of [
    "http://localhost",
    "http://test.internal.",
    "http://127.1",
    "http://[::1]",
    "https://[::ffff:7f00:1]",
    "https://[::ffff:808:808]",
    "https://[fc00::1]",
    "http://169.254.169.254",
    "http://192.0.2.1",
    "https://x:y@example.org",
    "data:,ok",
  ]) {
    await assert.rejects(
      downloadMedia(url, undefined, async () => {}),
      /public HTTP/,
    );
  }
  assert.equal(request.mock.callCount(), 0);
});

test("a mixed public/private DNS answer is rejected by the socket connector on each attempt", async (t) => {
  const lookup = t.mock.method(dns.Resolver.prototype, "resolve4", async () => ["8.8.8.8", "127.0.0.1"]);
  t.mock.method(dns.Resolver.prototype, "resolve6", async () => []);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(
      downloadMedia("https://media.invalid/video", undefined, async () => assert.fail()),
      (err: unknown) => err instanceof Error && (err.cause as { code?: string })?.code === "hostname_unsafe",
    );
  }
  assert.equal(lookup.mock.callCount(), 2);
});

test("refuses redirects and cancels an oversized or unused body", async (t) => {
  const cancel = t.mock.fn();
  t.mock.method(globalThis, "fetch", async (_: URL, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    return new Response(new ReadableStream({ cancel }), {
      headers: { "Content-Length": String(512 * 1024 * 1024 + 1) },
    });
  });
  await assert.rejects(
    downloadMedia("https://media.invalid/video", undefined, async () => assert.fail()),
    /512 MiB/,
  );
  assert.equal(cancel.mock.callCount(), 1);
});

test("enforces the size limit while streaming an undeclared length", async (t) => {
  const chunk = new Uint8Array(1024 * 1024);
  let produced = 0;
  const cancel = t.mock.fn();
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            if (++produced > 514) controller.close();
            else controller.enqueue(chunk);
          },
          cancel,
        }),
      ),
  );
  let received = 0;
  await assert.rejects(
    downloadMedia("https://media.invalid/output", undefined, async (body) => {
      for await (const bytes of body) received += bytes.byteLength;
    }),
    /512 MiB/,
  );
  assert.equal(received, 512 * 1024 * 1024);
  assert.equal(cancel.mock.callCount(), 1);
});
