import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { APICallError } from "@ai-sdk/provider";
import type { LanguageModelV4StreamPart, LanguageModelV4CallOptions } from "@ai-sdk/provider";

import type { InferenceRequest } from "./generated/inference.js";
import { inferenceResponse, type RelayProvider } from "./policy.js";
const finish: LanguageModelV4StreamPart = {
  type: "finish",
  finishReason: { unified: "stop", raw: "stop" },
  usage: {
    inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 3, text: 3, reasoning: 0 },
  },
};
const request = (): InferenceRequest => ({
  requestId: randomUUID(),
  providerId: "provider",
  reasoningEffort: "medium" as const,
  model: "authorized",
  options: {
    prompt: [{ role: "user", content: [{ type: "text", text: "local file contents" }] }],
    maxOutputTokens: 100,
  },
});
function fixture(
  parts: LanguageModelV4StreamPart[] = [finish],
  contextWindow = 10_000,
  streamError?: Error,
  startError?: Error,
) {
  const calls: LanguageModelV4CallOptions[] = [];
  let cancelled = false;
  const provider: RelayProvider = {
    config: {
      providerId: "provider",
      providerName: "test",
      reasoningEffort: "medium",
      instructions: "",
      model: "authorized",
      maxOutputTokens: 100,
      contextWindow,
    },
    model: {
      specificationVersion: "v4",
      provider: "test",
      modelId: "authorized",
      supportedUrls: {},
      doGenerate: () => {
        throw new Error("unused");
      },
      doStream: async (options) => {
        calls.push(options);
        if (startError) throw startError;
        let nextPart = 0;
        return {
          stream: new ReadableStream({
            pull(controller) {
              const part = parts[nextPart++];
              if (part) controller.enqueue(part);
              else if (streamError) controller.error(streamError);
              else controller.close();
            },
            cancel() {
              cancelled = true;
            },
          }),
        };
      },
    },
  };
  return { provider, calls, cancelled: () => cancelled };
}
async function responseParts(response: Response) {
  return (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as LanguageModelV4StreamPart);
}
test("relay compares estimated input tokens with the context window instead of JSON bytes", async () => {
  const f = fixture([finish], 3_000);
  const payload = request();
  payload.options.prompt = [{ role: "user", content: [{ type: "text", text: "本".repeat(2_000) }] }];

  const response = await inferenceResponse(f.provider, payload, new AbortController().signal);

  assert.equal(response.status, 200);
  await response.body?.cancel();
});
test("relay emits native provider parts and strips provider persistence/diagnostics", async () => {
  const f = fixture([
    { type: "response-metadata", id: "opaque-secret" },
    { type: "raw", rawValue: { credentials: "secret" } },
    finish,
  ]);
  const response = await inferenceResponse(f.provider, request(), new AbortController().signal);
  const output = await response.text();
  assert.deepEqual(
    output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).type),
    ["stream-start", "finish"],
  );
  assert.ok(!output.includes("secret"));
  assert.equal(f.calls[0]?.providerOptions, undefined);
  assert.equal(f.calls[0]?.includeRawChunks, false);
});
test("a long relay response finishes across individually valid records", async () => {
  const part = { type: "text-delta" as const, id: "t", delta: "x".repeat(1024 * 1024) };
  const f = fixture([{ type: "text-start", id: "t" }, ...Array(9).fill(part), { type: "text-end", id: "t" }, finish]);
  const parts = await responseParts(await inferenceResponse(f.provider, request(), new AbortController().signal));
  assert.equal(parts.at(-1)?.type, "finish");
  assert.equal(parts.filter((item) => item.type === "text-delta").length, 9);
  assert.equal(f.calls.length, 1);
});

test("relay forwards a constrained structured response format", async () => {
  const f = fixture();
  const payload = request();
  const responseFormat = {
    type: "json" as const,
    name: "approval_review",
    schema: {
      type: "object",
      properties: { outcome: { type: "string", enum: ["allow", "deny"] } },
      required: ["outcome"],
      additionalProperties: false,
    },
  };
  Object.assign(payload.options, {
    responseFormat,
  });

  const response = await inferenceResponse(f.provider, payload, new AbortController().signal);
  await response.text();

  assert.deepEqual(f.calls[0]?.responseFormat, responseFormat);
});
test("relay explicitly keeps the HTTP response in chunked streaming mode", async () => {
  const f = fixture([{ type: "stream-start", warnings: [] }, finish]);

  const response = await inferenceResponse(f.provider, request(), new AbortController().signal);

  assert.equal(response.headers.get("transfer-encoding"), "chunked");
  await response.body?.cancel();
});
test("relay opens the NDJSON response before the provider returns headers", async () => {
  let releaseProvider!: () => void;
  const providerGate = new Promise<void>((resolve) => {
    releaseProvider = resolve;
  });
  const f = fixture();
  f.provider.model.doStream = async () => {
    await providerGate;
    return {
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue(finish);
          controller.close();
        },
      }),
    };
  };

  const responsePromise = inferenceResponse(f.provider, request(), new AbortController().signal);
  const openedBeforeProvider = await Promise.race([
    responsePromise.then(() => true),
    new Promise<false>((resolve) => {
      setImmediate(() => resolve(false));
    }),
  ]);
  releaseProvider();
  const response = await responsePromise;
  const reader = response.body?.getReader();

  try {
    assert.equal(openedBeforeProvider, true);
    const first = await reader?.read();
    assert.deepEqual(JSON.parse(new TextDecoder().decode(first?.value)), {
      type: "stream-start",
      warnings: [],
    });
  } finally {
    await reader?.cancel().catch(() => undefined);
  }
});
test("relay emits an official heartbeat while provider progress is silent", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  f.provider.model.doStream = async () => ({
    stream: new ReadableStream({
      pull() {
        return new Promise<void>(() => {
          // Intentionally silent until the consumer cancels the stream.
        });
      },
    }),
  });

  const response = await inferenceResponse(f.provider, request(), new AbortController().signal);
  const reader = response.body!.getReader();
  const first = await reader.read();
  assert.deepEqual(JSON.parse(new TextDecoder().decode(first.value)), { type: "stream-start", warnings: [] });

  const heartbeat = reader.read();
  await Promise.resolve();
  t.mock.timers.tick(15_000);
  const next = await heartbeat;
  assert.deepEqual(JSON.parse(new TextDecoder().decode(next.value)), { type: "ping" });
  await reader.cancel();
});
test("consumer cancellation aborts startup and releases a late provider stream", async () => {
  let releaseProvider!: () => void;
  const providerGate = new Promise<void>((resolve) => {
    releaseProvider = resolve;
  });
  let providerSignal: AbortSignal | undefined;
  let providerCancelled = false;
  const f = fixture();
  f.provider.model.doStream = async (options) => {
    providerSignal = options.abortSignal;
    await providerGate;
    return {
      stream: new ReadableStream({
        cancel() {
          providerCancelled = true;
        },
      }),
    };
  };

  const response = await inferenceResponse(f.provider, request(), new AbortController().signal);
  await response.body?.cancel();
  assert.equal(providerSignal?.aborted, true);

  releaseProvider();
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(providerCancelled, true);
});
test("relay has no total-duration deadline for an active provider stream", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let providerSignal: AbortSignal | undefined;
  let output: ReadableStreamDefaultController<LanguageModelV4StreamPart> | undefined;
  const f = fixture();
  f.provider.model.doStream = async (options) => {
    providerSignal = options.abortSignal;
    return {
      stream: new ReadableStream({
        start(controller) {
          output = controller;
        },
      }),
    };
  };

  const response = await inferenceResponse(f.provider, request(), new AbortController().signal);
  const body = response.text();
  await Promise.resolve();
  t.mock.timers.tick(10 * 60_000);
  assert.equal(providerSignal?.aborted, false);

  output?.enqueue(finish);
  output?.close();
  const parts = (await body)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as LanguageModelV4StreamPart);
  assert.equal(parts[0]?.type, "stream-start");
  assert.ok(parts.some((part) => part.type === "ping"));
  assert.equal(parts.at(-1)?.type, "finish");
});
test("unauthorized model, injected provider options, remote URLs and hosted tools never reach provider", async () => {
  for (const payload of [
    { ...request(), model: "other" },
    { ...request(), options: { ...request().options, providerOptions: { openai: { store: true } } } },
    { ...request(), options: { ...request().options, tools: [{ type: "provider", id: "web" }] } },
    {
      ...request(),
      options: {
        ...request().options,
        prompt: [
          {
            role: "user",
            content: [{ type: "file", mediaType: "text/plain", data: { type: "url", url: "http://private" } }],
          },
        ],
      },
    },
  ]) {
    const f = fixture();
    await assert.rejects(inferenceResponse(f.provider, payload, new AbortController().signal));
    assert.equal(f.calls.length, 0);
  }
});
test("inline image encoding size is not charged as text context", async () => {
  const f = fixture([], 20_000);
  const payload = request();
  payload.options.prompt = [
    {
      role: "user",
      content: [
        {
          type: "file",
          mediaType: "image/jpeg",
          filename: "large.jpg",
          data: { type: "data", data: "A".repeat(812_436) },
        },
      ],
    },
  ];
  await inferenceResponse(f.provider, payload, new AbortController().signal);
  assert.equal(f.calls.length, 1);
});
test("a connection failure before semantic output is retryable and keeps the reservation", async () => {
  const f = fixture([]);
  const response = await inferenceResponse(f.provider, request(), new AbortController().signal);
  assert.deepEqual(await responseParts(response), [
    { type: "stream-start", warnings: [] },
    {
      type: "error",
      error: {
        code: "model_connection_failed",
        message: "模型响应流提前中断",
        retryable: true,
        reason: "incomplete_stream",
      },
    },
  ]);
  assert.equal(f.calls.length, 1);
});

test("gateway quota refusal reaches Desktop with a typed non-retryable reason", async () => {
  const error = new APICallError({
    message: "AI token quota exceeded",
    url: "https://gateway.example/responses",
    requestBodyValues: {},
    statusCode: 429,
    data: { code: "USER_TOKEN_QUOTA_EXCEEDED", balance: { remainingTokens: 157290 } },
    isRetryable: false,
  });
  const f = fixture([], 10_000, undefined, error);
  const response = await inferenceResponse(f.provider, request(), new AbortController().signal);
  assert.deepEqual((await responseParts(response)).at(-1), {
    type: "error",
    error: {
      code: "USER_TOKEN_QUOTA_EXCEEDED",
      message: "当前可用 AI token 额度为 157,290，不足以预留本次请求。请缩短上下文或联系管理员调整额度。",
      retryable: false,
      reason: "quota",
    },
  });
});

test("a definitive provider refusal retains its HTTP cause without leaking the response or retrying", async () => {
  const error = new APICallError({
    message: "private diagnostics",
    url: "https://gateway.example/responses",
    requestBodyValues: { input: "private" },
    responseBody: "private response",
    responseHeaders: { authorization: "private token" },
    statusCode: 403,
    isRetryable: false,
  });
  const f = fixture([], 10_000, undefined, error);
  const parts = await responseParts(await inferenceResponse(f.provider, request(), new AbortController().signal));
  assert.deepEqual(parts.at(-1), {
    type: "error",
    error: {
      code: "model_request_rejected",
      message: "模型服务拒绝访问，请检查模型权限（HTTP 403）。",
      retryable: false,
      reason: "request",
    },
  });
  assert.doesNotMatch(JSON.stringify(parts), /private/);
});

test("a provider connection failure before the stream starts uses the same retryable protocol", async () => {
  const f = fixture([], 10_000, undefined, new TypeError("fetch failed"));
  const response = await inferenceResponse(f.provider, request(), new AbortController().signal);
  assert.deepEqual(await responseParts(response), [
    { type: "stream-start", warnings: [] },
    {
      type: "error",
      error: {
        code: "model_connection_failed",
        message: "模型服务暂时不可用",
        retryable: true,
        reason: "provider_unavailable",
      },
    },
  ]);
  assert.equal(f.calls.length, 1);
});

test("the relay preserves transport failure classification after partial semantic output", async () => {
  const f = fixture([
    { type: "text-start", id: "answer" },
    { type: "text-delta", id: "answer", delta: "partial" },
  ]);
  const response = await inferenceResponse(f.provider, request(), new AbortController().signal);
  const output = (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as LanguageModelV4StreamPart);
  assert.deepEqual(output.at(-1), {
    type: "error",
    error: {
      code: "model_connection_failed",
      message: "模型响应流提前中断",
      retryable: true,
      reason: "incomplete_stream",
    },
  });
  assert.equal(f.calls.length, 1);
});

test("an unclassified provider failure after partial output remains an incomplete transport failure", async () => {
  const f = fixture(
    [
      { type: "reasoning-start", id: "reasoning" },
      { type: "reasoning-delta", id: "reasoning", delta: "still working" },
    ],
    10_000,
    new Error("opaque provider termination"),
  );
  const response = await inferenceResponse(f.provider, request(), new AbortController().signal);
  const output = (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as LanguageModelV4StreamPart);
  assert.deepEqual(output.at(-1), {
    type: "error",
    error: {
      code: "model_connection_failed",
      message: "模型响应流提前中断",
      retryable: true,
      reason: "incomplete_stream",
    },
  });
  assert.equal(f.calls.length, 1);
});

test("provider-hosted execution remains a terminal protocol violation", async () => {
  const f = fixture([
    {
      type: "tool-call",
      toolCallId: "x",
      toolName: "shell",
      input: "{}",
      providerExecuted: true,
    } satisfies LanguageModelV4StreamPart,
  ]);
  const response = await inferenceResponse(f.provider, request(), new AbortController().signal);
  const output = (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as LanguageModelV4StreamPart);
  assert.deepEqual(output.at(-1), {
    type: "error",
    error: {
      code: "model_stream_interrupted",
      message: "模型响应协议错误，请重新发送消息",
      retryable: false,
      reason: "protocol",
    },
  });
  assert.equal(f.calls.length, 1);
});

test("a socket failure after only stream metadata remains retryable", async () => {
  const f = fixture([{ type: "stream-start", warnings: [] }], 10_000, new Error("upstream socket closed"));
  const response = await inferenceResponse(f.provider, request(), new AbortController().signal);
  const parts = (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as LanguageModelV4StreamPart);
  assert.deepEqual(parts, [
    { type: "stream-start", warnings: [] },
    {
      type: "error",
      error: {
        code: "model_connection_failed",
        message: "模型连接被重置",
        retryable: true,
        reason: "connection_reset",
      },
    },
  ]);
  assert.equal(f.calls.length, 1);
});
test("pre-aborted requests do not call a model", async () => {
  const f = fixture();
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(inferenceResponse(f.provider, request(), abort.signal));
  assert.equal(f.calls.length, 0);
});

test("the relay rejects one oversized provider record", async () => {
  const f = fixture([{ type: "text-delta", id: "t", delta: "x".repeat(8 * 1024 * 1024) }, finish]);
  const parts = await responseParts(await inferenceResponse(f.provider, request(), new AbortController().signal));
  assert.equal(parts.at(-1)?.type, "error");
  assert.ok(!parts.some((part) => part.type === "text-delta"));
});

test("relay delegates long history to the shared runtime budget and preserves a real provider overflow", async () => {
  const f = fixture(
    [],
    307_200,
    undefined,
    Object.assign(new Error("private diagnostics"), {
      data: { error: { code: "context_length_exceeded" } },
    }),
  );
  f.provider.config.maxOutputTokens = 131_072;
  const payload = request();
  payload.options.maxOutputTokens = 131_072;
  payload.options.prompt = [{ role: "user", content: [{ type: "text", text: "资".repeat(180_000) }] }];
  const parts = await responseParts(await inferenceResponse(f.provider, payload, new AbortController().signal));
  assert.equal(f.calls.length, 1);
  assert.equal(parts.at(-1)?.type, "error");
  assert.equal((parts.at(-1) as { error: { code: string } }).error.code, "context_length_exceeded");
  assert.doesNotMatch(JSON.stringify(parts), /private diagnostics/);
});

test("provider payload overflow keeps a bounded diagnosis without returning request contents", async () => {
  const error = new APICallError({
    message: "private",
    url: "https://example.test",
    requestBodyValues: {},
    statusCode: 413,
    isRetryable: false,
  });
  const f = fixture([], 10_000, undefined, error);
  const parts = await responseParts(await inferenceResponse(f.provider, request(), new AbortController().signal));
  assert.equal((parts.at(-1) as { error: { code: string } }).error.code, "model_request_too_large");
  assert.doesNotMatch(JSON.stringify(parts), /private/);
});
