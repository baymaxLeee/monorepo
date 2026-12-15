import type { DesktopBridge, LocalEvent, LocalStream, LocalSessionSnapshot } from "@repo/shared/desktop";
import { describe, expect, test, vi } from "vitest";

import { attachLocalStream, LocalChatTransport } from "./transport";

const sessionSnapshot = {
  id: "local",
  mode: "local",
  title: "Local",
  workspace: "/projects/comer",
  model: "test-model",
  providerId: "provider",
  reasoningEffort: "medium",
  authorizationMode: "ask-for-approval",
  pluginActivations: [],
  status: "running",
  turnId: "turn",
  error: null,
  updatedAt: "2026-11-20T00:00:00Z",
  pendingInputs: [],
  contextUsage: null,
  interactionBindings: [],
  messages: [],
  branches: [],
  historyCursor: null,
} satisfies LocalSessionSnapshot;

function snapshot(): LocalStream {
  return {
    sessionSnapshot,
    segment: {
      id: "segment",
      chunks: [{ type: "start", messageId: "assistant" }],
      nextIndex: 1,
    },
  };
}

function fixture(value: LocalStream) {
  const listeners = new Set<(event: LocalEvent) => void>();
  async function admit() {
    const chunks = value.segment?.chunks ?? [];
    for (const [index, chunk] of [...chunks, null].entries()) {
      for (const notify of listeners)
        notify({ type: "stream", sessionId: sessionSnapshot.id, segmentId: "admitted", index, chunk });
    }
    return "admitted";
  }
  const bridge = {
    subscribe: (listener: (event: LocalEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    openStream: vi.fn(async () => value),
    getSession: vi.fn(async () => value.sessionSnapshot),
    send: vi.fn(admit),
    stop: vi.fn(async () => {}),
  } as unknown as DesktopBridge;
  return {
    bridge,
    listeners,
    emit: (event: LocalEvent) => {
      for (const listener of listeners) listener(event);
    },
  };
}

describe("native UIMessage IPC transport", () => {
  test("delivers the admitted segment even when it finishes before send returns", async () => {
    const value = snapshot();
    value.segment = null;
    const f = fixture(value);
    const transport = new LocalChatTransport(f.bridge, sessionSnapshot.id);
    vi.mocked(f.bridge.send).mockImplementation(async () => {
      f.emit({ type: "stream", sessionId: sessionSnapshot.id, segmentId: "old", index: 0, chunk: null });
      f.emit({
        type: "stream",
        sessionId: sessionSnapshot.id,
        segmentId: "new",
        index: 0,
        chunk: { type: "start", messageId: "answer" },
      });
      f.emit({ type: "stream", sessionId: sessionSnapshot.id, segmentId: "new", index: 1, chunk: null });
      return "new";
    });
    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId: sessionSnapshot.id,
      messageId: "message",
      abortSignal: undefined,
      messages: [{ id: "message", role: "user", parts: [{ type: "text", text: "fast" }] }],
    });
    const reader = stream.getReader();
    expect((await reader.read()).value).toEqual({ type: "start", messageId: "answer" });
    expect((await reader.read()).done).toBe(true);
    expect(f.bridge.openStream).not.toHaveBeenCalled();
    expect(f.listeners.size).toBe(0);
  });

  test("sends native text and file parts through the Desktop bridge", async () => {
    const value = snapshot();
    value.segment = null;
    const f = fixture(value);
    const transport = new LocalChatTransport(f.bridge, sessionSnapshot.id);

    const filePart = {
      type: "file",
      mediaType: "image/png",
      filename: "brief.png",
      providerMetadata: { desktop: { ref: "/private/attachments/brief.png" } },
      url: "data:image/png;base64,aGVsbG8=",
    } as const;
    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId: sessionSnapshot.id,
      messageId: "message",
      messages: [
        {
          id: "message",
          role: "user",
          parts: [{ type: "text", text: "检查附件" }, filePart],
        },
      ],
      abortSignal: undefined,
    });

    expect(f.bridge.send).toHaveBeenCalledWith(
      sessionSnapshot.id,
      [
        { type: "text", text: "检查附件" },
        {
          type: "file",
          mediaType: "image/png",
          filename: "brief.png",
          ref: "/private/attachments/brief.png",
        },
      ],
      "message",
    );
    expect(await stream.getReader().read()).toEqual({ done: true, value: undefined });
  });

  test("opts Agent UI turns into the native client capability", async () => {
    const value = snapshot();
    value.segment = null;
    const f = fixture(value);
    const transport = new LocalChatTransport(f.bridge, sessionSnapshot.id, true);

    await transport.sendMessages({
      trigger: "submit-message",
      chatId: sessionSnapshot.id,
      messageId: "message",
      messages: [{ id: "message", role: "user", parts: [{ type: "text", text: "配置页面" }] }],
      abortSignal: undefined,
    });

    expect(f.bridge.send).toHaveBeenCalledWith(sessionSnapshot.id, [{ type: "text", text: "配置页面" }], "message", {
      uiAgent: "ui-sdk",
    });
  });

  test("refuses to replay an assistant message that is not a completed client tool", async () => {
    const value = snapshot();
    value.segment = null;
    const f = fixture(value);
    const transport = new LocalChatTransport(f.bridge, sessionSnapshot.id);

    await expect(
      transport.sendMessages({
        trigger: "submit-message",
        chatId: sessionSnapshot.id,
        messageId: "assistant",
        messages: [{ id: "assistant", role: "assistant", parts: [{ type: "text", text: "do not replay" }] }],
        abortSignal: undefined,
      }),
    ).rejects.toThrow("请发送新消息继续");
  });

  test("deduplicates events racing with replay and preserves native chunk order", async () => {
    const value = snapshot();
    value.segment!.nextIndex = 8;
    const f = fixture(value);
    vi.mocked(f.bridge.openStream).mockImplementation(async () => {
      f.emit({
        type: "stream",
        sessionId: sessionSnapshot.id,
        segmentId: "segment",
        index: 7,
        chunk: value.segment!.chunks[0]!,
      });
      f.emit({
        type: "stream",
        sessionId: sessionSnapshot.id,
        segmentId: "segment",
        index: 8,
        chunk: { type: "text-start", id: "text" },
      });
      return value;
    });
    const connection = await attachLocalStream(f.bridge, sessionSnapshot.id);
    f.emit({
      type: "stream",
      sessionId: sessionSnapshot.id,
      segmentId: "segment",
      index: 9,
      chunk: { type: "text-delta", id: "text", delta: "你好" },
    });
    f.emit({ type: "stream", sessionId: sessionSnapshot.id, segmentId: "segment", index: 10, chunk: null });
    const reader = connection.stream!.getReader();
    const chunks = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
    }
    expect(chunks.map((chunk) => chunk.type)).toEqual(["start", "text-start", "text-delta"]);
    expect(f.listeners.size).toBe(0);
  });

  test("renderer detachment closes only its subscriber", async () => {
    const f = fixture(snapshot());
    const connection = await attachLocalStream(f.bridge, sessionSnapshot.id);
    connection.dispose();
    expect(f.listeners.size).toBe(0);
    expect(f.bridge.stop).not.toHaveBeenCalled();
    const reader = connection.stream!.getReader();
    await reader.read();
    expect((await reader.read()).done).toBe(true);
  });

  test("disposing the transport detaches a replay already handed to the renderer", async () => {
    const f = fixture(snapshot());
    const transport = new LocalChatTransport(f.bridge, sessionSnapshot.id);
    await transport.load();
    const stream = await transport.reconnectToStream();
    const reader = stream!.getReader();
    await reader.read();
    transport.dispose();
    expect(f.listeners.size).toBe(0);
    expect((await reader.read()).done).toBe(true);
    expect(f.bridge.stop).not.toHaveBeenCalled();
  });

  test("refuses missing chunks", async () => {
    const f = fixture(snapshot());
    const connection = await attachLocalStream(f.bridge, sessionSnapshot.id);
    const reader = connection.stream!.getReader();
    await reader.read();
    f.emit({ type: "stream", sessionId: sessionSnapshot.id, segmentId: "segment", index: 4, chunk: null });
    await expect(reader.read()).rejects.toThrow("缺失");
    expect(f.listeners.size).toBe(0);
  });

  test("loads completed native history without replaying a finished turn", async () => {
    const value = snapshot();
    value.segment = null;
    const f = fixture(value);
    const transport = new LocalChatTransport(f.bridge, sessionSnapshot.id);
    expect(await transport.load()).toEqual(sessionSnapshot);
    expect(await transport.reconnectToStream()).toBe(null);
    expect(f.listeners.size).toBe(0);
  });
});

test("native fork history uses the shared chat schema and fails closed before subscription on invalid metadata", async () => {
  const value = snapshot();
  const fork = { messageId: "answer", conversationId: "cd4b4034-a71f-412b-83a9-5487fee305a3" };
  value.sessionSnapshot = {
    ...value.sessionSnapshot,
    messages: [{ role: "assistant", id: "answer", metadata: { fork }, parts: [{ type: "text", text: "reply" }] }],
  };
  const f = fixture(value);
  const transport = new LocalChatTransport(f.bridge, "local");
  expect((await transport.load()).messages[0]?.metadata).toEqual({ fork });
  fork.conversationId = "x".repeat(36);
  await expect(transport.load()).rejects.toThrow("格式校验失败");
  expect(f.listeners.size).toBe(0);
});
