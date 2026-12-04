import { z } from "zod";

import { conforming, envelopeOf, errorInfo, id, jsonValue, known } from "../common.js";
import type { Envelope, ErrorInfo, JsonValue } from "../envelope.js";

export type EffectClass = "read" | "write" | "destructive" | "unknown";

export interface EffectClaimedData {
  readonly effectId: string;
  readonly callId: string;
  readonly attemptId: string;
  readonly operationId: string;
  readonly effectClass: EffectClass;
  readonly inputDigest: string;
}

/** Durable evidence that the Host accepted ownership of the operation. This
 * does not claim that an external side effect definitely happened; terminal
 * Host evidence owns that answer. */
export interface EffectDispatchedData {
  readonly effectId: string;
  readonly hostExecutionId: string;
  readonly hostIncarnation: string;
  readonly hostCapabilityDigest: string;
}

export type EffectOutcome = "completed" | "failed" | "unknown";

export interface EffectSettledData {
  readonly effectId: string;
  readonly outcome: EffectOutcome;
  readonly result?: JsonValue;
  readonly error?: ErrorInfo;
  readonly externalRef?: string;
}

export type EffectClaimed = Envelope<"effect.claimed", EffectClaimedData>;
export type EffectDispatched = Envelope<"effect.dispatched", EffectDispatchedData>;
export type EffectSettled = Envelope<"effect.settled", EffectSettledData>;
export type EffectFact = EffectClaimed | EffectDispatched | EffectSettled;

export const effectSchemas = {
  "effect.claimed": envelopeOf(
    "effect.claimed",
    conforming<EffectClaimedData>()(
      z.object({
        attemptId: id,
        callId: id,
        effectClass: known<EffectClass>(),
        effectId: id,
        inputDigest: z.string().min(1),
        operationId: z.string().min(1),
      }),
    ),
  ),
  "effect.dispatched": envelopeOf(
    "effect.dispatched",
    conforming<EffectDispatchedData>()(
      z.object({
        effectId: id,
        hostCapabilityDigest: z.string().min(1),
        hostExecutionId: z.string().min(1),
        hostIncarnation: z.string().min(1),
      }),
    ),
  ),
  "effect.settled": envelopeOf(
    "effect.settled",
    conforming<EffectSettledData>()(
      z.object({
        effectId: id,
        error: errorInfo.optional(),
        externalRef: z.string().optional(),
        outcome: known<EffectOutcome>(),
        result: jsonValue.optional(),
      }),
    ),
  ),
};
