import { canonicalDigest } from "#protocol/canonical.js";
import type { ErrorInfo, JsonValue } from "#protocol/session-events/envelope.js";
import type { EffectClass, EffectOutcome } from "#protocol/session-events/families/effect.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { fact, transition, type Transition } from "./commit.js";

export type ClaimEffectResult =
  | { readonly type: "claimed"; readonly transition: Transition }
  | {
      readonly type: "replay";
      readonly effectId: string;
      readonly outcome: "completed" | "failed";
      readonly result?: JsonValue;
      readonly error?: ErrorInfo;
    }
  | { readonly type: "reconcile"; readonly effectId: string };

export function claimEffect(
  view: SessionView,
  input: {
    readonly effectId: string;
    readonly callId: string;
    readonly attemptId: string;
    readonly operationId: string;
    readonly effectClass: EffectClass;
    readonly effectInput: unknown;
  },
): ClaimEffectResult {
  const inputDigest = canonicalDigest(input.effectInput);
  const existing = Object.values(view.effects).find(
    (effect) => effect.callId === input.callId && effect.operationId === input.operationId,
  );
  if (existing !== undefined) {
    if (existing.attemptId !== input.attemptId || existing.inputDigest !== inputDigest) {
      throw new Error("effect operation identity was reused for a different action");
    }
    if (existing.status !== "settled" || (existing.outcome !== "completed" && existing.outcome !== "failed")) {
      return { effectId: existing.effectId, type: "reconcile" };
    }
    return {
      effectId: existing.effectId,
      error: existing.error,
      outcome: existing.outcome,
      result: existing.result,
      type: "replay",
    };
  }
  const attempt = view.attempts[input.attemptId];
  if (attempt?.status !== "running" || attempt.callId !== input.callId) {
    throw new Error("a new effect requires a running Attempt for the same Call");
  }
  return {
    type: "claimed",
    transition: transition([
      fact("effect.claimed", {
        attemptId: input.attemptId,
        callId: input.callId,
        effectClass: input.effectClass,
        effectId: input.effectId,
        inputDigest,
        operationId: input.operationId,
      }),
    ]),
  };
}

export function settleEffect(
  view: SessionView,
  effectId: string,
  outcome: EffectOutcome,
  options: {
    readonly result?: JsonValue;
    readonly error?: ErrorInfo;
    readonly externalRef?: string;
  } = {},
): Transition {
  const effect = view.effects[effectId];
  if (effect === undefined || (effect.status !== "claimed" && effect.status !== "dispatched")) {
    throw new Error(`effect ${effectId} is not active`);
  }
  return transition([fact("effect.settled", { effectId, outcome, ...options })]);
}

export function dispatchEffect(
  view: SessionView,
  effectId: string,
  input: {
    readonly hostExecutionId: string;
    readonly hostIncarnation: string;
    readonly hostCapabilityDigest: string;
  },
): Transition {
  const effect = view.effects[effectId];
  if (effect === undefined || effect.status !== "claimed") {
    throw new Error(`effect ${effectId} is not durably claimed`);
  }
  return transition([fact("effect.dispatched", { effectId, ...input })]);
}
