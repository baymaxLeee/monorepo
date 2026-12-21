import { requestedCalls } from "#protocol/session-projection/selectors.js";
import type { CallRow, SessionView } from "#protocol/session-projection/tables.js";

import type { SessionAction } from "./kernel-host.js";

export function runtimeWork(view: SessionView, turnId: string, calls: readonly CallRow[]): SessionAction {
  const requested = requestedCalls(calls);
  const invalidQuestion = requested.find(
    (call) =>
      call.executionOwner === "client" &&
      call.capability.name === "ask_user" &&
      !Object.values(view.interactions).some(
        (interaction) =>
          interaction.request.kind === "question" &&
          "callId" in interaction.subject &&
          interaction.subject.callId === call.callId,
      ),
  );
  if (invalidQuestion !== undefined) {
    return {
      type: "fail-turn",
      turnId,
      error: {
        code: "QUESTION_INTERACTION_MISSING",
        message: `ask_user Call ${invalidQuestion.callId} has no question Interaction`,
      },
    };
  }

  if (requested.length) return { type: "execute-calls", turnId, callIds: requested.map((call) => call.callId) };

  throw new Error("Active call has no attempt, interaction or dispatch");
}
