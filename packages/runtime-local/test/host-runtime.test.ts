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

import { modelRequestMaxBytes } from "../contracts/inference.generated";
import { RuntimeHost } from "../src/host-runtime";

class FakeWorker extends EventEmitter {
  readonly messages: Record<string, unknown>[] = [];
  readonly kill = vi.fn();

  send(message: Record<string, unknown>) {
    this.messages.push(message);
  }

  reply(index: number, result: unknown = null) {
    const request = this.messages[index];
    this.emit("message", { type: "result", id: request.id, method: request.method, result });
  }
}

beforeEach(() => workers.fork.mockReset());

const settings = {
  directory: "/sessions",
  principalId: "user",
  controlDirectories: ["/app"],
  executable: "node",
  fileWorker: "file-worker.cjs",
  supervisor: "supervisor",
};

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

  const opened = host.open(settings);
  await vi.waitFor(() => expect(first.messages).toHaveLength(1));
  first.reply(0);
  await opened;

  first.emit("close", 1);
  await vi.waitFor(() => expect(second.messages).toHaveLength(1));
  expect(second.messages[0]).toMatchObject({ type: "call", method: "open", payload: settings });
  second.reply(0);
  await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: "runtime-ready" }));

  const listed = host.call({ method: "list", payload: {} });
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

  const opened = host.open(settings);
  await vi.waitFor(() => expect(first.messages).toHaveLength(1));
  first.reply(0);
  await opened;
  first.emit("close", 1);
  await vi.waitFor(() => expect(second.messages).toHaveLength(1));
  second.emit("close", 1);

  await vi.waitFor(() => expect(events.at(-1)?.message).toContain("恢复失败"));
  await expect(host.call({ method: "list", payload: {} })).rejects.toThrow(/恢复失败|运行时退出/);
  expect(workers.fork).toHaveBeenCalledTimes(2);
  await host.close();
});

const model = { type: "model-start", id: "sample", providerId: "chat", binding: "a".repeat(64), body: "{}" };
it("forwards only demanded SSE bytes through the pinned model endpoint and cancels the transport", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const cancel = vi.fn();
  const fetchApi = vi.fn().mockResolvedValue(
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(Buffer.from("data: "));
        },
        cancel,
      }),
    ),
  );
  new RuntimeHost("/app", fetchApi, vi.fn());
  child.emit("message", model);
  await vi.waitFor(() => expect(child.messages).toHaveLength(1));
  expect(fetchApi).toHaveBeenCalledWith(
    "/api/ai-gateway-server/models/chat/responses",
    expect.objectContaining({
      body: "{}",
      headers: expect.objectContaining({ "If-Match": '"' + model.binding + '"' }),
    }),
  );
  child.emit("message", { type: "model-read", id: model.id });
  await vi.waitFor(() => expect(child.messages[1]?.value).toEqual(Buffer.from("data: ")));
  child.emit("message", { type: "request-cancel", id: model.id });
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
});
it("checks request bytes before opening a connection", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const fetchApi = vi.fn();
  new RuntimeHost("/app", fetchApi, vi.fn());
  child.emit("message", { ...model, body: "资".repeat(Math.ceil(modelRequestMaxBytes / 3) + 1) });
  expect(child.messages[0]).toMatchObject({ status: 413 });
  expect(fetchApi).not.toHaveBeenCalled();
});

it.each([
  ["config", { providerId: "provider", reasoningEffort: "medium" }],
  ["plugins", { activations: [] }],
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

    child.emit("message", { type: "request-cancel", id: "request-media" });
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
    "/api/tools-server/generations",
    "/api/tools-server/generations",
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
    if (target.endsWith("/generations/references")) {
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
    "/api/tools-server/generations/references",
    uploadUrl,
    "/api/tools-server/generations",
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

  child.emit("message", { type: "request-cancel", id: "request-media-cancel" });

  await vi.waitFor(() => expect(fetchApi).toHaveBeenCalledTimes(2));
  expect(fetchApi.mock.calls[1]?.[0]).toBe("/api/tools-server/generations/cancel");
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

it("uses the public Tools entry for local search", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const fetchApi = vi.fn(async () => Response.json({ results: [] }));
  new RuntimeHost("/app", fetchApi, vi.fn());
  child.emit("message", { type: "request", id: "request-web", method: "web-search", payload: { query: "fixture" } });
  await vi.waitFor(() => expect(child.messages).toHaveLength(1));
  expect(fetchApi).toHaveBeenCalledExactlyOnceWith(
    "/api/tools-server/search",
    expect.objectContaining({ method: "POST", body: JSON.stringify({ query: "fixture", max_results: 5 }) }),
  );
});

it.each([false, true])("joins one media cancellation on shutdown (Stop raced: %s)", async (stop) => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const ack = Promise.withResolvers<Response>();
  const payload = imageMediaRequest("a".repeat(64));
  const fetchApi = vi.fn((path: string, init?: RequestInit) => {
    if (path.endsWith("/cancel")) return ack.promise;
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  });
  const host = new RuntimeHost("/app", fetchApi, vi.fn());
  child.emit("message", { type: "request", id: "job", method: "media", payload });
  if (stop) child.emit("message", { type: "request-cancel", id: "job" });
  const closed = host.close();
  child.emit("message", { type: "request-cancel", id: "job" });
  child.emit("message", { type: "request", id: "late", method: "media", payload });
  await vi.waitFor(() => expect(child.messages.some((m) => m.method === "close")).toBe(true));
  child.reply(child.messages.findIndex((m) => m.method === "close"));
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  expect(fetchApi.mock.calls.map(([path]) => path)).toEqual([
    "/api/tools-server/generations",
    "/api/tools-server/generations/cancel",
  ]);
  expect(JSON.parse(String(fetchApi.mock.calls[1][1]?.body))).toEqual({
    tool: payload.tool,
    ownerRef: payload.ownerRef,
  });
  expect(child.kill).not.toHaveBeenCalled();
  ack.resolve(Response.json({ status: "cancelled" }));
  await closed;
  expect(child.kill).toHaveBeenCalledOnce();
});

it("bounds disconnect when a cancellation transport ignores abort", async () => {
  vi.useFakeTimers();
  try {
    const child = new FakeWorker();
    workers.fork.mockReturnValue(child);
    const fetchApi = vi.fn((_path: string, _init?: RequestInit) => new Promise<Response>(() => {}));
    const host = new RuntimeHost("/app", fetchApi, vi.fn());
    child.emit("message", { type: "request", id: "job", method: "media", payload: imageMediaRequest("a".repeat(64)) });
    const closed = expect(host.close()).rejects.toThrow("未确认");
    child.reply(0);
    await vi.advanceTimersByTimeAsync(8000);
    await closed;
    expect(child.kill).toHaveBeenCalledOnce();
    expect(fetchApi.mock.calls[1][1]?.signal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
it("reports an unknown outcome without replaying a timed-out operation", async () => {
  vi.useFakeTimers();
  try {
    const child = new FakeWorker();
    workers.fork.mockReturnValue(child);
    const host = new RuntimeHost("/app", vi.fn(), vi.fn());
    const result = expect(
      host.call({
        method: "send",
        payload: { id: randomUUID(), messageId: randomUUID(), parts: [{ type: "text", text: "hello" }] },
      }),
    ).rejects.toThrow("未确认");
    await vi.advanceTimersByTimeAsync(180000);
    await result;
    child.reply(0);
    expect(child.messages).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it("reports a rejected cancellation even when the worker closed successfully", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValue(child);
  const send = vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith("/cancel")) return Promise.resolve(Response.json({ message: "expired" }, { status: 401 }));
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  });
  const emit = vi.fn();
  const host = new RuntimeHost("/app", send, emit);
  child.emit("message", { type: "request", id: "active", method: "media", payload: imageMediaRequest("b".repeat(64)) });
  const done = host.close();
  child.reply(0);
  await expect(done).rejects.toThrow("媒体任务取消未确认");
  expect(child.kill).toHaveBeenCalledOnce();
  expect(emit).toHaveBeenCalledExactlyOnceWith({
    type: "runtime-error",
    message: expect.stringContaining("取消未确认"),
  });
  expect(send).toHaveBeenCalledTimes(2);
});

it.each([
  ["config", { providerId: "provider" }],
  ["plugins", { activations: [] }],
] as const)(
  "isolates a synchronous credential failure on %s to the requesting worker call",
  async (method, payload) => {
    const child = new FakeWorker();
    workers.fork.mockReturnValue(child);
    const fetchApi = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("请先登录并选择工作区");
      })
      .mockResolvedValueOnce(Response.json({ ok: true }));
    new RuntimeHost("/app", fetchApi, vi.fn());
    const request = { type: "request", method, payload };
    child.emit("message", { ...request, id: "expired" });
    child.emit("message", { ...request, id: "other-session" });
    await vi.waitFor(() => expect(child.messages).toHaveLength(2));
    expect(child.messages).toContainEqual({ type: "response", id: "expired", error: "请先登录并选择工作区" });
    expect(child.messages).toContainEqual({ type: "response", id: "other-session", result: { ok: true } });
    expect(child.kill).not.toHaveBeenCalled();
  },
);

it("rejects a result tagged with a different method and ignores the late duplicate", async () => {
  const child = new FakeWorker();
  workers.fork.mockReturnValueOnce(child);
  const host = new RuntimeHost("/app", vi.fn(), vi.fn());
  const wrong = expect(host.call({ method: "projects", payload: undefined })).rejects.toThrow("响应不匹配");
  await vi.waitFor(() => expect(child.messages).toHaveLength(1));
  child.emit("message", { type: "result", id: child.messages[0].id, method: "close", result: null });
  await wrong;
  child.reply(0, []);
  const next = host.call({ method: "projects", payload: undefined });
  await vi.waitFor(() => expect(child.messages).toHaveLength(2));
  child.reply(1, ["current"]);
  await expect(next).resolves.toEqual(["current"]);
});
