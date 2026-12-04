import assert from "node:assert/strict";
import test from "node:test";

import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";

import { createModelStreamRetryPolicy } from "../model/retry.js";
import { serializeModelMessage } from "./active-context.js";
import { compactTranscript } from "./compaction/compactor.js";

const runModel: Parameters<typeof compactTranscript>[0]["runModel"] = (invoke) => invoke();

const finish: LanguageModelV4StreamPart = {
  type: "finish",
  finishReason: { unified: "stop", raw: "stop" },
  usage: {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 2, text: 2, reasoning: 0 },
  },
};

test("preserves nested steering text and file metadata in compaction input", async () => {
  let prompt = "";
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "compactor",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async (options) => {
      prompt = JSON.stringify(options.prompt);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "summary" });
            controller.enqueue({ type: "text-delta", id: "summary", delta: "supplement retained" });
            controller.enqueue({ type: "text-end", id: "summary" });
            controller.enqueue(finish);
            controller.close();
          },
        }),
      };
    },
  };

  await compactTranscript({
    runModel,
    model,
    limits: { contextWindow: 2_000, maxOutputTokens: 512 },
    transcript: [
      serializeModelMessage({
        role: "user",
        content: [
          { type: "text", text: "use the attached constraints" },
          { type: "file", filename: "constraints.txt", mediaType: "text/plain", data: new URL("file:///host/file") },
        ],
      }),
    ],
    previous: null,
  });

  assert.match(prompt, /use the attached constraints/);
  assert.match(prompt, /constraints\.txt/);
  assert.doesNotMatch(prompt, /\/host\/file/);
});

test("feeds every chunk of an oversized single message to the compactor", async () => {
  const prompts: string[] = [];
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "compactor",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async (options) => {
      prompts.push(JSON.stringify(options.prompt));
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "summary" });
            controller.enqueue({
              type: "text-delta",
              id: "summary",
              delta: `summary pass ${prompts.length}`,
            });
            controller.enqueue({ type: "text-end", id: "summary" });
            controller.enqueue(finish);
            controller.close();
          },
        }),
      };
    },
  };
  const transcript = [`START-${"x".repeat(6_000)}-END`];
  const result = await compactTranscript({
    runModel,
    model,
    limits: { contextWindow: 2_000, maxOutputTokens: 512 },
    transcript,
    previous: null,
  });

  assert.ok(prompts.length > 1);
  assert.match(prompts[0]!, /START/);
  assert.match(prompts.at(-1)!, /END/);
  assert.match(prompts[0]!, /final=\\\"false\\\"/);
  assert.match(prompts.at(-1)!, /final=\\\"true\\\"/);
  assert.equal(result.state.summary, `summary pass ${prompts.length}`);
});

test("accepts the compactor's plain-text summary without requiring structured output", async () => {
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "compactor",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "summary" });
          controller.enqueue({ type: "text-delta", id: "summary", delta: "durable plain-text summary" });
          controller.enqueue({ type: "text-end", id: "summary" });
          controller.enqueue(finish);
          controller.close();
        },
      }),
    }),
  };

  const result = await compactTranscript({
    runModel,
    model,
    limits: { contextWindow: 2_000, maxOutputTokens: 512 },
    transcript: ["important history"],
    previous: null,
  });

  assert.equal(result.state.summary, "durable plain-text summary");
});

test("gives reasoning and summary text the provider output budget while bounding the installed summary separately", async () => {
  let requestedMaxOutputTokens: number | undefined;
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "compactor",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async (options) => {
      requestedMaxOutputTokens = options.maxOutputTokens;
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "summary" });
            controller.enqueue({ type: "text-delta", id: "summary", delta: "bounded summary" });
            controller.enqueue({ type: "text-end", id: "summary" });
            controller.enqueue(finish);
            controller.close();
          },
        }),
      };
    },
  };

  const result = await compactTranscript({
    runModel,
    model,
    limits: { contextWindow: 128_000, maxOutputTokens: 32_000 },
    transcript: ["important history"],
    previous: null,
  });

  assert.equal(requestedMaxOutputTokens, 32_000);
  assert.equal(result.state.summary, "bounded summary");
});

test("retries only the interrupted compaction model call", async () => {
  let calls = 0;
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "compactor",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async () => {
      calls++;
      return {
        stream: new ReadableStream({
          start(controller) {
            if (calls === 1) {
              controller.enqueue({ type: "error", error: { retryable: true, message: "connection reset" } });
              controller.close();
              return;
            }
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "summary" });
            controller.enqueue({ type: "text-delta", id: "summary", delta: "summary after reconnect" });
            controller.enqueue({ type: "text-end", id: "summary" });
            controller.enqueue(finish);
            controller.close();
          },
        }),
      };
    },
  };

  const result = await compactTranscript({
    runModel,
    model,
    limits: { contextWindow: 2_000, maxOutputTokens: 512 },
    transcript: ["important history"],
    previous: null,
    retry: createModelStreamRetryPolicy({ emit: () => {}, wait: async () => {} }),
  });

  assert.equal(calls, 2);
  assert.equal(result.state.summary, "summary after reconnect");
});

test("typed compactor overflow drops the oldest eligible input and retries once", async () => {
  let attempts = 0;
  let prompt = "";
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "compactor",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async (options) => {
      prompt = JSON.stringify(options.prompt);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "summary" });
            controller.enqueue({ type: "text-delta", id: "summary", delta: "newer input retained" });
            controller.enqueue({ type: "text-end", id: "summary" });
            controller.enqueue(finish);
            controller.close();
          },
        }),
      };
    },
  };

  const result = await compactTranscript({
    model,
    limits: { contextWindow: 2_000, maxOutputTokens: 512 },
    transcript: ["discard on overflow", "must survive overflow"],
    previous: null,
    runModel: async (invoke) => {
      attempts++;
      if (attempts === 1) throw { code: "context_length_exceeded" };
      return invoke();
    },
  });

  assert.equal(attempts, 2);
  assert.doesNotMatch(prompt, /discard on overflow/);
  assert.match(prompt, /must survive overflow/);
  assert.equal(result.state.summary, "newer input retained");
});
