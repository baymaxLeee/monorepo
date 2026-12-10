import { getToolName, isToolUIPart } from "ai";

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
  private readonly listeners = new Set<() => void>();
  private readonly subscriptions = new Map<string, AbortController>();
  private snapshot: ReadonlyMap<string, ChildStreamSnapshot> = new Map();
  private cloudSubscription?: AbortController;
  private cloudError?: string;
  private active = true;
  private rootMessages: readonly ChatUIMessage[] = [];

  constructor(
    private readonly host: { kind: "cloud" } | Parameters<typeof followDelegatedTaskStream>[0],
    private readonly conversationId: string,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;

  observe(messages: readonly ChatUIMessage[], parentSessionId?: string): void {
    if (parentSessionId === undefined) this.rootMessages = messages;
    if (!this.active) return;
    for (const message of messages) {
      if (message.metadata?.fork) continue;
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
          this.publish(key, this.cloudError ? { ...child, error: this.cloudError, retry: this.retryCloud } : child);
          if (!this.cloudError) this.followCloud();
        }
      }
    }
  }

  private retryCloud = () => {
    this.cloudError = undefined;
    this.followCloud();
  };

  private followCloud() {
    if (!this.active || this.cloudSubscription) return;
    const stop = new AbortController();
    this.cloudSubscription = stop;
    for (const [key, child] of this.snapshot) {
      if (child.error) this.publish(key, { ...child, error: undefined, retry: undefined });
    }
    void followCloudAgentTree(
      this.conversationId,
      ({ taskId, parentSessionId, name, frame }) => {
        if (stop.signal.aborted) return;
        const key = childStreamKey(taskId, parentSessionId);
        const previous = this.snapshot.get(key)?.frame;
        if (previous && (previous.childSessionId !== frame.childSessionId || previous.cursor >= frame.cursor)) return;
        this.publish(key, { taskId, parentSessionId, name, frame });
      },
      stop.signal,
    ).catch((cause: unknown) => {
      if (stop.signal.aborted) return;
      this.cloudSubscription = undefined;
      this.cloudError = cause instanceof Error ? cause.message : "子任务消息流读取失败";
      for (const [key, child] of this.snapshot) {
        if (child.frame?.status !== "ended")
          this.publish(key, { ...child, error: this.cloudError, retry: this.retryCloud });
      }
    });
  }

  private followLocal(host: Parameters<typeof followDelegatedTaskStream>[0], key: string, child: ChildStreamSnapshot) {
    if (!this.active || this.subscriptions.has(key)) return;
    const stop = new AbortController();
    this.subscriptions.set(key, stop);
    this.publish(key, child);
    void followDelegatedTaskStream(
      host,
      this.conversationId,
      child.taskId,
      child.parentSessionId,
      (frame) => {
        if (stop.signal.aborted) return;
        this.publish(key, { ...child, frame });
        this.observe(frame.messages, frame.childSessionId);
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
    this.snapshot = new Map(this.snapshot).set(key, value);
    this.listeners.forEach((listener) => listener());
  }

  start() {
    this.active = true;
    this.observe(this.rootMessages);
  }

  dispose() {
    this.active = false;
    this.cloudSubscription?.abort();
    this.cloudSubscription = undefined;
    this.cloudError = undefined;
    this.subscriptions.forEach((stop) => stop.abort());
    this.subscriptions.clear();
    this.snapshot = new Map();
  }
}
