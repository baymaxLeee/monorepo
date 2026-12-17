import assert from "node:assert/strict";
import test from "node:test";

import type { LanguageModelV4, LanguageModelV4Middleware, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { createEventSourceResponseHandler, createJsonResponseHandler } from "@ai-sdk/provider-utils";
import { APICallError, streamText, tool } from "ai";
import { z } from "zod";

import { modelRequest } from "./model.js";
import {
  MODEL_STREAM_RETRIES,
  classifyModelNetworkFailure,
  createModelStreamRetryPolicy,
  isRetryableNetworkError,
  modelProviderFailure,
  modelTransportFailure,
  retryTransientNetwork,
  waitForTransientRetry,
} from "./retry.js";

const finish: LanguageModelV4StreamPart = {
  type: "finish",
  finishReason: { unified: "stop", raw: "stop" },
  usage: {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  },
};

test("classifies transient network failures without replaying terminal HTTP failures", () => {
  assert.equal(
    classifyModelNetworkFailure(
      Object.assign(new Error("getaddrinfo ENOTFOUND provider.example"), { code: "ENOTFOUND" }),
    ),
    "dns",
  );
  assert.equal(classifyModelNetworkFailure(new DOMException("Provider request timeout", "TimeoutError")), "timeout");
  assert.equal(classifyModelNetworkFailure(new Error("ERR_INCOMPLETE_CHUNKED_ENCODING")), "incomplete_stream");
  assert.equal(isRetryableNetworkError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })), true);
  assert.equal(isRetryableNetworkError({ retryable: true }), true);
  assert.equal(isRetryableNetworkError({ statusCode: 503 }), true);
  assert.equal(isRetryableNetworkError({ statusCode: 400, message: "input is invalid" }), false);
  assert.equal(isRetryableNetworkError({ retryable: true, statusCode: 400, message: "input is invalid" }), false);
  assert.equal(isRetryableNetworkError({ retryable: false, statusCode: 503 }), false);
  assert.equal(isRetryableNetworkError({ retryable: false, statusCode: 429 }), false);
});

test("the SDK body reader preserves network and relay failures without retrying aborts or refusals", async () => {
  const request = { url: "https://provider.invalid", requestBodyValues: {} };
  const bodyError = async (cause: Error) => {
    const body = new ReadableStream<Uint8Array>({ start: (controller) => controller.error(cause) });
    const { value } = await createEventSourceResponseHandler(z.unknown())({ ...request, response: new Response(body) });
    return value
      .getReader()
      .read()
      .then(
        () => assert.fail("expected a failed body read"),
        (error: unknown) => error,
      );
  };
  const reset = await bodyError(Object.assign(new Error("private failure"), { code: "ECONNRESET" }));
  assert.ok(APICallError.isInstance(reset) && reset.isRetryable);
  assert.equal(classifyModelNetworkFailure(reset), "connection_reset");
  const relay = Object.assign(new Error("private failure"), modelTransportFailure("timeout"));
  const timeout = await bodyError(relay);
  assert.equal(classifyModelNetworkFailure(timeout), "timeout");
  assert.equal(modelProviderFailure(timeout)?.code, "model_connection_failed");
  assert.equal(classifyModelNetworkFailure(await bodyError(new DOMException("stop", "AbortError"))), null);
  const denied = new APICallError({ ...request, statusCode: 403, cause: relay, message: "private diagnosis" });
  assert.equal(classifyModelNetworkFailure(denied), null);
  assert.equal(modelProviderFailure(denied)?.code, "model_request_rejected");
  assert.equal(classifyModelNetworkFailure(await bodyError(new TypeError("invalid field"))), null);
});

test("a provider validation error mentioning timeout is not evidence of a transient failure", async () => {
  const parse = createJsonResponseHandler(z.object({ required: z.string() }));
  await assert.rejects(
    async () =>
      parse({
        url: "https://provider.invalid",
        requestBodyValues: {},
        response: Response.json({ timeout: "private diagnosis" }),
      }),
    (error) => {
      assert.ok(APICallError.isInstance(error) && error.statusCode === 200 && !error.isRetryable);
      assert.equal(classifyModelNetworkFailure(error), null);
      const failure = modelProviderFailure(error);
      assert.equal(failure?.code, "model_stream_interrupted");
      assert.doesNotMatch(JSON.stringify(failure), /private/);
      return true;
    },
  );
});

test("retry policy owns pre-semantic retries and reports recovery", async () => {
  const events: unknown[] = [];
  const policy = createModelStreamRetryPolicy({ emit: (event) => events.push(event), wait: async () => {} });
  let calls = 0;
  let captures = 0;
  const captureStep: LanguageModelV4Middleware = {
    specificationVersion: "v4",
    transformParams: async ({ params }) => {
      captures++;
      return params;
    },
  };
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async () => {
      calls++;
      if (calls <= MODEL_STREAM_RETRIES) {
        throw Object.assign(new Error("provider unavailable"), { retryable: true });
      }
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "answer" });
            controller.enqueue({ type: "text-delta", id: "answer", delta: "recovered" });
            controller.enqueue({ type: "text-end", id: "answer" });
            controller.enqueue(finish);
            controller.close();
          },
        }),
      };
    },
  };
  const request = modelRequest({ model, tools: {}, middleware: [captureStep, policy.middleware] });
  const result = streamText({ ...request, messages: [{ role: "user", content: "hello" }] });
  await result.consumeStream();
  assert.equal(calls, MODEL_STREAM_RETRIES + 1);
  assert.equal(captures, 1);
  assert.deepEqual(events, [
    { state: "retrying", attempt: 1, maxAttempts: 5, reason: "provider_unavailable" },
    { state: "retrying", attempt: 2, maxAttempts: 5, reason: "provider_unavailable" },
    { state: "retrying", attempt: 3, maxAttempts: 5, reason: "provider_unavailable" },
    { state: "retrying", attempt: 4, maxAttempts: 5, reason: "provider_unavailable" },
    { state: "retrying", attempt: 5, maxAttempts: 5, reason: "provider_unavailable" },
    { state: "recovered", attempt: 5, maxAttempts: 5, reason: "provider_unavailable" },
  ]);
});

test("retry policy exhausts only streamed pre-semantic failures", async () => {
  let calls = 0;
  const events: unknown[] = [];
  const policy = createModelStreamRetryPolicy({ emit: (event) => events.push(event), wait: async () => {} });
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async () => {
      calls++;
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "ping" });
            controller.enqueue({ type: "error", error: { retryable: true } });
            controller.close();
          },
        }),
      };
    },
  };
  const request = modelRequest({ model, tools: {}, middleware: [policy.middleware] });
  const result = streamText({ ...request, messages: [{ role: "user", content: "hello" }] });
  try {
    await result.consumeStream();
  } catch {
    // Exhaustion is the expected terminal outcome.
  }
  assert.equal(calls, MODEL_STREAM_RETRIES + 1);
  assert.deepEqual(events, [
    { state: "retrying", attempt: 1, maxAttempts: 5, reason: "provider_unavailable" },
    { state: "retrying", attempt: 2, maxAttempts: 5, reason: "provider_unavailable" },
    { state: "retrying", attempt: 3, maxAttempts: 5, reason: "provider_unavailable" },
    { state: "retrying", attempt: 4, maxAttempts: 5, reason: "provider_unavailable" },
    { state: "retrying", attempt: 5, maxAttempts: 5, reason: "provider_unavailable" },
    { state: "failed", attempt: 5, maxAttempts: 5, reason: "provider_unavailable" },
  ]);
});

test("both premature EOF and an SDK interrupted finish retry before semantic output", async () => {
  let calls = 0;
  const events: unknown[] = [];
  const policy = createModelStreamRetryPolicy({ emit: (event) => events.push(event), wait: async () => {} });
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async () => {
      calls++;
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            if (calls <= 2) {
              if (calls === 2)
                controller.enqueue({ ...finish, finishReason: { unified: "interrupted", raw: undefined } });
              controller.close();
              return;
            }
            controller.enqueue({ type: "text-start", id: "answer" });
            controller.enqueue({ type: "text-delta", id: "answer", delta: "recovered" });
            controller.enqueue({ type: "text-end", id: "answer" });
            controller.enqueue(finish);
            controller.close();
          },
        }),
      };
    },
  };
  const request = modelRequest({ model, tools: {}, middleware: [policy.middleware] });
  const result = streamText({ ...request, messages: [{ role: "user", content: "hello" }] });
  await result.consumeStream();
  assert.equal(calls, 3);
  assert.deepEqual(events, [
    { state: "retrying", attempt: 1, maxAttempts: 5, reason: "incomplete_stream" },
    { state: "retrying", attempt: 2, maxAttempts: 5, reason: "incomplete_stream" },
    { state: "recovered", attempt: 2, maxAttempts: 5, reason: "incomplete_stream" },
  ]);
});

test("cancellation interrupts retry backoff and closes the failed stream", async () => {
  const abort = new AbortController();
  let calls = 0;
  let cancellations = 0;
  let markWaiting!: () => void;
  const waiting = new Promise<void>((resolve) => {
    markWaiting = resolve;
  });
  const events: unknown[] = [];
  const policy = createModelStreamRetryPolicy({
    signal: abort.signal,
    emit: (event) => events.push(event),
    wait: async (_attempt, signal) => {
      markWaiting();
      await new Promise<never>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async () => {
      calls++;
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({ type: "error", error: { retryable: true } });
          },
          cancel() {
            cancellations++;
          },
        }),
      };
    },
  };
  const request = modelRequest({ model, tools: {}, middleware: [policy.middleware] });
  const result = streamText({ ...request, messages: [{ role: "user", content: "hello" }] });
  const consumed = result.consumeStream();
  await waiting;
  abort.abort(new DOMException("stopped", "AbortError"));
  await Promise.resolve(consumed).catch(() => undefined);
  assert.equal(calls, 1);
  assert.equal(cancellations, 1);
  assert.deepEqual(events, [{ state: "retrying", attempt: 1, maxAttempts: 5, reason: "provider_unavailable" }]);
});

test("the shared loop never retries after semantic output", async () => {
  let calls = 0;
  let cancellations = 0;
  const events: unknown[] = [];
  const policy = createModelStreamRetryPolicy({ emit: (event) => events.push(event), wait: async () => {} });
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async () => {
      calls++;
      const parts: LanguageModelV4StreamPart[] =
        calls === 1
          ? [
              { type: "text-start", id: "partial" },
              { type: "text-delta", id: "partial", delta: "partial" },
              { type: "error", error: { isRetryable: true, message: "connection reset" } },
            ]
          : [
              { type: "text-start", id: "answer" },
              { type: "text-delta", id: "answer", delta: "recovered" },
              { type: "text-end", id: "answer" },
              finish,
            ];
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            for (const part of parts) controller.enqueue(part);
          },
          cancel() {
            cancellations++;
          },
        }),
      };
    },
  };
  const request = modelRequest({
    model,
    tools: {},
    middleware: [policy.middleware],
  });
  const result = streamText({ ...request, messages: [{ role: "user", content: "hello" }] });
  try {
    await result.consumeStream();
  } catch {
    // The committed partial response makes the transport failure terminal.
  }
  assert.equal(calls, 1);
  assert.equal(cancellations, 1);
  assert.deepEqual(events, []);
});

test("tool input deltas are visible before the provider finishes the call", async () => {
  let release!: () => void;
  const providerFinished = new Promise<void>((resolve) => {
    release = resolve;
  });
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async () => ({
      stream: new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "tool-input-start", id: "call-1", toolName: "write_file" });
          controller.enqueue({ type: "tool-input-delta", id: "call-1", delta: '{"path":"large.txt","content":"' });
          void providerFinished.then(() => {
            controller.enqueue({ type: "tool-input-delta", id: "call-1", delta: 'done"}' });
            controller.enqueue({ type: "tool-input-end", id: "call-1" });
            controller.enqueue({
              type: "tool-call",
              toolCallId: "call-1",
              toolName: "write_file",
              input: '{"path":"large.txt","content":"done"}',
            });
            controller.enqueue(finish);
            controller.close();
          });
        },
      }),
    }),
  };
  const request = modelRequest({
    model,
    tools: {
      write_file: tool({
        inputSchema: z.object({ path: z.string(), content: z.string() }),
      }),
    },
    middleware: [createModelStreamRetryPolicy({ emit: () => {}, wait: async () => {} }).middleware],
  });
  const result = streamText({ ...request, messages: [{ role: "user", content: "write" }] });
  const reader = result.stream.getReader();
  const firstToolPart = async () => {
    while (true) {
      const next = await reader.read();
      if (next.done || next.value.type === "tool-input-start") return next;
    }
  };
  let observed!: Awaited<ReturnType<typeof reader.read>>;
  try {
    observed = await Promise.race([
      firstToolPart(),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("tool input remained buffered")), 50);
      }),
    ]);
  } finally {
    release();
  }
  assert.equal(observed.value?.type, "tool-input-start");
  while (!(await reader.read()).done) {
    // Drain the completed step.
  }
});

test("an incomplete tool input is never retried or executed", async () => {
  let calls = 0;
  let executions = 0;
  const events: unknown[] = [];
  const policy = createModelStreamRetryPolicy({ emit: (event) => events.push(event), wait: async () => {} });
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async () => {
      calls++;
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "tool-input-start", id: "call-1", toolName: "write_file" });
            controller.enqueue({ type: "tool-input-delta", id: "call-1", delta: '{"path":"large.txt"' });
            controller.enqueue({ type: "error", error: { retryable: true, message: "connection reset" } });
            controller.close();
          },
        }),
      };
    },
  };
  const request = modelRequest({
    model,
    tools: {
      write_file: tool({
        inputSchema: z.object({ path: z.string(), content: z.string() }),
        execute: async () => {
          executions++;
          return "written";
        },
      }),
    },
    middleware: [policy.middleware],
  });
  const result = streamText({ ...request, messages: [{ role: "user", content: "write" }] });
  try {
    await result.consumeStream();
  } catch {
    // The tool protocol was visible but incomplete, so the step must fail.
  }
  assert.equal(calls, 1);
  assert.equal(executions, 0);
  assert.deepEqual(events, []);
});

test("the shared SDK loop never retries a terminal provider 400", async () => {
  let calls = 0;
  const events: unknown[] = [];
  const policy = createModelStreamRetryPolicy({ emit: (event) => events.push(event), wait: async () => {} });
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async () => {
      calls++;
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({
              type: "error",
              error: { isRetryable: false, statusCode: 400, message: "input is invalid" },
            });
            controller.close();
          },
        }),
      };
    },
  };
  const request = modelRequest({
    model,
    tools: {},
    middleware: [policy.middleware],
  });
  const result = streamText({ ...request, messages: [{ role: "user", content: "hello" }] });
  try {
    await result.consumeStream();
  } catch {
    // The terminal stream failure is the expected outcome under test.
  }
  assert.equal(calls, 1);
  assert.deepEqual(events, []);
});

test("a provider stream can remain idle until data arrives or the caller cancels", async () => {
  let calls = 0;
  let cancellations = 0;
  const events: unknown[] = [];
  const policy = createModelStreamRetryPolicy({ emit: (event) => events.push(event), wait: async () => {} });
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async () => {
      calls++;
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            setTimeout(() => {
              controller.enqueue({ type: "text-start", id: "answer" });
              controller.enqueue({ type: "text-delta", id: "answer", delta: "slow response" });
              controller.enqueue({ type: "text-end", id: "answer" });
              controller.enqueue(finish);
              controller.close();
            }, 30);
          },
          cancel() {
            cancellations++;
          },
        }),
      };
    },
  };
  const request = modelRequest({
    model,
    tools: {},
    middleware: [policy.middleware],
  });
  const result = streamText({ ...request, messages: [{ role: "user", content: "hello" }] });
  await result.consumeStream();
  assert.equal(calls, 1);
  assert.equal(cancellations, 0);
  assert.deepEqual(events, []);
});

test("provider keepalives preserve a slow model request without retrying", async () => {
  let calls = 0;
  let cancellations = 0;
  const policy = createModelStreamRetryPolicy({ emit: () => {}, wait: async () => {} });
  const model: LanguageModelV4 = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test",
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("stream only");
    },
    doStream: async () => {
      calls++;
      let pingTimer: ReturnType<typeof setInterval>;
      let outputTimer: ReturnType<typeof setTimeout>;
      return {
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            pingTimer = setInterval(() => controller.enqueue({ type: "ping" }), 5);
            outputTimer = setTimeout(() => {
              clearInterval(pingTimer);
              controller.enqueue({ type: "text-start", id: "answer" });
              controller.enqueue({ type: "text-delta", id: "answer", delta: "slow response" });
              controller.enqueue({ type: "text-end", id: "answer" });
              controller.enqueue(finish);
              controller.close();
            }, 120);
          },
          cancel() {
            cancellations++;
            clearInterval(pingTimer);
            clearTimeout(outputTimer);
          },
        }),
      };
    },
  };
  const request = modelRequest({
    model,
    tools: {},
    middleware: [policy.middleware],
  });
  const result = streamText({ ...request, messages: [{ role: "user", content: "hello" }] });
  await result.consumeStream();
  assert.equal(calls, 1);
  assert.equal(cancellations, 0);
});

test("read-only network retry runs at most five retries", async () => {
  let calls = 0;
  const value = await retryTransientNetwork(
    async () => {
      calls++;
      if (calls <= MODEL_STREAM_RETRIES) throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
      return "ok";
    },
    { wait: async () => {} },
  );
  assert.equal(value, "ok");
  assert.equal(calls, MODEL_STREAM_RETRIES + 1);
});

test("transient retries honor provider Retry-After advice", async () => {
  await waitForTransientRetry(1, AbortSignal.timeout(50), {
    responseHeaders: { "retry-after": "0" },
  });
});
