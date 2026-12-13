import { z } from "zod";

import { CONTEXT_OUTCOMES } from "../catalog.js";
import { cause, conforming, envelopeOf, errorInfo, id } from "../common.js";
import type { Cause, Envelope, ErrorInfo } from "../envelope.js";

const contextKinds = ["compaction", "history-selection", "policy-review"] as const;
export type ContextKind = (typeof contextKinds)[number];

/** The payload of `context.started`: a context change, such as a compaction or clear, begins. */
export interface ContextStartedData {
  readonly changeId: string;
  readonly kind: ContextKind;
  /** The turn a threshold compaction ran in. */
  readonly turnId?: string;
  /** The control delivery for a manual change. */
  readonly cause?: Cause;
  /** What started a threshold compaction. */
  readonly trigger?: { readonly inputTokens: number };
}

/** How a context change ended, as recorded on `context.settled`. */
export type ContextOutcome = "completed" | "failed" | "cancelled" | "interrupted";

/** The payload of `context.settled`: a context change ends, with its outcome and its effect on the conversation. */
export interface ContextSettledData {
  readonly changeId: string;
  readonly kind: ContextKind;
  readonly outcome: ContextOutcome;
  /**
   * The change's effect on the conversation: `null` empties it until the next turn, a turn
   * selects that turn. Absent when the conversation is unchanged, as for a compaction.
   */
  readonly selects?: null | { readonly turnId: string };
  readonly error?: ErrorInfo;
}

/** The fact that introduces a context change. */
export type ContextStarted = Envelope<"context.started", ContextStartedData>;
/** The terminal fact of a context change. */
export type ContextSettled = Envelope<"context.settled", ContextSettledData>;
/** Any fact in the `context` family. */
export type ContextFact = ContextStarted | ContextSettled;

export const contextSchemas = {
  "context.settled": envelopeOf(
    "context.settled",
    conforming<ContextSettledData>()(
      z.strictObject({
        changeId: id,
        error: errorInfo.optional(),
        kind: z.enum(contextKinds),
        outcome: z.enum(CONTEXT_OUTCOMES),
        selects: z.strictObject({ turnId: id }).nullable().optional(),
      }),
    ),
  ),
  "context.started": envelopeOf(
    "context.started",
    conforming<ContextStartedData>()(
      z.strictObject({
        cause: cause.optional(),
        changeId: id,
        kind: z.enum(contextKinds),
        trigger: z.strictObject({ inputTokens: z.number().int().nonnegative() }).optional(),
        turnId: id.optional(),
      }),
    ),
  ),
};
