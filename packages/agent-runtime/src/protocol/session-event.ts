import type { FactPosition } from "#protocol/session-events/envelope.js";
import type { Fact } from "#protocol/session-events/facts.js";

/** One durable fact read from an atomic Session commit. */
export type SessionEvent = Fact;

/** Where and when a reader read one event back. Never on the wire: readers attach it. */
export interface SessionEventMeta {
  readonly position: FactPosition;
  /** The time of the commit that holds it. */
  readonly at: string;
  /** False while more known records remain in this line; readers stop only after the commit. */
  readonly endOfLine?: boolean;
  /**
   * Exclusive source-line coverage when a reader consumed later lines that emitted no events.
   * Only on a complete line's last event; its original `position` stays unchanged. Preserve
   * this reader metadata when saving events, rather than deriving coverage from event counts.
   */
  readonly next?: number;
}

/** One event as a reader reads it back. */
export type SessionStreamEvent = SessionEvent & { readonly meta: SessionEventMeta };
