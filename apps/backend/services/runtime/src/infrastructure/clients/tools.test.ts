import assert from "node:assert/strict";
import test from "node:test";

import { getServerSettings } from "../../config/server.js";
import { runMedia, search } from "./tools.js";

test("search, generation and cancellation use only the internal Tools address and grant", async (t) => {
  const settings = getServerSettings();
  const requests: string[] = [];
  const controller = new AbortController();
  const ownerRef = "c".repeat(64);
  const grant = "test-grant";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get("X-Caller-Service"), "runtime");
    assert.equal(headers.get("X-Internal-Token"), settings.internalApiToken);
    assert.equal(headers.get("X-Tool-Grant"), grant);
    assert.equal(headers.has("Authorization"), false);
    assert.equal(init.redirect, "error");
    requests.push(url);
    if (url.endsWith("/search")) return Response.json({ query: "query", untrusted: true, results: [] });
    assert.equal(JSON.parse(String(init.body)).ownerRef, ownerRef);
    if (url.endsWith("/generations")) {
      controller.abort();
      throw controller.signal.reason;
    }
    return Response.json({ status: "cancelled" });
  });
  await search(grant, { query: "query", max_results: 1 });
  await assert.rejects(
    runMedia(
      grant,
      {
        tool: "generate_images",
        ownerRef,
        input: { prompts: ["example"], resolution: "1K", aspect_ratio: "1:1", reference_paths: [] },
      },
      [],
      controller.signal,
    ),
    { name: "AbortError" },
  );
  assert.deepEqual(
    requests,
    ["/search", "/generations", "/generations/cancel"].map((path) => settings.toolsServiceUrl + path),
  );
});
