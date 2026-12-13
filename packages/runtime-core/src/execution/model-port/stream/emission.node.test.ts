import assert from "node:assert/strict";
import test from "node:test";

import type { UIMessageChunk } from "ai";

import { GenerationSteered } from "../../../harness/generation-steering.js";
import { ModelRunPreview } from "./emission.js";

async function* chunks(...events: UIMessageChunk[]) {
  yield* events;
}

test("preview forwards Unicode, reasoning and published files without taking ownership of the envelope", async () => {
  const events: UIMessageChunk[] = [];
  const preview = new ModelRunPreview("t:model:1", (event) => events.push(event));
  const signal = new AbortController().signal;
  const uploads: number[] = [];
  await preview.publish(
    chunks(
      { type: "start" },
      { type: "start-step" },
      { type: "reasoning-start", id: "0" },
      { type: "reasoning-delta", id: "0", delta: "思考" },
      { type: "reasoning-end", id: "0" },
      { type: "text-start", id: "a" },
      { type: "text-delta", id: "a", delta: "你好 🐚" },
      { type: "text-end", id: "a" },
      { type: "source-url", sourceId: "url", url: "https://example.com" },
      { type: "file", mediaType: "image/png", url: "data:image/png;base64,YQ==" },
      { type: "reasoning-file", mediaType: "image/png", url: "data:image/png;base64,Yg==" },
      { type: "finish-step" },
      { type: "finish" },
      { type: "error", errorText: "private" },
    ),
    signal,
    async (file, index, active) => {
      assert.equal(active, signal);
      uploads.push(index);
      return { ...file, url: "/artifacts/" + index };
    },
  );
  assert.deepEqual(uploads, [0, 1]);
  assert.deepEqual(preview.reasoningIds(), ["t:model:1:reasoning:0"]);
  assert.deepEqual(events[2], { type: "reasoning-delta", id: "t:model:1:reasoning:0", delta: "思考" });
  assert.deepEqual(events[5], { type: "text-delta", id: "a", delta: "你好 🐚" });
  assert.equal(events[7]?.type, "source-url");
  assert.equal(events[8], preview.file(0));
  assert.equal(events[9], preview.file(1));
  assert.equal(events[10]?.type, "finish-step");
  assert.equal(events.length, 11);
  assert.doesNotMatch(JSON.stringify(events), /data:image|private/);
});

test("a failed publication closes the producer and cannot leak an uncommitted file", async () => {
  const events: UIMessageChunk[] = [];
  const preview = new ModelRunPreview("m", (event) => events.push(event));
  let closed = false;
  async function* provider(): AsyncGenerator<UIMessageChunk> {
    try {
      yield { type: "file", mediaType: "image/png", url: "data:image/png;base64,YQ==" };
    } finally {
      closed = true;
    }
  }
  await assert.rejects(
    preview.publish(provider(), new AbortController().signal, async () => {
      throw new Error("store unavailable");
    }),
    /store unavailable/,
  );
  assert.equal(closed, true);
  assert.deepEqual(events, []);
  assert.throws(() => preview.file(0), /no published resource/);
});

test("superseding a pending read resets the step and closes the provider once", async () => {
  const stop = new AbortController();
  let closed = 0;
  const events: UIMessageChunk[] = [];
  const preview = new ModelRunPreview("m", (event) => events.push(event));
  let step = 0;
  const provider: AsyncIterable<UIMessageChunk> = {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        if (!step++) return { done: false, value: { type: "start-step" } };
        stop.abort(new GenerationSteered());
        return new Promise<never>(() => {});
      },
      return: async () => {
        closed++;
        return { done: true, value: undefined };
      },
    }),
  };
  await assert.rejects(preview.publish(provider, stop.signal), GenerationSteered);
  assert.deepEqual(events, [{ type: "start-step" }, { type: "reset-step" }]);
  assert.equal(closed, 1);
});

test("an invalid preview chunk never reaches the UI sink", async () => {
  const preview = new ModelRunPreview("m", () => assert.fail());
  await assert.rejects(
    preview.publish(
      chunks({ type: "tool-input-available", toolCallId: "id", toolName: "test", input: { bad: 1n } }),
      new AbortController().signal,
    ),
    /not wire-safe/,
  );
});
