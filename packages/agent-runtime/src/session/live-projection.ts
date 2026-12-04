import type { RuntimeSessionCommit, RuntimeSessionProjection } from "../execution/journal.js";
import { canonicalDigest } from "../protocol/canonical.js";
import { copyView, emptySessionView, foldLine } from "../protocol/session-projection/fold.js";
import type { SessionView } from "../protocol/session-projection/tables.js";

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

export function freezeProjection<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeProjection(child);
    Object.freeze(value);
  }
  return value;
}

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
      : freezeProjection(emptySessionView());
  }

  publish(incarnation: string, view: SessionView): RuntimeSessionProjection<SessionView> {
    if (!this.current || this.current.incarnation !== incarnation || this.current.view.position <= view.position)
      this.current = { incarnation, view };
    return { sessionId: this.sessionId, position: view.position, view };
  }
}

/** Used for cold recovery as well as a suffix committed by another writer. */
export function replaySessionCommits(
  sessionId: string,
  prefix: SessionView,
  rows: readonly { position: number; digest: string; line_json: RuntimeSessionCommit["line"] }[],
  position: number,
): SessionView {
  const view = rows.length ? copyView(prefix) : prefix;
  for (const row of rows) {
    if (Number(row.position) !== view.position)
      throw new Error(`Runtime Session ${sessionId} commit positions are not contiguous`);
    if (canonicalDigest(row.line_json) !== row.digest)
      throw new Error(`Runtime Session ${sessionId} commit ${row.position} is corrupt`);
    foldLine(view, row.line_json, view.position);
  }
  if (view.position !== position) throw new Error(`Runtime Session ${sessionId} projection position is inconsistent`);
  return freezeProjection(view);
}
