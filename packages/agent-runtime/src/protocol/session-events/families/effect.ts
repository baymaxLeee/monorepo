// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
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

export type EffectOutcome = "completed" | "failed" | "unknown";

export interface EffectSettledData {
  readonly effectId: string;
  readonly outcome: EffectOutcome;
  readonly result?: JsonValue;
  readonly error?: ErrorInfo;
  readonly externalRef?: string;
}

export type EffectClaimed = Envelope<"effect.claimed", EffectClaimedData>;
export type EffectSettled = Envelope<"effect.settled", EffectSettledData>;
export type EffectFact = EffectClaimed | EffectSettled;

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
