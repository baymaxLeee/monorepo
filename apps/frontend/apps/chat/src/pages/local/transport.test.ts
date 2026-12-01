import type { DesktopBridge, DesktopEvent, LocalStream, LocalThread } from "@repo/runtime/desktop";
import { describe, expect, test, vi } from "vitest";

import { attachLocalStream, LocalChatTransport } from "./transport";

const thread = {
  id: "local",
  mode: "local",
  title: "Local",
  workspace: "/projects/monorepo",
  providerId: "provider",
  reasoningEffort: "medium",
  approvalPolicy: "on-request",
  permissionProfile: ":workspace",
  pluginActivations: [],
  status: "running",
  turnId: "turn",
  error: null,
  updatedAt: "2026-11-20T00:00:00Z",
  pendingInputs: [],
  contextUsage: null,
  messages: [],
  branches: [],
  historyCursor: null,
} satisfies LocalThread;

function snapshot(): LocalStream {
  return {
    thread,
    segment: {
      id: "segment",
      chunks: [{ type: "start", messageId: "assistant" }],
      nextIndex: 1,
    },
  };
}

function fixture(value: LocalStream) {
  const listeners = new Set<(event: DesktopEvent) => void>();
  async function admit() {
    const chunks = value.segment?.chunks ?? [];
    for (const [index, chunk] of [...chunks, null].entries()) {
      for (const notify of listeners)
        notify({ type: "stream", threadId: thread.id, segmentId: "admitted", index, chunk });
    }
    return "admitted";
  }
  const bridge = {
    subscribe: (listener: (event: DesktopEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    openStream: vi.fn(async () => value),
    getThread: vi.fn(async () => value.thread),
    send: vi.fn(admit),
    continueClientTool: vi.fn(admit),
    stop: vi.fn(async () => {}),
  } as unknown as DesktopBridge;
  return {
    bridge,
    listeners,
    emit: (event: DesktopEvent) => {
      for (const listener of listeners) listener(event);
    },
  };
}

describe("native UIMessage IPC transport", () => {
  test("delivers the admitted segment even when it finishes before send returns", async () => {
    const value = snapshot();
    value.segment = null;
    const f = fixture(value);
    const transport = new LocalChatTransport(f.bridge, thread.id);
    vi.mocked(f.bridge.send).mockImplementation(async () => {
      f.emit({ type: "stream", threadId: thread.id, segmentId: "old", index: 0, chunk: null });
      f.emit({
        type: "stream",
        threadId: thread.id,
        segmentId: "new",
        index: 0,
        chunk: { type: "start", messageId: "answer" },
      });
      f.emit({ type: "stream", threadId: thread.id, segmentId: "new", index: 1, chunk: null });
      return "new";
    });
    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId: thread.id,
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
    const transport = new LocalChatTransport(f.bridge, thread.id);

    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId: thread.id,
      messageId: "message",
      messages: [
        {
          id: "message",
          role: "user",
          parts: [
            { type: "text", text: "检查附件" },
            { type: "file", mediaType: "text/plain", filename: "brief.txt", url: "data:text/plain;base64,aGVsbG8=" },
          ],
        },
      ],
      abortSignal: undefined,
    });

    expect(f.bridge.send).toHaveBeenCalledWith(
      thread.id,
      [
        { type: "text", text: "检查附件" },
        { type: "file", mediaType: "text/plain", filename: "brief.txt", url: "data:text/plain;base64,aGVsbG8=" },
      ],
      "message",
    );
    expect(await stream.getReader().read()).toEqual({ done: true, value: undefined });
  });

  test("opts Agent UI turns in and continues the current native turn with the assistant tool result", async () => {
    const value = snapshot();
    value.segment = null;
    const f = fixture(value);
    const transport = new LocalChatTransport(f.bridge, thread.id, true);
    const assistant = {
      id: "assistant",
      role: "assistant" as const,
      parts: [
        {
          type: "tool-snapshot" as const,
          toolCallId: "snapshot-call",
          state: "output-available" as const,
          providerExecuted: false,
          toolMetadata: { agent: { execution: "client", uiKind: "agent-ui" } },
          input: {},
          output: { ok: true, status: "completed", data: [] },
        },
      ],
    };

    await transport.sendMessages({
      trigger: "submit-message",
      chatId: thread.id,
      messageId: "message",
      messages: [{ id: "message", role: "user", parts: [{ type: "text", text: "配置页面" }] }],
      abortSignal: undefined,
    });
    await transport.sendMessages({
      trigger: "submit-message",
      chatId: thread.id,
      messageId: assistant.id,
      messages: [assistant],
      abortSignal: undefined,
    });

    expect(f.bridge.send).toHaveBeenCalledWith(thread.id, [{ type: "text", text: "配置页面" }], "message", {
      uiAgent: "ui-sdk",
    });
    expect(f.bridge.continueClientTool).toHaveBeenCalledWith(thread.id, "turn", assistant);
  });

  test("continues a built-in client tool without opting into Agent UI", async () => {
    const value = snapshot();
    value.segment = null;
    const f = fixture(value);
    const transport = new LocalChatTransport(f.bridge, thread.id);
    const assistant = {
      id: "assistant",
      role: "assistant" as const,
      parts: [
        {
          type: "tool-ask_user" as const,
          toolCallId: "ask",
          state: "output-available" as const,
          providerExecuted: false,
          toolMetadata: { agent: { execution: "client", uiKind: "ask-user" } },
          input: {},
          output: { ok: true, status: "completed", data: { answers: {} } },
        },
      ],
    };

    await transport.sendMessages({
      trigger: "submit-message",
      chatId: thread.id,
      messageId: assistant.id,
      messages: [assistant],
      abortSignal: undefined,
    });

    expect(f.bridge.continueClientTool).toHaveBeenCalledWith(thread.id, "turn", assistant);
  });

  test("continues a tool approval through the same assistant-message transport", async () => {
    const value = snapshot();

    const f = fixture(value);
    const transport = new LocalChatTransport(f.bridge, thread.id);
    const assistant = {
      id: "assistant",
      role: "assistant" as const,
      parts: [
        {
          type: "tool-bash" as const,
          toolCallId: "shell",
          state: "approval-responded" as const,
          input: { command: "touch marker.txt" },
          approval: { id: "approval", approved: true },
        },
      ],
    };

    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId: thread.id,
      messageId: assistant.id,
      messages: [assistant],
      abortSignal: undefined,
    });

    expect(f.bridge.continueClientTool).toHaveBeenCalledWith(thread.id, "turn", assistant);
    expect((await stream.getReader().read()).value?.type).toBe("start");
  });

  test("refuses to replay an assistant message that is not a completed client tool", async () => {
    const value = snapshot();
    value.segment = null;
    const f = fixture(value);
    const transport = new LocalChatTransport(f.bridge, thread.id);

    await expect(
      transport.sendMessages({
        trigger: "submit-message",
        chatId: thread.id,
        messageId: "assistant",
        messages: [{ id: "assistant", role: "assistant", parts: [{ type: "text", text: "do not replay" }] }],
        abortSignal: undefined,
      }),
    ).rejects.toThrow("请发送新消息继续");
    expect(f.bridge.continueClientTool).not.toHaveBeenCalled();
  });

  test("deduplicates events racing with replay and preserves native chunk order", async () => {
    const value = snapshot();
    value.segment!.nextIndex = 8;
    const f = fixture(value);
    vi.mocked(f.bridge.openStream).mockImplementation(async () => {
      f.emit({ type: "stream", threadId: thread.id, segmentId: "segment", index: 7, chunk: value.segment!.chunks[0]! });
      f.emit({
        type: "stream",
        threadId: thread.id,
        segmentId: "segment",
        index: 8,
        chunk: { type: "text-start", id: "text" },
      });
      return value;
    });
    const connection = await attachLocalStream(f.bridge, thread.id);
    f.emit({
      type: "stream",
      threadId: thread.id,
      segmentId: "segment",
      index: 9,
      chunk: { type: "text-delta", id: "text", delta: "你好" },
    });
    f.emit({ type: "stream", threadId: thread.id, segmentId: "segment", index: 10, chunk: null });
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
    const connection = await attachLocalStream(f.bridge, thread.id);
    connection.dispose();
    expect(f.listeners.size).toBe(0);
    expect(f.bridge.stop).not.toHaveBeenCalled();
    const reader = connection.stream!.getReader();
    await reader.read();
    expect((await reader.read()).done).toBe(true);
  });

  test("disposing the transport detaches a replay already handed to the renderer", async () => {
    const f = fixture(snapshot());
    const transport = new LocalChatTransport(f.bridge, thread.id);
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
    const connection = await attachLocalStream(f.bridge, thread.id);
    const reader = connection.stream!.getReader();
    await reader.read();
    f.emit({ type: "stream", threadId: thread.id, segmentId: "segment", index: 4, chunk: null });
    await expect(reader.read()).rejects.toThrow("缺失");
    expect(f.listeners.size).toBe(0);
  });

  test("loads completed native history without replaying a finished turn", async () => {
    const value = snapshot();
    value.segment = null;
    const f = fixture(value);
    const transport = new LocalChatTransport(f.bridge, thread.id);
    expect(await transport.load()).toEqual(thread);
    expect(await transport.reconnectToStream()).toBe(null);
    expect(f.listeners.size).toBe(0);
  });
});
