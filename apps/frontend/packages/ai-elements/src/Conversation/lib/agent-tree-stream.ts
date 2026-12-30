import { getToolName, isToolUIPart } from "ai/ui";

import type { ChatUIMessage } from "./chat-message";
import {
  followCloudAgentTree,
  followDelegatedTaskStream,
  type DelegatedTaskStreamFrame,
} from "./delegated-task-stream";

export interface ChildStreamSnapshot {
  readonly taskId: string;
  readonly parentSessionId?: string;
  readonly name: string;
  readonly frame?: DelegatedTaskStreamFrame;
  readonly error?: string;
  readonly retry?: () => void;
}

export function childStreamKey(taskId: string, parentSessionId?: string) {
  return JSON.stringify([parentSessionId, taskId]);
}

/** The root conversation owns observation, independently of mounted/expanded cards. */
export class AgentTreeStream {
  private static readonly bodyFrameDelay = 50;
  private readonly listeners = new Set<() => void>();
  private readonly subscriptions = new Map<string, AbortController>();
  private readonly bodyFrameTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private snapshot: ReadonlyMap<string, ChildStreamSnapshot> = new Map();
  private cloudSubscription?: AbortController;
  private cloudError?: string;
  private active = true;
  private rootMessages: readonly ChatUIMessage[] = [];

  constructor(
    private readonly host:
      | { kind: "cloud"; product: "chat" | "canvas" }
      | Parameters<typeof followDelegatedTaskStream>[0],
    private readonly conversationId: string,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;
  getCloudError = () => this.cloudError;

  observe(messages: readonly ChatUIMessage[], parentSessionId?: string): void {
    const previous = parentSessionId === undefined ? this.rootMessages : undefined;
    if (parentSessionId === undefined) this.rootMessages = messages;
    if (!this.active) return;
    for (const [index, message] of messages.entries()) {
      if (message === previous?.[index] || message.metadata?.fork) continue;
      for (const part of message.parts) {
        if (
          !isToolUIPart(part) ||
          !["spawn_agent", "followup_task"].includes(getToolName(part)) ||
          part.state !== "output-available"
        )
          continue;
        const output = part.output as { taskId?: unknown } | null;
        if (!output || typeof output.taskId !== "string") continue;
        const taskId = output.taskId;
        const key = childStreamKey(taskId, parentSessionId);
        if (this.snapshot.has(key)) continue;
        const input = part.input as { task_name?: string } | undefined;
        const child = { taskId, parentSessionId, name: input?.task_name ?? taskId };
        if (this.host.kind === "local") this.followLocal(this.host, key, child);
        else {
          this.publish(key, child);
          if (!this.cloudError) this.followCloud();
        }
      }
    }
  }

  retryCloud = () => {
    if (!this.active || !this.cloudError) return;
    this.cloudError = undefined;
    this.followCloud();
    this.notify();
  };

  private publishFrame(key: string, child: ChildStreamSnapshot, frame: DelegatedTaskStreamFrame) {
    const previous = this.snapshot.get(key)?.frame;
    if (previous && (previous.childSessionId !== frame.childSessionId || previous.cursor >= frame.cursor)) return false;
    this.snapshot = new Map(this.snapshot).set(key, { ...child, frame });
    this.observe(frame.messages, frame.childSessionId);
    const urgent =
      !previous ||
      previous.status !== frame.status ||
      previous.interactionBindings.length > 0 ||
      frame.interactionBindings.length > 0;
    if (urgent) {
      this.flushBodyFrame(key);
      this.notify();
    } else if (!this.bodyFrameTimers.has(key)) {
      this.bodyFrameTimers.set(
        key,
        setTimeout(() => {
          this.bodyFrameTimers.delete(key);
          if (this.active) this.notify();
        }, AgentTreeStream.bodyFrameDelay),
      );
    }
    return true;
  }

  private flushBodyFrame(key: string) {
    const timer = this.bodyFrameTimers.get(key);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.bodyFrameTimers.delete(key);
  }

  private followCloud() {
    if (!this.active || this.cloudSubscription || this.host.kind !== "cloud") return;
    const stop = new AbortController();
    this.cloudSubscription = stop;
    void followCloudAgentTree(
      this.conversationId,
      ({ taskId, parentSessionId, name, frame }) => {
        if (stop.signal.aborted) return;
        const key = childStreamKey(taskId, parentSessionId);
        this.publishFrame(key, { taskId, parentSessionId, name }, frame);
      },
      stop.signal,
      this.host.product,
    ).catch((cause: unknown) => {
      if (stop.signal.aborted) return;
      this.cloudSubscription = undefined;
      this.cloudError = cause instanceof Error ? cause.message : "子任务消息流读取失败";
      this.notify();
    });
  }

  private followLocal(host: Parameters<typeof followDelegatedTaskStream>[0], key: string, child: ChildStreamSnapshot) {
    if (!this.active || this.subscriptions.has(key)) return;
    const stop = new AbortController();
    this.subscriptions.set(key, stop);
    this.publish(key, { ...child, frame: this.snapshot.get(key)?.frame });
    void followDelegatedTaskStream(
      host,
      this.conversationId,
      child.taskId,
      child.parentSessionId,
      (frame) => {
        if (stop.signal.aborted) return;
        this.publishFrame(key, child, frame);
      },
      stop.signal,
    ).catch((cause: unknown) => {
      if (stop.signal.aborted) return;
      this.subscriptions.delete(key);
      this.publish(key, {
        ...this.snapshot.get(key)!,
        error: cause instanceof Error ? cause.message : "子任务消息流读取失败",
        retry: () => this.followLocal(host, key, child),
      });
    });
  }

  private publish(key: string, value: ChildStreamSnapshot) {
    this.flushBodyFrame(key);
    this.snapshot = new Map(this.snapshot).set(key, value);
    this.notify();
  }

  private notify() {
    this.listeners.forEach((listener) => listener());
  }

  start() {
    if (this.active) return;
    this.active = true;
    const messages = this.rootMessages;
    this.rootMessages = [];
    this.observe(messages);
  }

  dispose() {
    this.active = false;
    this.cloudSubscription?.abort();
    this.cloudSubscription = undefined;
    this.cloudError = undefined;
    this.subscriptions.forEach((stop) => stop.abort());
    this.subscriptions.clear();
    this.bodyFrameTimers.forEach(clearTimeout);
    this.bodyFrameTimers.clear();
    this.snapshot = new Map();
  }
}
