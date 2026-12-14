import type * as childProcess from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, expect, it, vi } from "vitest";

const workers = vi.hoisted(() => ({ fork: vi.fn() }));

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof childProcess>()),
  fork: workers.fork,
}));

import { inferenceRequestMaxBytes } from "../contracts/inference.generated";
import { RuntimeHost } from "../src/host-runtime";

class FakeWorker extends EventEmitter {
  readonly messages: Record<string, unknown>[] = [];
  readonly kill = vi.fn();

  send(message: Record<string, unknown>) {
    this.messages.push(message);
  }

  reply(index: number, result: unknown = null) {
    const request = this.messages[index];
    this.emit("message", { type: "result", id: request.id, result });
  }
}

beforeEach(() => workers.fork.mockReset());

const imageMediaRequest = (ownerRef: string, referencePaths: string[] = []) => ({
  tool: "generate_images" as const,
  ownerRef,
  input: {
    prompts: ["sunset"],
    resolution: "2K" as const,
    aspect_ratio: "16:9" as const,
    reference_paths: referencePaths,
  },
  references: [] as Array<{
    path: string;
    filename: string;
    mediaType: string;
    sizeBytes: number;
    sha256: string;
  }>,
});

const videoMediaRequest = (ownerRef: string) => ({
  tool: "generate_video" as const,
  ownerRef,
  input: {
    prompt: "sunset",
    reference_paths: [],
    duration_seconds: 5,
    resolution: "1080p" as const,
    ratio: "16:9" as const,
    generate_audio: true,
  },
  references: [],
});

it("keeps task diagnostics in the host without failing renderer subscriptions", () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValueOnce(child);
  const emit = vi.fn();
  new RuntimeHost("/app", vi.fn(), emit);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const context = { parentSessionId: "root", taskId: "child", operation: "schedule", reason: "timeout" };
  try {
    child.emit("message", { type: "task-error", ...context, message: "private detail" });
    expect(warn).toHaveBeenCalledExactlyOnceWith("Local delegated task error", context);
    expect(emit).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

it("restarts an exited worker and reopens the persisted local runtime", async () => {
  const first = new FakeWorker();
  const second = new FakeWorker();
  workers.fork.mockReturnValueOnce(first).mockReturnValueOnce(second);
  const events: { type: string; message?: string }[] = [];
  const host = new RuntimeHost("/app", vi.fn(), (event) => events.push(event));
  const settings = { directory: "/sessions" };

  const opened = host.call("open", settings);
  await vi.waitFor(() => expect(first.messages).toHaveLength(1));
  first.reply(0);
  await opened;

  first.emit("close", 1);
  await vi.waitFor(() => expect(second.messages).toHaveLength(1));
  expect(second.messages[0]).toMatchObject({ type: "call", method: "open", payload: settings });
  second.reply(0);
  await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: "runtime-ready" }));

  const listed = host.call("list");
  await vi.waitFor(() => expect(second.messages).toHaveLength(2));
  second.reply(1, ["restored"]);
  await expect(listed).resolves.toEqual(["restored"]);
  expect(events[0]).toMatchObject({ type: "runtime-error" });

  const closed = host.close();
  await vi.waitFor(() => expect(second.messages).toHaveLength(3));
  second.reply(2);
  await closed;
  expect(second.kill).toHaveBeenCalledOnce();
});

it("fails closed instead of looping when the replacement worker also exits", async () => {
  const first = new FakeWorker();
  const second = new FakeWorker();
  workers.fork.mockReturnValueOnce(first).mockReturnValueOnce(second);
  const events: { type: string; message?: string }[] = [];
  const host = new RuntimeHost("/app", vi.fn(), (event) => events.push(event));

  const opened = host.call("open", { directory: "/sessions" });
  await vi.waitFor(() => expect(first.messages).toHaveLength(1));
  first.reply(0);
  await opened;
  first.emit("close", 1);
  await vi.waitFor(() => expect(second.messages).toHaveLength(1));
  second.emit("close", 1);

  await vi.waitFor(() => expect(events.at(-1)?.message).toContain("恢复失败"));
  await expect(host.call("list")).rejects.toThrow(/恢复失败|运行时退出/);
  expect(workers.fork).toHaveBeenCalledTimes(2);
  await host.close();
});

it("accepts a native model error part as a clean terminal event", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const error = {
    type: "error",
    error: {
      code: "model_connection_failed",
      message: "模型服务域名解析失败",
      retryable: true,
      reason: "dns",
    },
  };
  new RuntimeHost("/app", vi.fn().mockResolvedValue(new Response(`${JSON.stringify(error)}\n`)), vi.fn());

  child.emit("message", { type: "inference", id: "inference-1", body: {} });

  await vi.waitFor(() => expect(child.messages).toHaveLength(2));
  expect(child.messages).toEqual([
    { type: "inference-part", id: "inference-1", part: error },
    { type: "inference-end", id: "inference-1" },
  ]);
});

it("reads a long relay response across HTTP chunks and releases it at the native terminal part", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const frame = JSON.stringify({ type: "text-delta", id: "t", delta: "x".repeat(1024 * 1024) }) + "\n";
  const prefix = Buffer.from('{"type":"text-delta","id":"t","delta":"');
  const tail = Buffer.from('界"}\n{"type":"finish"}\n');
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from(frame.repeat(9)));
      controller.enqueue(Buffer.concat([prefix, tail.subarray(0, 1)]));
      controller.enqueue(tail.subarray(1));
    },
    cancel,
  });
  new RuntimeHost("/app", vi.fn().mockResolvedValue(new Response(body)), vi.fn());
  child.emit("message", { type: "inference", id: "long", body: {} });
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  expect(child.messages.slice(-3)).toEqual([
    { type: "inference-part", id: "long", part: { type: "text-delta", id: "t", delta: "界" } },
    { type: "inference-part", id: "long", part: { type: "finish" } },
    { type: "inference-end", id: "long" },
  ]);
  expect(child.messages).toHaveLength(12);
});

it("passes a temporarily unavailable inference relay to the kernel retry policy", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  new RuntimeHost(
    "/app",
    vi.fn().mockResolvedValue(Response.json({ code: "runtime_unavailable" }, { status: 503 })),
    vi.fn(),
  );
  child.emit("message", { type: "inference", id: "offline", body: {} });
  await vi.waitFor(() =>
    expect(child.messages[0]).toMatchObject({
      type: "inference-part",
      part: {
        type: "error",
        error: {
          code: "model_connection_failed",
          reason: "provider_unavailable",
          retryable: true,
        },
      },
    }),
  );
});

it("preserves a rejected inference response instead of reporting a model protocol error", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const response = Response.json(
    { code: "conflict", message: "Another local inference request is active", details: {} },
    { status: 409 },
  );
  new RuntimeHost("/app", vi.fn().mockResolvedValue(response), vi.fn());

  child.emit("message", { type: "inference", id: "inference-rejected", body: {} });

  await vi.waitFor(() => expect(child.messages).toHaveLength(2));
  expect(child.messages).toEqual([
    {
      type: "inference-part",
      id: "inference-rejected",
      part: {
        type: "error",
        error: {
          code: "model_request_rejected",
          message: "Another local inference request is active",
          retryable: false,
          reason: "request",
        },
      },
    },
    { type: "inference-end", id: "inference-rejected" },
  ]);
});

it.each([
  ["config", { providerId: "provider", reasoningEffort: "medium" }],
  ["plugins", {}],
])("rejects a non-success %s response instead of passing its problem body to the worker", async (method, payload) => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const response = Response.json({ code: "forbidden", message: "Workspace access denied" }, { status: 403 });
  new RuntimeHost("/app", vi.fn().mockResolvedValue(response), vi.fn());

  child.emit("message", { type: "request", id: `request-${method}`, method, payload });

  await vi.waitFor(() => expect(child.messages).toHaveLength(1));
  expect(child.messages).toEqual([
    {
      type: "response",
      id: `request-${method}`,
      error: "Workspace access denied",
      capabilityStatus: 403,
    },
  ]);
});

it("does not impose the short control-plane timeout on media generation", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  try {
    const child = new FakeWorker();
    workers.fork.mockReturnValue(child);
    const requestSignals: AbortSignal[] = [];
    const fetchApi = vi.fn((path: string, init?: RequestInit) => {
      const requestSignal = init?.signal;
      if (requestSignal) requestSignals.push(requestSignal);
      if (path.endsWith("/cancel")) return Promise.resolve(Response.json({ status: "cancelled" }));
      return new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener("abort", () => reject(requestSignal.reason), { once: true });
      });
    });
    new RuntimeHost("/app", fetchApi, vi.fn());

    child.emit("message", {
      type: "request",
      id: "request-media",
      method: "media",
      payload: imageMediaRequest("a".repeat(64)),
    });
    await Promise.resolve();
    expect(requestSignals[0]?.aborted).toBe(false);

    expect(timeout).not.toHaveBeenCalledWith(15_000);

    child.emit("message", { type: "inference-cancel", id: "request-media" });
    await vi.waitFor(() => expect(fetchApi).toHaveBeenCalledTimes(2));
  } finally {
    timeout.mockRestore();
  }
});

it("reconnects an attached media task with the same stable owner identity", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const payload = videoMediaRequest("b".repeat(64));
  const fetchApi = vi
    .fn()
    .mockResolvedValueOnce(new Response("gateway unavailable", { status: 503 }))
    .mockResolvedValueOnce(Response.json({ kind: "video", files: [], durationSeconds: null }));
  new RuntimeHost("/app", fetchApi, vi.fn());

  child.emit("message", { type: "request", id: "request-media-reconnect", method: "media", payload });

  await vi.waitFor(() => expect(fetchApi).toHaveBeenCalledTimes(2), { timeout: 1_000 });
  expect(fetchApi.mock.calls.map((call) => call[0])).toEqual([
    "/api/chat-server/local-inference/media",
    "/api/chat-server/local-inference/media",
  ]);
  expect(fetchApi.mock.calls.map((call) => call[1]?.body)).toEqual([JSON.stringify(payload), JSON.stringify(payload)]);
  await vi.waitFor(() =>
    expect(child.messages).toContainEqual({
      type: "response",
      id: "request-media-reconnect",
      result: { kind: "video", files: [], durationSeconds: null },
    }),
  );
});

it("streams local reference bytes through the signed Storage upload before media submission", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const directory = await mkdtemp(join(tmpdir(), "desktop-media-upload-"));
  const path = join(directory, "reference.png");
  const bytes = Buffer.from("reference-image");
  await writeFile(path, bytes);
  const uploadUrl = `/api/storage-server/upload-sessions/${randomUUID()}/content?expires=1&signature=test`;
  const request = imageMediaRequest("e".repeat(64), [path]);
  request.references.push({
    path,
    filename: "reference.png",
    mediaType: "image/png",
    sizeBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  const fetchApi = vi.fn(async (target: string, init?: RequestInit) => {
    if (target.endsWith("/media/references")) {
      return Response.json({ uploadId: randomUUID(), uploadUrl, completed: false });
    }
    if (target === uploadUrl) {
      const upload = new Request(new URL(target, "https://platform.test"), init);
      expect(Buffer.from(await upload.arrayBuffer())).toEqual(bytes);
      return Response.json({}, { status: 201 });
    }
    return Response.json({ kind: "image", files: [], count: 1, failed: 0 });
  });
  new RuntimeHost("/app", fetchApi, vi.fn());

  child.emit("message", { type: "request", id: "request-media-upload", method: "media", payload: request });

  await vi.waitFor(() => expect(fetchApi).toHaveBeenCalledTimes(3));
  expect(fetchApi.mock.calls.map((call) => call[0])).toEqual([
    "/api/chat-server/local-inference/media/references",
    uploadUrl,
    "/api/chat-server/local-inference/media",
  ]);
  const finalBody = String(fetchApi.mock.calls[2]?.[1]?.body);
  expect(finalBody).not.toContain(bytes.toString("base64"));
  expect(finalBody).toContain('"uploadId"');
  await rm(directory, { recursive: true, force: true });
});

it("uses the explicit media cancellation command for a semantic tool abort", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const identity = imageMediaRequest("c".repeat(64));
  const fetchApi = vi.fn((path: string, init?: RequestInit) => {
    if (path.endsWith("/cancel")) return Promise.resolve(Response.json({ status: "cancelled" }));
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  new RuntimeHost("/app", fetchApi, vi.fn());
  child.emit("message", { type: "request", id: "request-media-cancel", method: "media", payload: identity });
  await vi.waitFor(() => expect(fetchApi).toHaveBeenCalledTimes(1));

  child.emit("message", { type: "inference-cancel", id: "request-media-cancel" });

  await vi.waitFor(() => expect(fetchApi).toHaveBeenCalledTimes(2));
  expect(fetchApi.mock.calls[1]?.[0]).toBe("/api/chat-server/local-inference/media/cancel");
  expect(fetchApi.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ tool: identity.tool, ownerRef: identity.ownerRef }));
});

it("returns a terminal media generation failure without reconnecting", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const fetchApi = vi
    .fn()
    .mockResolvedValue(
      Response.json(
        { code: "media_generation_failed", message: "configured endpoint is unavailable", details: {} },
        { status: 502 },
      ),
    );
  new RuntimeHost("/app", fetchApi, vi.fn());

  child.emit("message", {
    type: "request",
    id: "request-media-failed",
    method: "media",
    payload: imageMediaRequest("d".repeat(64)),
  });

  await vi.waitFor(() => expect(child.messages).toHaveLength(1));
  expect(fetchApi).toHaveBeenCalledTimes(1);
  expect(child.messages).toEqual([
    { type: "response", id: "request-media-failed", error: "configured endpoint is unavailable" },
  ]);
});

it("converts a truncated HTTP model body into a safe native error part", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new Error("net::ERR_INCOMPLETE_CHUNKED_ENCODING"));
    },
  });
  new RuntimeHost("/app", vi.fn().mockResolvedValue(new Response(body)), vi.fn());

  child.emit("message", { type: "inference", id: "inference-2", body: {} });

  await vi.waitFor(() => expect(child.messages).toHaveLength(2));
  expect(child.messages).toEqual([
    {
      type: "inference-part",
      id: "inference-2",
      part: {
        type: "error",
        error: {
          code: "model_connection_failed",
          message: "模型响应流提前中断",
          retryable: true,
          reason: "incomplete_stream",
        },
      },
    },
    { type: "inference-end", id: "inference-2" },
  ]);
});

it("rejects a single oversized unterminated relay record and closes the upstream reader", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(8 * 1024 * 1024));
    },
    cancel,
  });
  new RuntimeHost("/app", vi.fn().mockResolvedValue(new Response(body)), vi.fn());
  child.emit("message", { type: "inference", id: "oversized", body: {} });
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  expect(child.messages).toMatchObject([
    { type: "inference-part", part: { type: "error" } },
    { type: "inference-end" },
  ]);
});

it("measures UTF-8 before sending and handles an upstream 413 without exposing its body", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const fetchApi = vi.fn().mockResolvedValue(Response.json({ message: "private" }, { status: 413 }));
  new RuntimeHost("/app", fetchApi, vi.fn());
  for (const id of ["oversized", "remote"]) {
    const body = id === "oversized" ? { text: "界".repeat(Math.ceil(inferenceRequestMaxBytes / 3)) } : {};
    child.emit("message", { type: "inference", id, body });
    await vi.waitFor(() => expect(child.messages).toHaveLength(2));
    expect(child.messages).toMatchObject([
      {
        type: "inference-part",
        id,
        part: {
          type: "error",
          error: { code: "model_request_too_large", retryable: false, message: expect.stringContaining("413") },
        },
      },
      { type: "inference-end", id },
    ]);
    expect(JSON.stringify(child.messages)).not.toContain("private");
    if (id === "oversized") expect(fetchApi).not.toHaveBeenCalled();
    child.messages.length = 0;
  }
  expect(fetchApi).toHaveBeenCalledOnce();
});
