import { z } from "zod";

import { SESSION_OUTCOMES } from "../catalog.js";
import { cause, conforming, envelopeOf, errorInfo, id } from "../common.js";
import type { Cause, Envelope, ErrorInfo } from "../envelope.js";

/** W3C trace coordinates, for correlating a session with an observability backend. */
export interface TraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: number;
}

/** The retired session replaced by this one; its recorded history stays readable. */
export interface SessionPredecessor {
  readonly sessionId: string;
}

/** The payload of `session.started`: the session begins, with its parent, predecessor, and trace when known. */
export interface SessionStartedData {
  /** The call whose agent opened this session, for a child session. */
  readonly parent?: { readonly sessionId: string; readonly callId: string };
  /**
   * The session this one replaced, when the runtime started it in place of one whose deployment was
   * retired. Its recorded stream stays readable.
   */
  readonly predecessor?: SessionPredecessor;
  readonly trace?: TraceContext;
}

/** How a session ended, as recorded on `session.ended`. */
export type SessionOutcome = "completed" | "failed";

/** The payload of `session.ended`: the session ends, with its outcome and, for a failure, what failed. */
export interface SessionEndedData {
  readonly outcome: SessionOutcome;
  readonly cause?: Cause;
  readonly error?: ErrorInfo;
}

/** The first fact of a session stream. */
export type SessionStarted = Envelope<"session.started", SessionStartedData>;
/** The terminal fact of a session stream. */
export type SessionEnded = Envelope<"session.ended", SessionEndedData>;
/** Any fact in the `session` family. */
export type SessionTitleSet = Envelope<"session.title-set", { readonly text: string; readonly turnId: string }>;
export type SessionFact = SessionStarted | SessionEnded | SessionTitleSet;

export const traceContext = z.strictObject({
  spanId: z.string(),
  traceFlags: z.number().int(),
  traceId: z.string(),
});

const sessionStartedData = conforming<SessionStartedData>()(
  z.strictObject({
    parent: z.strictObject({ callId: id, sessionId: id }).optional(),
    predecessor: z.strictObject({ sessionId: id }).optional(),
    trace: traceContext.optional(),
  }),
);

const sessionEndedData = conforming<SessionEndedData>()(
  z.strictObject({
    cause: cause.optional(),
    error: errorInfo.optional(),
    outcome: z.enum(SESSION_OUTCOMES),
  }),
);

export const sessionSchemas = {
  "session.title-set": envelopeOf("session.title-set", z.strictObject({ text: z.string().min(1), turnId: id })),
  "session.ended": envelopeOf("session.ended", sessionEndedData),
  "session.started": envelopeOf("session.started", sessionStartedData),
};
