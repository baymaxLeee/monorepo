import type { Fact } from "#protocol/session-events/facts.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { fact } from "../session-machine/commit.js";

const SUPERSEDED_BY_MESSAGE = "superseded-by-message";

/** Steering withdraws only unanswered requests. Admitted answers already have outcomes. */
export function settleApprovals(view: SessionView, interactionIds: readonly string[]): Fact[] {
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
      fact("interaction.settled", { interactionId, outcome: "withdrawn", reason: SUPERSEDED_BY_MESSAGE }),
      fact("call.settled", {
        callId: request.subject.callId,
        outcome: "rejected",
        reason: SUPERSEDED_BY_MESSAGE,
        modelOutput: { type: "execution-denied", reason: SUPERSEDED_BY_MESSAGE },
      }),
    );
  }
  return events;
}
