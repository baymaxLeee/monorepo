import type { RuntimeSessionProjection } from "../execution/journal.js";
import type { CommitLine, Fact } from "../protocol/session-events/index.js";
import { copyView, foldLine } from "../protocol/session-projection/fold.js";
import type { SessionView } from "../protocol/session-projection/tables.js";
import type { StoredRuntimeSession } from "./journal-session.js";
import { freezeProjection } from "./live-projection.js";

/**
 * Focused source port:
 * - Eve `execution/session-event-stream.ts::streamSessionLines` supplies the
 *   positioned durable tail and `execution/publish-session-events.ts` supplies
 *   `dispatcher.deliver(written)` before `dispatcher.react(written)`.
 * - Codex `core/src/session/mod.rs::notify_user_input_response` publishes the
 *   accepted answer before waking its cancellable waiter.
 * - Pi `durable/src/session/session.ts::followCommits` follows committed
 *   Session publications instead of the object that happened to write them.
 *
 * This port deliberately adds this repository's physical-attempt lifetime and
 * PostgreSQL/SQLite cursor adapters; those are local contracts, not upstream
 * behavior. The journal line is delivered before any waiter is released.
 */
export interface SessionCommitPublisher extends AsyncDisposable {
  publishedThrough(position: number, signal?: AbortSignal): Promise<void>;
  waitAfter(position: number, signal?: AbortSignal): Promise<void>;
}

export function openSessionCommitPublisher(input: {
  readonly session: StoredRuntimeSession;
  readonly initial: RuntimeSessionProjection<SessionView>;
  readonly signal?: AbortSignal;
  readonly deliver: (line: CommitLine<Fact>, view: SessionView) => void | Promise<void>;
}): SessionCommitPublisher {
  const stopped = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, stopped.signal]) : stopped.signal;
  let projection = input.initial;
  let publishedPosition = input.initial.position;
  let failure: unknown;
  const waiters = new Set<{
    readonly after: boolean;
    readonly position: number;
    readonly resolve: () => void;
    readonly reject: (error: unknown) => void;
  }>();

  const settle = () => {
    for (const waiter of [...waiters]) {
      if (failure !== undefined) {
        waiters.delete(waiter);
        waiter.reject(failure);
      } else if (waiter.after ? publishedPosition > waiter.position : publishedPosition >= waiter.position) {
        waiters.delete(waiter);
        waiter.resolve();
      }
    }
  };

  const running = (async () => {
    try {
      for await (const line of input.session.streamJournal(projection.position, signal)) {
        signal.throwIfAborted();
        const view = copyView(projection.view);
        foldLine(view, line, projection.position);
        projection = { sessionId: projection.sessionId, position: view.position, view: freezeProjection(view) };
        await input.deliver(line, projection.view);
        publishedPosition = projection.position;
        settle();
      }
    } catch (error) {
      if (!signal.aborted) failure = error;
    } finally {
      settle();
    }
  })();

  const wait = (position: number, after: boolean, waitSignal?: AbortSignal) => {
    if (failure !== undefined) return Promise.reject(failure);
    if (after ? publishedPosition > position : publishedPosition >= position) return Promise.resolve();
    waitSignal?.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      let abort = () => {};
      const cleanup = () => waitSignal?.removeEventListener("abort", abort);
      const waiter = {
        after,
        position,
        reject: (error: unknown) => {
          cleanup();
          reject(error);
        },
        resolve: () => {
          cleanup();
          resolve();
        },
      };
      abort = () => {
        waiters.delete(waiter);
        waiter.reject(waitSignal?.reason ?? new Error("Session commit publication was cancelled"));
      };
      waiters.add(waiter);
      waitSignal?.addEventListener("abort", abort, { once: true });
    });
  };

  return {
    publishedThrough: (position, waitSignal) => wait(position, false, waitSignal),
    waitAfter: (position, waitSignal) => wait(position, true, waitSignal),
    async [Symbol.asyncDispose]() {
      stopped.abort();
      await running;
      for (const waiter of waiters) waiter.reject(new Error("Session commit publisher closed"));
      waiters.clear();
    },
  };
}
