import { randomUUID } from "node:crypto";

import { delegatedTaskChildSessionId, projectDelegatedTaskStreamFrame } from "@repo/runtime-core";

import type { LocalSessionCommands } from "../../contracts/bridge.generated";
import type { LocalJournal } from "./journal";
import type { LocalSessionOptions } from "./session-manager";
import type { LocalSessionStore } from "./session-store";

export class DelegatedStreams {
  private readonly subscriptions = new Map<
    string,
    { root: string; controller: AbortController; done: Promise<void> }
  >();
  constructor(
    private readonly journal: LocalJournal,
    private readonly store: LocalSessionStore,
    private readonly options: Pick<LocalSessionOptions, "emit" | "reportTaskError">,
  ) {}
  open(
    id: string,
    taskId: string,
    parentSessionId = id,
  ): Awaited<ReturnType<LocalSessionCommands["openDelegatedTaskStream"]>> {
    let ancestor = parentSessionId;
    const visited = new Set<string>();
    while (ancestor !== id && !visited.has(ancestor)) {
      visited.add(ancestor);
      const parent = this.journal.delegatedParent(ancestor);
      if (!parent) throw new Error("子任务来源不属于当前 Session tree");
      ancestor = parent.sessionId;
    }
    if (ancestor !== id) throw new Error("子任务来源包含循环 Session ownership");
    const childSessionId = delegatedTaskChildSessionId(this.journal.loadProjection(parentSessionId).view, taskId);
    if (!childSessionId) throw new Error("此会话中没有该子任务");
    const subscriptionId = randomUUID();
    const controller = new AbortController();
    const stored = this.store.has(childSessionId);
    const initial = stored ? this.journal.loadProjection(childSessionId) : null;
    const providers = new Map<number, string>();
    const providerForRevision = (revision: number) => {
      const cached = providers.get(revision);
      if (cached !== undefined) return cached;
      const { providerId } = this.journal.settings(childSessionId, revision);
      providers.set(revision, providerId);
      return providerId;
    };
    const initialFrame = projectDelegatedTaskStreamFrame(childSessionId, initial, providerForRevision);
    if (initial?.view.session.status === "ended") return { subscriptionId, frame: initialFrame };
    const done = (async () => {
      try {
        for await (const _line of this.journal.subscribe(childSessionId, initialFrame.cursor, controller.signal)) {
          if (controller.signal.aborted) break;
          const projection = this.journal.loadProjection(childSessionId);
          const frame = projectDelegatedTaskStreamFrame(childSessionId, projection, providerForRevision);
          this.options.emit({
            type: "delegated-task-stream",
            subscriptionId,
            frame,
          });
          if (projection.view.session.status === "ended") break;
        }
      } catch (error) {
        if (!controller.signal.aborted)
          this.options.reportTaskError(error, { parentSessionId, taskId, operation: "subscribe" });
      } finally {
        this.subscriptions.delete(subscriptionId);
        this.options.emit({ type: "delegated-task-stream", subscriptionId, frame: null });
      }
    })();
    this.subscriptions.set(subscriptionId, { root: id, controller, done });
    return { subscriptionId, frame: initialFrame };
  }
  cancel(subscriptionId: string) {
    this.subscriptions.get(subscriptionId)?.controller.abort();
  }
  async close(root?: string) {
    const stopped: Promise<void>[] = [];
    for (const sub of this.subscriptions.values()) {
      if (root !== undefined && root !== sub.root) continue;
      sub.controller.abort();
      stopped.push(sub.done);
    }
    await Promise.allSettled(stopped);
  }
}
