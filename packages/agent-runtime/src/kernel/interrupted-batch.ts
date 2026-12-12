import type { SessionAction } from "../execution/core/kernel-host.js";
import { callTurn } from "../protocol/session-projection/selectors.js";
import type { CallRow, SessionView } from "../protocol/session-projection/tables.js";

/** Restore the disposition of a claimed effect before reacting to new input. */
export function interruptedBatch(
  view: SessionView,
  turnId: string,
  calls: readonly CallRow[],
): Extract<SessionAction, { type: "reconcile-effect" | "interrupt-call" }> | undefined {
  const effect = Object.values(view.effects)
    .filter(
      (candidate) =>
        (candidate.status === "claimed" || candidate.status === "dispatched") &&
        view.calls[candidate.callId]?.executionOwner === "runtime" &&
        callTurn(view, view.calls[candidate.callId]!) === turnId,
    )
    .sort((left, right) => left.introducedAt - right.introducedAt)[0];
  if (effect !== undefined) {
    return { type: "reconcile-effect", turnId, effectId: effect.effectId, callId: effect.callId };
  }

  const unclaimed = Object.values(view.attempts).find(
    (attempt) =>
      attempt.status === "running" &&
      calls.some((call) => call.executionOwner === "runtime" && call.callId === attempt.callId) &&
      !Object.values(view.effects).some((effect) => effect.attemptId === attempt.attemptId),
  );
  if (unclaimed) return { type: "interrupt-call", turnId, callId: unclaimed.callId, attemptId: unclaimed.attemptId };

  return undefined;
}
