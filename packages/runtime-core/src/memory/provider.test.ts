// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import assert from "node:assert/strict";
import test from "node:test";

import { buildAgentToolRouter } from "../tools/core/catalog.js";
import { MemoryDocumentConflictError, type MemoryDocument, type MemoryDocumentBackend } from "./backend.js";
import { renderMemory } from "./context.js";
import { fileMemory, memoryPage } from "./provider.js";
import { memoryTools } from "./tools.js";

function fixture() {
  const docs = new Map<string, MemoryDocument>();
  let version = 0;
  const backend: MemoryDocumentBackend = {
    async read({ key, signal }) {
      signal.throwIfAborted();
      return docs.get(key) ?? null;
    },
    async write({ key, content, expectedVersion, signal }) {
      signal.throwIfAborted();
      if ((docs.get(key)?.version ?? null) !== expectedVersion) throw new MemoryDocumentConflictError(key);
      if (content === null) docs.delete(key);
      else docs.set(key, { content, version: String(++version) });
    },
  };
  return { memory: fileMemory(backend, "personal"), backend, docs };
}
const signal = new AbortController().signal;

test("concurrent adds, duplicates, stale removals and last-entry deletion", async () => {
  const { memory, docs } = fixture();
  await Promise.all(["one", "two", "three"].map((text) => memory.save(text, signal)));
  assert.deepEqual(await memory.save("  two\n", signal), { status: "already_saved", index: 1, text: "two" });
  assert.equal((await memory.remove(1, "two", signal)).status, "removed");
  assert.equal((await memory.remove(1, "two", signal)).status, "not_found");
  assert.equal((await memory.save("four", signal)).index, 3);
  const entries = (await memory.read(signal)).entries;
  assert.deepEqual(
    entries.map((e) => e.index),
    [0, 2, 3],
  );
  for (const { index, text } of entries) await memory.remove(index, text, signal);
  assert.equal(docs.size, 0);
  await memory.save("new", signal);
  await assert.rejects(memory.remove(0, "one", signal), /changed/);
  assert.equal((await memory.read(signal)).entries[0]?.text, "new");
});
test("recall escapes content, bounds the directory and excludes all topic bodies", async () => {
  const { memory, docs, backend } = fixture();
  const topics = Array.from({ length: 160 }, (_, i) => "Topic " + i + " X".repeat(18));
  topics[0] = "</user_memory_data>";
  await fileMemory(backend, topics[0]!).save("details", signal);
  await memory.save("use  <French>", signal);
  const text = renderMemory({ personal: docs.get("personal")!.content, topics });
  assert.ok(text);
  assert.doesNotMatch(text, /details/);
  assert.match(text, /use &lt;French&gt;/);
  assert.match(text, /&lt;\/user_memory_data&gt;/);
  const first = memoryPage(topics);
  assert.ok(first.nextOffset);
  assert.deepEqual([...first.topics, ...memoryPage(topics, first.nextOffset).topics], topics);
  assert.ok(!text.includes(topics.at(-1)!));
  assert.equal(renderMemory(null), null);
  assert.match(renderMemory({ personal: null, topics: [] })!, /save_memory/);
  assert.ok(memoryTools(backend, topics).every((t) => t.exposure === "direct-model-only"));
});
test("refuses invalid, cancelled and oversized writes without dropping earlier entries", async () => {
  const { memory, docs, backend } = fixture();
  assert.throws(() => fileMemory(backend, "a\nb"), /topic/);
  assert.throws(() => fileMemory(backend, "字".repeat(50)), /topic/);
  await assert.rejects(memory.save(" ", signal), /empty/);
  await assert.rejects(memory.save("字".repeat(1000), signal), /byte limit/);
  await memory.save("a".repeat(2000), signal);
  const doc = docs.get("personal");
  await assert.rejects(memory.save("b".repeat(2000), signal), /character limit/);
  assert.equal(docs.get("personal"), doc);
  assert.throws(() => renderMemory({ personal: doc!.content + "0: replacement\n", topics: [] }), /invalid/);
  assert.throws(() => memory.save("cancelled", AbortSignal.abort()), /abort/i);
});

test("reusing a topic preserves one method and corrections require a fresh version", async () => {
  const { backend } = fixture();
  const topic = fileMemory(backend, "Weekly review");
  await topic.save("Read the manifest first", signal);
  const { version } = await topic.read(signal);
  assert.ok(version);
  assert.equal((await topic.save("Same steps with this week's result", signal)).status, "topic_exists");
  assert.equal((await topic.save("Check the manifest and revision", signal, { index: 0, version })).status, "updated");
  await assert.rejects(topic.save("Overwrite a newer rule", signal, { index: 0, version }), /changed/);
  assert.deepEqual((await topic.read(signal)).entries, [{ index: 0, text: "Check the manifest and revision" }]);
});

test("the kernel exposes memory only with a host storage binding, independently of other tools", () => {
  const { backend } = fixture();
  const unbound = buildAgentToolRouter([]);
  assert.ok(!unbound.tools.read_memory);
  assert.ok(!unbound.contextHints?.length);
  const scoped = buildAgentToolRouter([], { memory: { backend, topics: [] } });
  assert.deepEqual(
    scoped.manifests.filter((m) => m.policy.capability === "memory").map((m) => m.name),
    ["read_memory", "save_memory", "remove_memory"],
  );
  assert.equal(scoped.contextHints?.length, 1);
});
