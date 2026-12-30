import { authFetch, conversationDelegatedTreeStreamUrl } from "@repo/api";

import type { InteractionPresentationBinding } from "../hooks/useInteractionResponseController";
import type { ChatUIMessage } from "./chat-message";
import type { ConversationHost } from "./session-host";

type LocalDelegatedTaskStreamHost = Pick<Extract<ConversationHost, { kind: "local" }>, "bridge" | "kind">;
type RuntimeDelegatedTaskStreamFrame = Awaited<
  ReturnType<LocalDelegatedTaskStreamHost["bridge"]["openDelegatedTaskStream"]>
>["frame"];

export interface DelegatedTaskStreamFrame extends Omit<
  RuntimeDelegatedTaskStreamFrame,
  "messages" | "interactionBindings"
> {
  readonly messages: ChatUIMessage[];
  readonly interactionBindings: InteractionPresentationBinding[];
}

export interface DelegatedTreeStreamEvent {
  readonly taskId: string;
  readonly parentSessionId?: string;
  readonly name: string;
  readonly frame: DelegatedTaskStreamFrame;
}

export async function followCloudAgentTree(
  conversationId: string,
  onFrame: (event: DelegatedTreeStreamEvent) => void,
  signal: AbortSignal,
  product: "canvas" | "chat",
) {
  while (!signal.aborted) {
    try {
      const response = await authFetch(conversationDelegatedTreeStreamUrl(conversationId, product), {
        signal,
        headers: { Accept: "text/event-stream" },
      });
      if (!response.ok || !response.body) throw new Error(`子任务消息流连接失败（${response.status}）`);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          buffer += next.value;
          for (;;) {
            const boundary = /\r?\n\r?\n/u.exec(buffer);
            if (!boundary) break;
            const event = buffer.slice(0, boundary.index);
            buffer = buffer.slice(boundary.index + boundary[0].length);
            const data = event
              .split(/\r?\n/u)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n");
            if (!data) continue;
            onFrame(JSON.parse(data) as DelegatedTreeStreamEvent);
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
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
      if (signal.aborted) finish();
      else signal.addEventListener("abort", finish, { once: true });
    });
  }
}

function taskEnded(frame: DelegatedTaskStreamFrame) {
  return frame.status === "failed" || frame.status === "cancelled" || frame.status === "ended";
}

export async function followDelegatedTaskStream(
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
      if (taskEnded(frame)) {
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
    terminal = taskEnded(initial);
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
