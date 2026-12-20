import type { ErrorInfo } from "#protocol/session-events/envelope.js";
import type { Fact } from "#protocol/session-events/facts.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import type { AuthorizationMode } from "../../execution/policy/authorization-mode.js";
import { fact, transition } from "../session-machine/commit.js";

const SUPERSEDED_BY_MESSAGE = "superseded-by-message";

/** An authorization change invalidates only unanswered, frozen execution plans. */
export function withdrawStaleApprovals(view: SessionView, mode: AuthorizationMode) {
  const stale = openInteractions(view, { kind: "approval" }).flatMap((row) =>
    row.approvalPlan && row.approvalPlan.authorizationMode !== mode ? [row.interactionId] : [],
  );
  if (!stale.length) return;
  return transition(
    settleApprovals(view, stale, {
      code: "TOOL_EXECUTION_DENIED",
      message: "The execution policy changed before approval. Issue a new Call for the current authority.",
    }),
  );
}

/** Admitted answers already have outcomes. Never manufacture a response for a withdrawal. */
export function settleApprovals(view: SessionView, interactionIds: readonly string[], error?: ErrorInfo): Fact[] {
  const reason = error?.message ?? SUPERSEDED_BY_MESSAGE;
  const events: Fact[] = [];
  for (const interactionId of interactionIds) {
    const request = view.interactions[interactionId];
    if (
      request?.status !== "open" ||
      (request.request.kind !== "approval" && request.request.kind !== "permission-grant") ||
      !("callId" in request.subject)
    )
      continue;
    events.push(
      fact("interaction.settled", { interactionId, outcome: "withdrawn", reason }),
      fact("call.settled", {
        callId: request.subject.callId,
        outcome: "rejected",
        ...(error ? { error } : { reason }),
        modelOutput: { type: "execution-denied", reason },
      }),
    );
  }
  return events;
}
