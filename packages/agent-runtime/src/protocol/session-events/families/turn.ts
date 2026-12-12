import { z } from "zod";

import { TURN_OUTCOMES } from "../catalog.js";
import { cause, conforming, envelopeOf, errorInfo, id } from "../common.js";
import type { Cause, Envelope, ErrorInfo } from "../envelope.js";
import { type TraceContext, traceContext } from "./session.js";

/** The payload of `turn.started`: a turn begins, with what caused it and the turn it follows. */
export interface TurnStartedData {
  readonly turnId: string;
  readonly cause: Cause;
  /** The turn whose context this one continues; `null` after a clear, or for the first turn. */
  readonly follows: string | null;
  readonly trace?: TraceContext;
}

/** How a turn ended, as recorded on `turn.settled`. */
export type TurnOutcome = "completed" | "failed" | "cancelled";

/** The payload of `turn.settled`: a turn ends, with its outcome and the content parts that reply. */
export interface TurnSettledData {
  readonly turnId: string;
  readonly outcome: TurnOutcome;
  /** The content parts that answer the turn: its reply text, structured result, or files. */
  readonly reply?: readonly string[];
  readonly cause?: Cause;
  readonly error?: ErrorInfo;
}

/** The fact that introduces a turn. */
export type TurnStarted = Envelope<"turn.started", TurnStartedData>;
/** The terminal fact of a turn. */
export type TurnSettled = Envelope<"turn.settled", TurnSettledData>;
/** Any fact in the `turn` family. */
export type TurnFact = TurnStarted | TurnSettled;

export const turnSchemas = {
  "turn.settled": envelopeOf(
    "turn.settled",
    conforming<TurnSettledData>()(
      z.strictObject({
        cause: cause.optional(),
        error: errorInfo.optional(),
        outcome: z.enum(TURN_OUTCOMES),
        reply: z.array(id).optional(),
        turnId: id,
      }),
    ),
  ),
  "turn.started": envelopeOf(
    "turn.started",
    conforming<TurnStartedData>()(
      z.strictObject({
        cause,
        follows: id.nullable(),
        trace: traceContext.optional(),
        turnId: id,
      }),
    ),
  ),
};
