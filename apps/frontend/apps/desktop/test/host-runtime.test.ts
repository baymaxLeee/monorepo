import { EventEmitter } from "node:events";

import { beforeEach, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ fork: vi.fn() }));

vi.mock("electron", () => ({ utilityProcess: { fork: electron.fork } }));

import { RuntimeHost } from "../electron/host-runtime";

class FakeUtilityProcess extends EventEmitter {
  readonly messages: Record<string, unknown>[] = [];
  readonly kill = vi.fn();

  postMessage(message: Record<string, unknown>) {
    this.messages.push(message);
  }

  reply(index: number, result: unknown = null) {
    const request = this.messages[index];
    this.emit("message", { type: "result", id: request.id, result });
  }
}

beforeEach(() => electron.fork.mockReset());

it("restarts an exited worker and reopens the persisted local runtime", async () => {
  const first = new FakeUtilityProcess();
  const second = new FakeUtilityProcess();
  electron.fork.mockReturnValueOnce(first).mockReturnValueOnce(second);
  const events: { type: string; message?: string }[] = [];
  const host = new RuntimeHost("/app", vi.fn(), (event) => events.push(event));
  const settings = { directory: "/sessions" };

  const opened = host.call("open", settings);
  await vi.waitFor(() => expect(first.messages).toHaveLength(1));
  first.reply(0);
  await opened;

  first.emit("exit", 1);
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
  const first = new FakeUtilityProcess();
  const second = new FakeUtilityProcess();
  electron.fork.mockReturnValueOnce(first).mockReturnValueOnce(second);
  const events: { type: string; message?: string }[] = [];
  const host = new RuntimeHost("/app", vi.fn(), (event) => events.push(event));

  const opened = host.call("open", { directory: "/sessions" });
  await vi.waitFor(() => expect(first.messages).toHaveLength(1));
  first.reply(0);
  await opened;
  first.emit("exit", 1);
  await vi.waitFor(() => expect(second.messages).toHaveLength(1));
  second.emit("exit", 1);

  await vi.waitFor(() => expect(events.at(-1)?.message).toContain("恢复失败"));
  await expect(host.call("list")).rejects.toThrow(/恢复失败|运行时退出/);
  expect(electron.fork).toHaveBeenCalledTimes(2);
  await host.close();
});

it("accepts a native model error part as a clean terminal event", async () => {
  const child = new FakeUtilityProcess();
  electron.fork.mockReturnValue(child);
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

it("preserves a rejected inference response instead of reporting a model protocol error", async () => {
  const child = new FakeUtilityProcess();
  electron.fork.mockReturnValue(child);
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
  const child = new FakeUtilityProcess();
  electron.fork.mockReturnValue(child);
  const response = Response.json({ code: "forbidden", message: "Workspace access denied" }, { status: 403 });
  new RuntimeHost("/app", vi.fn().mockResolvedValue(response), vi.fn());

  child.emit("message", { type: "request", id: `request-${method}`, method, payload });

  await vi.waitFor(() => expect(child.messages).toHaveLength(1));
  expect(child.messages).toEqual([{ type: "response", id: `request-${method}`, error: "Workspace access denied" }]);
});

it("does not impose the short control-plane timeout on media generation", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  try {
    const child = new FakeUtilityProcess();
    electron.fork.mockReturnValue(child);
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
      payload: { tool: "generate_images", ownerRef: "a".repeat(64) },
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
  const child = new FakeUtilityProcess();
  electron.fork.mockReturnValue(child);
  const payload = { tool: "generate_video", ownerRef: "b".repeat(64) };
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

it("uses the explicit media cancellation command for a semantic tool abort", async () => {
  const child = new FakeUtilityProcess();
  electron.fork.mockReturnValue(child);
  const identity = { tool: "generate_images", ownerRef: "c".repeat(64) };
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
  expect(fetchApi.mock.calls[1]?.[1]?.body).toBe(JSON.stringify(identity));
});

it("returns a terminal media generation failure without reconnecting", async () => {
  const child = new FakeUtilityProcess();
  electron.fork.mockReturnValue(child);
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
    payload: { tool: "generate_images", ownerRef: "d".repeat(64) },
  });

  await vi.waitFor(() => expect(child.messages).toHaveLength(1));
  expect(fetchApi).toHaveBeenCalledTimes(1);
  expect(child.messages).toEqual([
    { type: "response", id: "request-media-failed", error: "configured endpoint is unavailable" },
  ]);
});

it("converts a truncated HTTP model body into a safe native error part", async () => {
  const child = new FakeUtilityProcess();
  electron.fork.mockReturnValue(child);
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
