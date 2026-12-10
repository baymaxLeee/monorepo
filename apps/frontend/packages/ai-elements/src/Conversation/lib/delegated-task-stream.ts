import { authFetch, conversationDelegatedTaskStreamUrl } from "@repo/api";

import type { InteractionPresentationBinding } from "../hooks/useInteractionResponseController";
import type { ChatUIMessage } from "./chat-message";
import type { ConversationHost } from "./session-host";

type DelegatedTaskStreamHost =
  | { readonly kind: "cloud" }
  | { readonly kind: "local"; readonly bridge: Extract<ConversationHost, { kind: "local" }>["bridge"] };
type LocalDelegatedTaskStreamHost = Extract<DelegatedTaskStreamHost, { kind: "local" }>;

export interface DelegatedTaskStreamFrame {
  readonly childSessionId: string;
  readonly cursor: number;
  readonly status: "working" | "idle" | "ended";
  readonly messages: ChatUIMessage[];
  readonly interactionBindings: InteractionPresentationBinding[];
}

async function followCloud(
  conversationId: string,
  taskId: string,
  parentSessionId: string | undefined,
  onFrame: (frame: DelegatedTaskStreamFrame) => void,
  signal: AbortSignal,
) {
  let cursor: number | undefined;
  let childSessionId: string | undefined;
  while (!signal.aborted) {
    try {
      const response = await authFetch(
        conversationDelegatedTaskStreamUrl(conversationId, taskId, { parentSessionId, cursor }),
        { signal, headers: { Accept: "text/event-stream" } },
      );
      if (!response.ok || !response.body) throw new Error(`子任务消息流连接失败（${response.status}）`);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          buffer += next.value.replaceAll("\r\n", "\n");
          for (;;) {
            const boundary = buffer.indexOf("\n\n");
            if (boundary < 0) break;
            const event = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const data = event
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n");
            if (!data) continue;
            const frame = JSON.parse(data) as DelegatedTaskStreamFrame;
            if (childSessionId !== undefined && frame.childSessionId !== childSessionId)
              throw new Error("子任务消息流的 ChildSession 身份发生变化");
            childSessionId = frame.childSessionId;
            if (cursor !== undefined && frame.cursor <= cursor) continue;
            cursor = frame.cursor;
            onFrame(frame);
            if (frame.status === "ended") {
              await reader.cancel();
              return;
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof Error && /（4\d\d）$/u.test(error.message)) throw error;
    }
    await new Promise<void>((resolve) => {
      const finish = () => {
        globalThis.clearTimeout(timeout);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timeout = globalThis.setTimeout(finish, 250);
      signal.addEventListener("abort", finish, { once: true });
    });
  }
}

async function followLocal(
  host: LocalDelegatedTaskStreamHost,
  conversationId: string,
  taskId: string,
  parentSessionId: string | undefined,
  onFrame: (frame: DelegatedTaskStreamFrame) => void,
  signal: AbortSignal,
) {
  let subscriptionId: string | undefined;
  const pending: Parameters<Parameters<typeof host.bridge.subscribe>[0]>[0][] = [];
  let terminal = false;
  let disconnected = false;
  let finish: (() => void) | undefined;
  const receive = (event: (typeof pending)[number]) => {
    if (event.type !== "delegated-task-stream") return;
    if (!subscriptionId) pending.push(event);
    else if (event.subscriptionId === subscriptionId && !terminal) {
      if (!event.frame) {
        disconnected = true;
        finish?.();
        return;
      }
      const frame = event.frame as DelegatedTaskStreamFrame;
      onFrame(frame);
      if (frame.status === "ended") {
        terminal = true;
        finish?.();
      }
    }
  };
  const off = host.bridge.subscribe(receive);
  try {
    signal.throwIfAborted();
    const opened = await host.bridge.openDelegatedTaskStream(conversationId, taskId, parentSessionId);
    subscriptionId = opened.subscriptionId;
    const initial = opened.frame as DelegatedTaskStreamFrame;
    if (signal.aborted) return;
    onFrame(initial);
    terminal = initial.status === "ended";
    for (const event of pending) receive(event);
    pending.length = 0;
    await new Promise<void>((resolve) => {
      const done = () => {
        signal.removeEventListener("abort", done);
        finish = undefined;
        resolve();
      };
      finish = done;
      if (signal.aborted || terminal || disconnected) done();
      else signal.addEventListener("abort", done, { once: true });
    });
    if (disconnected && !signal.aborted) throw new Error("子任务消息流已断开");
  } finally {
    off();
    if (subscriptionId) await host.bridge.closeDelegatedTaskStream(subscriptionId).catch(() => undefined);
  }
}

export function followDelegatedTaskStream(
  host: DelegatedTaskStreamHost,
  conversationId: string,
  taskId: string,
  parentSessionId: string | undefined,
  onFrame: (frame: DelegatedTaskStreamFrame) => void,
  signal: AbortSignal,
) {
  return host.kind === "local"
    ? followLocal(host, conversationId, taskId, parentSessionId, onFrame, signal)
    : followCloud(conversationId, taskId, parentSessionId, onFrame, signal);
}
