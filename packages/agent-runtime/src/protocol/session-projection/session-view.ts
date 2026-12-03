import { emptyPreviews } from "./fold.js";
import type { ReceivedEvent } from "./fold.js";
// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import type { SessionView as Tables, SessionPreviews } from "./tables.js";

declare const sessionViewBrand: unique symbol;

/** An immutable observation snapshot. Persist events and cursors, not its backing representation. */
export interface SessionView {
  readonly [sessionViewBrand]: true;
}

interface Snapshot {
  readonly tables: Tables;
  readonly previews: SessionPreviews;
  readonly pending: readonly ReceivedEvent[];
}

const KEY = Symbol.for("eve.session-view-registry.v1");
type Shared = typeof globalThis & { [KEY]?: WeakMap<SessionView, Snapshot> };
const snapshots = ((globalThis as Shared)[KEY] ??= new WeakMap());
const immutableRows = new WeakMap<object, object>();

function immutable<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  const existing = immutableRows.get(value);
  if (existing !== undefined) return existing as T;
  const copy = structuredClone(value);
  const pending: object[] = [copy];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (seen.has(next)) continue;
    seen.add(next);
    for (const child of Object.values(next)) {
      if (child !== null && typeof child === "object") pending.push(child);
    }
    Object.freeze(next);
  }
  immutableRows.set(value, copy);
  immutableRows.set(copy, copy);
  return copy;
}

function table<TRow extends object>(rows: Readonly<Record<string, TRow>>): Readonly<Record<string, TRow>> {
  return Object.freeze(Object.fromEntries(Object.entries(rows).map(([id, row]) => [id, immutable(row)])));
}

export function snapshotOf(
  view: Tables,
  previews: SessionPreviews = emptyPreviews(),
  pending: readonly ReceivedEvent[] = [],
): SessionView {
  const snapshot = Object.freeze({}) as SessionView;
  snapshots.set(snapshot, {
    tables: Object.freeze({
      position: view.position,
      session: immutable(view.session),
      attempts: table(view.attempts),
      calls: table(view.calls),
      contextChanges: table(view.contextChanges),
      childSessions: table(view.childSessions),
      deliveries: table(view.deliveries),
      effects: table(view.effects),
      interactions: table(view.interactions),
      contentParts: table(view.contentParts),
      permissionGrants: table(view.permissionGrants),
      responses: table(view.responses),
      modelRuns: table(view.modelRuns),
      tasks: table(view.tasks),
      turns: table(view.turns),
      usage: immutable(view.usage),
      selection: immutable(view.selection),
    }),
    previews: Object.freeze({
      calls: table(previews.calls),
      contentParts: table(previews.contentParts),
    }),
    pending: immutable(pending),
  });
  return snapshot;
}

export function snapshotState(view: SessionView): Snapshot {
  const state = snapshots.get(view);
  if (state === undefined)
    throw new TypeError("Invalid SessionView. Use emptySessionView() or a snapshot supplied by eve.");
  return state;
}

export function sessionTables(view: SessionView): Tables {
  return snapshotState(view).tables;
}
