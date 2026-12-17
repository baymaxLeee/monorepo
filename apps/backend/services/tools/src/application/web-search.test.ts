import assert from "node:assert/strict";
import test from "node:test";

import { searchProviders } from "../infrastructure/clients/search.js";
import { webSearch } from "./web-search.js";

const input = { query: "news", max_results: 3 };
test("a stalled primary leaves time for fallback and caller cancellation ends the operation", async (t) => {
  const providers = searchProviders({ exaApiKey: "test", tavilyApiKey: "test" });
  const urls: string[] = [];
  const owner = new AbortController();
  const deadlines: AbortController[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const timeout = new AbortController();
    assert.equal(ms, deadlines.length === 0 ? 40000 : 20000);
    deadlines.push(timeout);
    return timeout.signal;
  });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    urls.push(url);
    if (url.includes("tavily")) return Response.json({ results: [{ title: "fallback" }] });
    return new Promise<Response>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    });
  });
  const pending = webSearch(providers, input, owner.signal);
  deadlines[1].abort(new DOMException("expired", "TimeoutError"));
  const result = await pending;
  assert.equal(result.results[0]?.title, "fallback");
  assert.equal(urls.length, 2);
  assert.ok(!deadlines[0].signal.aborted);
  owner.abort();
  await assert.rejects(webSearch(providers, input, owner.signal), { name: "AbortError" });
  assert.equal(urls.length, 2);
});

test("an in-flight caller abort never dispatches a fallback", async (t) => {
  const owner = new AbortController();
  const request = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    owner.abort();
    init.signal?.throwIfAborted();
  });
  await assert.rejects(webSearch(searchProviders({ exaApiKey: "a", tavilyApiKey: "b" }), input, owner.signal), {
    name: "AbortError",
  });
  assert.equal(request.mock.callCount(), 1);
});
