import { z } from "zod";

import { conforming, envelopeOf, errorInfo, id, jsonValue, known, valueReference } from "../common.js";
import type { Envelope, ErrorInfo, JsonValue, ValueReference } from "../envelope.js";

export interface AttemptPreparedData {
  readonly attemptId: string;
  readonly callId: string;
  readonly ordinal: number;
  readonly turnAttemptEpoch: number;
  readonly actionDigest: string;
  readonly authorityDigest: string;
  readonly policyRevision: string;
  readonly clearanceInteractionId?: string;
  readonly sandboxProfile: string;
  readonly workspaceGeneration: string;
}

export interface AttemptStartedData {
  readonly attemptId: string;
}

export type AttemptOutcome = "completed" | "failed" | "sandbox-denied" | "interrupted" | "unknown";

export interface AttemptSettledData {
  readonly attemptId: string;
  readonly outcome: AttemptOutcome;
  readonly output?: JsonValue;
  readonly outputRef?: ValueReference;
  readonly error?: ErrorInfo;
  readonly violation?: JsonValue;
  readonly requiredAuthorityDigest?: string;
}

export type AttemptPrepared = Envelope<"attempt.prepared", AttemptPreparedData>;
export type AttemptStarted = Envelope<"attempt.started", AttemptStartedData>;
export type AttemptSettled = Envelope<"attempt.settled", AttemptSettledData>;
export type AttemptFact = AttemptPrepared | AttemptStarted | AttemptSettled;

export const attemptSchemas = {
  "attempt.prepared": envelopeOf(
    "attempt.prepared",
    conforming<AttemptPreparedData>()(
      z.object({
        attemptId: id,
        actionDigest: z.string().min(1),
        authorityDigest: z.string().min(1),
        callId: id,
        clearanceInteractionId: id.optional(),
        ordinal: z.number().int().positive(),
        policyRevision: z.string().min(1),
        sandboxProfile: z.string().min(1),
        turnAttemptEpoch: z.number().int().nonnegative(),
        workspaceGeneration: z.string().min(1),
      }),
    ),
  ),
  "attempt.settled": envelopeOf(
    "attempt.settled",
    conforming<AttemptSettledData>()(
      z.object({
        attemptId: id,
        error: errorInfo.optional(),
        outcome: known<AttemptOutcome>(),
        output: jsonValue.optional(),
        outputRef: valueReference.optional(),
        requiredAuthorityDigest: z.string().min(1).optional(),
        violation: jsonValue.optional(),
      }),
    ),
  ),
  "attempt.started": envelopeOf("attempt.started", conforming<AttemptStartedData>()(z.object({ attemptId: id }))),
};
