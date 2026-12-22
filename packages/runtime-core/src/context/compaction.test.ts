import assert from "node:assert/strict";
import test from "node:test";

import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";

import { createModelStreamRetryPolicy } from "../execution/model-port/call/retry.js";
import { summaryText } from "../harness/compaction.js";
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

test("extracts the last assistant visible text when the convenience text result is empty", () => {
  assert.equal(
    summaryText(
      [
        { role: "assistant", content: [{ type: "text", text: "older" }] },
        { role: "tool", content: [] },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "private reasoning" },
            { type: "text", text: "durable " },
            { type: "text", text: "summary" },
          ],
        },
      ],
      "stop",
    ),
    "durable summary",
  );
  assert.throws(
    () => summaryText([{ role: "assistant", content: [{ type: "reasoning", text: "not a summary" }] }], "stop"),
    /produced no text/,
  );
  assert.throws(
    () =>
      summaryText(
        [
          {
            role: "assistant",
            content: [
              { type: "text", text: "some" },
              { type: "tool-call", toolCallId: "a", toolName: "a", input: {} },
            ],
          },
        ],
        "stop",
      ),
    /call a tool/,
  );
});

test("preserves user corrections and file metadata even when a later plan conflicts", async () => {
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
      serializeModelMessage({ role: "user", content: "Stop checking and send only the report." }),
      serializeModelMessage({ role: "assistant", content: "I will continue checking every page." }),
    ],
    previous: null,
  });

  assert.match(prompt, /use the attached constraints/);
  assert.match(prompt, /constraints\.txt/);
  assert.doesNotMatch(prompt, /\/host\/file/);
  assert.match(prompt, /Stop checking.*continue checking/);
  assert.match(prompt, /latest user instruction.*stopping conditions/i);
  assert.doesNotMatch(prompt, /newest statement/i);
});

test("accepts a valid compaction summary emitted across multiple text segments", async () => {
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
          controller.enqueue({ type: "text-start", id: "summary-1" });
          controller.enqueue({ type: "text-delta", id: "summary-1", delta: "durable goals\n" });
          controller.enqueue({ type: "text-end", id: "summary-1" });
          controller.enqueue({ type: "text-start", id: "summary-2" });
          controller.enqueue({ type: "text-delta", id: "summary-2", delta: "remaining work" });
          controller.enqueue({ type: "text-end", id: "summary-2" });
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

  assert.equal(result.summary, "durable goals\nremaining work");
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
  assert.equal(result.summary, `summary pass ${prompts.length}`);
});

test("compaction chunks never split a Unicode code point", async () => {
  const prompts: string[] = [];
  const model = compactionModelForPrompts(prompts);
  await compactTranscript({
    runModel,
    model,
    limits: { contextWindow: 2_000, maxOutputTokens: 512 },
    transcript: ["😀".repeat(6_000)],
    previous: null,
  });
  assert.equal(prompts.some(hasLoneSurrogate), false);
});

test("recompaction never truncates the only copy of an installed summary", async () => {
  let called = false;
  await assert.rejects(
    compactTranscript({
      runModel,
      model: compactionModelForPrompts([], () => {
        called = true;
      }),
      limits: { contextWindow: 2_000, maxOutputTokens: 512 },
      transcript: ["new history"],
      previous: { version: "runtime-context-v1", summary: `HEAD-${"x".repeat(8_000)}-TAIL` },
    }),
    /existing compaction summary does not fit/,
  );
  assert.equal(called, false);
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

  assert.equal(result.summary, "durable plain-text summary");
});

test("gives reasoning and visible summary text the provider output budget", async () => {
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
  assert.equal(result.summary, "bounded summary");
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
  assert.equal(result.summary, "summary after reconnect");
});

for (const failure of ["request", "stream", "unwrapped stream"] as const) {
  test(`a typed ${failure} overflow retries a smaller prefix without skipping any input`, async () => {
    const prompts: string[] = [];
    const model = compactionModelForPrompts(prompts);
    const stream = model.doStream;
    model.doStream = async (options) => {
      if (prompts.length > 0) return stream(options);
      prompts.push(JSON.stringify(options.prompt));
      const error = Object.assign(new Error("overflow"), { code: "context_length_exceeded" });
      if (failure === "request") throw error;
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "error", error });
            controller.close();
          },
        }),
      };
    };
    const result = await compactTranscript({
      runModel,
      model,
      limits: { contextWindow: 2_000, maxOutputTokens: 512 },
      transcript: ["first evidence", "second evidence"],
      retry:
        failure === "unwrapped stream"
          ? undefined
          : createModelStreamRetryPolicy({ emit: () => assert.fail("no network retry") }),
    });
    assert.equal(prompts.length, 3);
    assert.match(prompts[0], /first evidence.*second evidence/);
    assert.match(prompts[1], /first evidence/);
    assert.doesNotMatch(prompts[1], /second evidence/);
    assert.match(prompts[2], /previous_compaction.*summary.*second evidence/);
    assert.doesNotMatch(prompts[2], /first evidence/);
    assert.equal(result.summary, "summary");
  });
}

test("a single rejected group cannot be skipped even when later groups are pending", async () => {
  let attempts = 0;
  const error = Object.assign(new Error("overflow"), { code: "context_length_exceeded" });
  await assert.rejects(
    compactTranscript({
      model: compactionModelForPrompts([]),
      limits: { contextWindow: 2_000, maxOutputTokens: 512 },
      transcript: ["A".repeat(600), "B".repeat(600)],
      runModel: async (invoke) => {
        if (++attempts === 1) throw error;
        return invoke();
      },
    }),
    (cause) => cause === error,
  );
  assert.equal(attempts, 1);
});

test("cancellation between compaction batches stops before claiming another request", async () => {
  const owner = new AbortController();
  let attempts = 0;
  await assert.rejects(
    compactTranscript({
      model: compactionModelForPrompts([]),
      signal: owner.signal,
      limits: { contextWindow: 2_000, maxOutputTokens: 512 },
      transcript: ["A".repeat(600), "B".repeat(600)],
      runModel: async (invoke) => {
        attempts++;
        const result = await invoke();
        owner.abort();
        return result;
      },
    }),
    { name: "AbortError" },
  );
  assert.equal(attempts, 1);
});

test("a typed overflow after semantic output never replays the compaction request", async () => {
  const model = compactionModelForPrompts([]);
  let calls = 0;
  model.doStream = async () => {
    calls++;
    return {
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "summary" });
          controller.enqueue({ type: "text-delta", id: "summary", delta: "partial" });
          controller.enqueue({ type: "error", error: { code: "context_length_exceeded" } });
          controller.close();
        },
      }),
    };
  };
  await assert.rejects(
    compactTranscript({
      model,
      runModel,
      limits: { contextWindow: 2_000, maxOutputTokens: 512 },
      transcript: ["first", "second"],
      retry: createModelStreamRetryPolicy({ emit: () => assert.fail("no network retry") }),
    }),
  );
  assert.equal(calls, 1);
});

function compactionModelForPrompts(prompts: string[], called?: () => void): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: "test",
    modelId: "compactor",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async (options) => {
      called?.();
      prompts.push(JSON.stringify(options.prompt));
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "summary" });
            controller.enqueue({ type: "text-delta", id: "summary", delta: "summary" });
            controller.enqueue({ type: "text-end", id: "summary" });
            controller.enqueue(finish);
            controller.close();
          },
        }),
      };
    },
  };
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const current = value.charCodeAt(index);
    if (current >= 0xd800 && current <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      index++;
    } else if (current >= 0xdc00 && current <= 0xdfff) return true;
  }
  return false;
}

test("a truncated summary cannot replace its complete transcript", async () => {
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "compactor",
    supportedUrls: {},
    async doGenerate() {
      throw new Error("stream only");
    },
    async doStream() {
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "s" });
            controller.enqueue({ type: "text-delta", id: "s", delta: "looks complete" });
            controller.enqueue({ type: "text-end", id: "s" });
            controller.enqueue({
              ...(finish as Extract<LanguageModelV4StreamPart, { type: "finish" }>),
              finishReason: { unified: "length", raw: "length" },
            });
            controller.close();
          },
        }),
      };
    },
  };
  await assert.rejects(
    compactTranscript({
      runModel,
      model,
      limits: { contextWindow: 2000, maxOutputTokens: 512 },
      transcript: ["important history"],
    }),
    /summary is incomplete/,
  );
});
