import { getToolName, isToolUIPart } from "ai";

import type { ChatUIMessage } from "./chat-message";
import { followDelegatedTaskStream, type DelegatedTaskStreamFrame } from "./delegated-task-stream";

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
  private active = true;
  private rootMessages: readonly ChatUIMessage[] = [];

  constructor(
    private readonly host: Parameters<typeof followDelegatedTaskStream>[0],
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
        this.follow(key, { taskId, parentSessionId, name: input?.task_name ?? taskId });
      }
    }
  }

  private follow(key: string, child: ChildStreamSnapshot) {
    if (!this.active || this.subscriptions.has(key)) return;
    const stop = new AbortController();
    this.subscriptions.set(key, stop);
    this.publish(key, child);
    void followDelegatedTaskStream(
      this.host,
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
        retry: () => this.follow(key, child),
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
    this.subscriptions.forEach((stop) => stop.abort());
    this.subscriptions.clear();
    this.snapshot = new Map();
  }
}
