import { validateChatMessages, type ChatUIMessage } from "@repo/ai-elements/conversation";
import type { DesktopBridge, DesktopEvent, LocalStream, LocalSessionSnapshot } from "@repo/runtime/desktop";
import type { ChatTransport, UIMessageChunk } from "ai";

import { localUIMessageParts } from "./local-user-message";

export type LocalChatSnapshot = Omit<LocalSessionSnapshot, "messages"> & { messages: ChatUIMessage[] };

type StreamEvent = Extract<DesktopEvent, { type: "stream" }>;

// Subscribe before taking the native snapshot, then discard replayed indices.
// Disconnecting a renderer only detaches its subscription; Stop is explicit.
type StreamCursor = NonNullable<LocalStream["segment"]>;

async function connectLocalStream<T extends { segment: StreamCursor | null }>(
  bridge: DesktopBridge,
  id: string,
  open: () => Promise<T>,
  signal?: AbortSignal,
) {
  let pending: StreamEvent[] = [],
    receive: ((event: StreamEvent) => void) | null = null;
  let detach = () => {};
  let failure: string | null = null,
    fail: ((message: string) => void) | null = null;
  signal?.throwIfAborted();
  const off = bridge.subscribe((event) => {
    if (event.type === "runtime-error") {
      failure = event.message;
      fail?.(event.message);
    }
    if (event.type === "stream" && event.sessionId === id) {
      if (receive) receive(event);
      else pending.push(event);
    }
  });
  const disconnect = () => {
    off();
    detach();
  };
  const unsubscribe = () => {
    signal?.removeEventListener("abort", disconnect);
    off();
  };
  signal?.addEventListener("abort", disconnect, { once: true });
  try {
    const snapshot = await open();
    signal?.throwIfAborted();
    const segment = snapshot.segment;
    if (!segment) {
      unsubscribe();
      return { snapshot, stream: null, dispose: unsubscribe };
    }
    let next = segment.nextIndex,
      ended = false;
    const stream = new ReadableStream<UIMessageChunk>({
      start(controller) {
        const close = () => {
          if (!ended) {
            ended = true;
            unsubscribe();
            controller.close();
          }
        };
        detach = close;
        fail = (message) => {
          if (!ended) {
            ended = true;
            unsubscribe();
            controller.error(new Error(message));
          }
        };
        receive = (event) => {
          if (ended || event.segmentId !== segment.id || event.index < next) return;
          if (event.index !== next) {
            fail?.("本地消息流缺失，请重新打开会话");
            return;
          }
          if (event.chunk === null) close();
          else {
            next++;
            controller.enqueue(event.chunk);
          }
        };
        for (const chunk of segment.chunks) controller.enqueue(chunk);
        for (const event of pending) receive(event);
        pending = [];
        if (failure) fail(failure);
      },
      cancel() {
        ended = true;
        unsubscribe();
      },
    });
    return {
      snapshot,
      stream,
      dispose: () => {
        unsubscribe();
        detach();
      },
    };
  } catch (error) {
    unsubscribe();
    throw error;
  }
}

export async function attachLocalStream(bridge: DesktopBridge, id: string, signal?: AbortSignal) {
  const { snapshot, stream, dispose } = await connectLocalStream(bridge, id, () => bridge.openStream(id), signal);
  return { sessionSnapshot: snapshot.sessionSnapshot, stream, dispose };
}

export class LocalChatTransport implements ChatTransport<ChatUIMessage> {
  readonly resumeStreamIsReplay = true;
  private subscription?: AbortController;
  private initial: Awaited<ReturnType<typeof attachLocalStream>> | null = null;
  constructor(
    private readonly bridge: DesktopBridge,
    private readonly id: string,
    private readonly uiAgent = false,
  ) {}
  private subscribe(parent?: AbortSignal) {
    this.dispose();
    this.subscription = new AbortController();
    return parent ? AbortSignal.any([parent, this.subscription.signal]) : this.subscription.signal;
  }
  async load(): Promise<LocalChatSnapshot> {
    const signal = this.subscribe();
    const connection = await attachLocalStream(this.bridge, this.id, signal);
    try {
      const messages = await validateChatMessages(connection.sessionSnapshot.messages);
      signal.throwIfAborted();
      this.initial = connection;
      return { ...connection.sessionSnapshot, messages };
    } catch (error) {
      connection.dispose();
      throw error;
    }
  }
  async sendMessages(options: Parameters<ChatTransport<ChatUIMessage>["sendMessages"]>[0]) {
    if (options.trigger !== "submit-message") throw new Error("本地会话不支持重新生成已执行的工具");
    const last = options.messages.at(-1);
    const signal = this.subscribe(options.abortSignal);
    signal.throwIfAborted();
    const connection = await connectLocalStream(
      this.bridge,
      this.id,
      async () => {
        let id: string | null;
        if (last?.role === "user") {
          const parts = localUIMessageParts(last.parts);
          if (!parts.length) throw new Error("需要用户消息");
          id = this.uiAgent
            ? await this.bridge.send(this.id, parts, last.id, { uiAgent: "ui-sdk" })
            : await this.bridge.send(this.id, parts, last.id);
        } else {
          throw new Error("请发送新消息继续；不会重放已经执行的工具");
        }
        return { segment: id ? { id, chunks: [], nextIndex: 0 } : null };
      },
      signal,
    );
    return (
      connection.stream ??
      new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.close();
        },
      })
    );
  }
  async reconnectToStream() {
    if (this.initial) {
      const connection = this.initial;
      this.initial = null;
      return connection.stream;
    }
    return (await attachLocalStream(this.bridge, this.id, this.subscribe())).stream;
  }
  dispose() {
    this.subscription?.abort();
    this.subscription = undefined;
    this.initial = null;
  }
}
