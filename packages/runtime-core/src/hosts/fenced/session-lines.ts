import { createStreamChecker } from "#protocol/session-events/checker.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";

import { SessionLineContractError } from "../../harness/session-machine/lines.js";
import { canonicalDigest, freezeJson } from "../../protocol/canonical.js";
import { emptySessionView } from "../../protocol/session-projection/fold.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { RUNTIME_SESSION_COMMIT_RESCAN_MS } from "./storage.js";
import type { RuntimeSessionCommit, RuntimeSessionProjection } from "./storage.js";

/** One context per live Session and physical store. Concurrent handles share a
 * cursor; closing the last handle makes the entire context collectible. */
const stores = new WeakMap<object, Map<string, WeakRef<SessionProjectionContext>>>();
type Registration = {
  entries: Map<string, WeakRef<SessionProjectionContext>>;
  id: string;
  ref: WeakRef<SessionProjectionContext>;
};
const released = new FinalizationRegistry<Registration>(({ entries, id, ref }) => {
  if (entries.get(id) === ref) entries.delete(id);
});

export class SessionProjectionContext {
  private current?: { incarnation: string; view: SessionView };

  private constructor(readonly sessionId: string) {}

  static open(store: object, sessionId: string) {
    let entries = stores.get(store);
    if (!entries) {
      entries = new Map();
      stores.set(store, entries);
    }
    const existing = entries.get(sessionId)?.deref();
    if (existing) return existing;
    const context = new SessionProjectionContext(sessionId);
    const ref = new WeakRef(context);
    entries.set(sessionId, ref);
    released.register(context, { entries, id: sessionId, ref });
    return context;
  }

  /** A historical read never starts beyond the requested prefix. */
  prefix(incarnation: string, head: number, position: number): SessionView {
    if (!Number.isSafeInteger(position) || position < 0 || position > head)
      throw new Error(`Runtime Session ${this.sessionId} projection position is inconsistent`);
    const current = this.current;
    return current && current.incarnation === incarnation && current.view.position <= position
      ? current.view
      : freezeJson(emptySessionView());
  }

  publish(incarnation: string, view: SessionView): RuntimeSessionProjection<SessionView> {
    if (!this.current || this.current.incarnation !== incarnation || this.current.view.position <= view.position)
      this.current = { incarnation, view };
    return { sessionId: this.sessionId, position: view.position, view };
  }
}

interface StoredLine {
  readonly position: number;
  readonly digest: string;
  readonly line_json: RuntimeSessionCommit["line"];
}

function verifiedLine(sessionId: string, position: number, row: StoredLine) {
  if (Number(row.position) !== position)
    throw new Error(`Runtime Session ${sessionId} commit positions are not contiguous`);
  if (canonicalDigest(row.line_json) !== row.digest)
    throw new Error(`Runtime Session ${sessionId} commit ${position} is corrupt`);
  return row.line_json;
}

/** Fenced actor line store. Notifications are hints; the durable cursor
 * and the head from the same read snapshot determine what can be published.
 * A parent's child.opened can precede creation of the child's row. Its
 * journal has head 0 until the first Delivery is committed. */
export async function* subscribeSessionLines(
  sessionId: string,
  fromPosition: number,
  signal: AbortSignal | undefined,
  store: {
    watch(wake: () => void): (() => void | Promise<void>) | Promise<() => void | Promise<void>>;
    read(
      position: number,
      limit: number,
    ): { head: number; rows: readonly StoredLine[] } | Promise<{ head: number; rows: readonly StoredLine[] }>;
  },
): AsyncGenerator<RuntimeSessionCommit["line"], void> {
  if (signal?.aborted) return;
  let notify: (() => void) | undefined;
  const wake = () => notify?.();
  const unwatch = await store.watch(wake);
  let position = fromPosition;
  signal?.addEventListener("abort", wake);
  try {
    while (!signal?.aborted) {
      const notified = new Promise<void>((resolve) => {
        notify = resolve;
      });
      const { head, rows } = await store.read(position, 64);
      if (signal?.aborted) return;
      if (
        !Number.isSafeInteger(head) ||
        position > head ||
        position + rows.length > head ||
        (!rows.length && position < head)
      ) {
        throw new Error(`Runtime Session ${sessionId} commit positions are not contiguous`);
      }
      for (const row of rows) {
        if (signal?.aborted) return;
        yield verifiedLine(sessionId, position, row);
        position++;
      }
      if (position < head || signal?.aborted) continue;
      const timer = setTimeout(wake, RUNTIME_SESSION_COMMIT_RESCAN_MS);
      try {
        await notified;
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    signal?.removeEventListener("abort", wake);
    await unwatch();
  }
}

/** Used for cold recovery as well as a suffix committed by another writer. */
export function replaySessionCommits(
  sessionId: string,
  prefix: SessionView,
  rows: readonly StoredLine[],
  position: number,
): SessionView {
  let view = prefix;
  if (rows.length) {
    const checker = createStreamChecker({ seed: prefix, validate: schemaViolation });
    view = checker.view;
    for (const row of rows) {
      const line = verifiedLine(sessionId, view.position, row);
      const violations = checker.check(line, view.position);
      if (violations.length) throw new SessionLineContractError(violations);
    }
  }
  if (view.position !== position) throw new Error(`Runtime Session ${sessionId} projection position is inconsistent`);
  return freezeJson(view);
}
