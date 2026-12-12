import type { RuntimeSessionProjection } from "../../hosts/fenced/storage.js";
import { freezeJson } from "../../protocol/canonical.js";
import type { CommitLine, Fact } from "../../protocol/session-events/index.js";
import { advanceSessionView } from "../../protocol/session-projection/fold.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import type { StoredRuntimeSession } from "../session/session.js";

export type DeliverSessionLine = (line: CommitLine<Fact>, view: SessionView) => void | Promise<void>;

/** One waiter set per physical owner. Nothing survives a lost fence. */
export function openSessionCommitPublisher(input: {
  readonly session: StoredRuntimeSession;
  readonly initial: RuntimeSessionProjection<SessionView>;
  readonly signal?: AbortSignal;
  readonly turnId?: string;
  readonly deliver: DeliverSessionLine;
}) {
  const stopped = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, stopped.signal]) : stopped.signal;
  let { view, position } = input.initial;
  const waiters = new Set<{
    readonly target: number;
    readonly resolve: () => void;
    readonly reject: (error: unknown) => void;
  }>();

  function rejectFailedWaiters() {
    for (const waiter of waiters) waiter.reject(signal.reason);
    waiters.clear();
  }
  signal.addEventListener("abort", rejectFailedWaiters, { once: true });

  // Block the subscriber before releasing a parked lease. A successor may
  // append its first result before the old owner's transaction returns.
  let handoff: Promise<boolean> | undefined;
  const running = (async () => {
    try {
      signal.throwIfAborted();
      for await (const line of input.session.streamJournal(position, signal)) {
        signal.throwIfAborted();
        if (handoff && (await handoff)) break;
        signal.throwIfAborted();
        const next = freezeJson(advanceSessionView(view, line).view);
        await input.deliver(line, next);
        signal.throwIfAborted();
        view = next;
        position = next.position;
        for (const waiter of waiters)
          if (position >= waiter.target) {
            waiters.delete(waiter);
            waiter.resolve();
          }
        if (input.turnId && view.turns[input.turnId]?.status === "settled") break;
      }
      stopped.abort(new Error("Session commit stream closed"));
    } catch (error) {
      stopped.abort(error);
    } finally {
      signal.removeEventListener("abort", rejectFailedWaiters);
    }
  })();

  const publishedThrough = (target: number, waitSignal?: AbortSignal): Promise<void> => {
    if (target <= position) return Promise.resolve();
    if (signal.aborted) return Promise.reject(signal.reason);
    if (waitSignal?.aborted) return Promise.reject(waitSignal.reason);
    return new Promise<void>((resolve, reject) => {
      const abort = () => {
        waiters.delete(waiter);
        waiter.reject(waitSignal?.reason);
      };
      const cleanup = () => waitSignal?.removeEventListener("abort", abort);
      const waiter = {
        target,
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (reason: unknown) => {
          cleanup();
          reject(reason);
        },
      };
      waiters.add(waiter);
      waitSignal?.addEventListener("abort", abort, { once: true });
    });
  };

  return {
    publishedThrough,
    async park(target: number, commit: () => Promise<boolean>) {
      if (position !== target) return false;
      signal.throwIfAborted();
      let unlock!: (parked: boolean) => void;
      handoff = new Promise<boolean>((resolve) => {
        unlock = resolve;
      });
      let parked = false;
      try {
        parked = await commit();
        return parked;
      } finally {
        if (!parked) handoff = undefined;
        unlock(parked);
      }
    },
    waitAfter: (position: number, waitSignal?: AbortSignal) => publishedThrough(position + 1, waitSignal),
    async [Symbol.asyncDispose]() {
      stopped.abort(new Error("Session commit publisher closed"));
      await running;
    },
  };
}
export type SessionCommitPublisher = ReturnType<typeof openSessionCommitPublisher>;
