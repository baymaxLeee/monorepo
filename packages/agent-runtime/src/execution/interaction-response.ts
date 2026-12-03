import { callSettled } from "../harness/call-facts.js";
import { transition, type Transition } from "../harness/session-machine/commit.js";
import {
  interactionResponseDecision,
  type InteractionResponseCommand,
  type InteractionResponseIdentity,
} from "../harness/session-machine/responses.js";
import type { SessionView } from "../protocol/session-projection/tables.js";
import { askUserInputSchema, askUserResponseSchema } from "../tools/interaction/ask-user.js";

export interface ResolvedInteractionResponse {
  readonly decision: "accepted" | "declined";
  readonly callSettlement?: Transition;
}

/**
 * Resolve one admitted Interaction response into its only allowed Runtime
 * consequence. Approval changes clearance state; a question can directly
 * settle only the shared `ask_user` Call. Browser client execution is a
 * separate Call-result protocol and must never be smuggled through a question.
 */
export function resolveInteractionResponse(
  view: SessionView,
  input: InteractionResponseCommand & InteractionResponseIdentity,
): ResolvedInteractionResponse {
  const decision = interactionResponseDecision(view, input);
  const interaction = view.interactions[input.interactionId];
  if (interaction === undefined) {
    throw new Error(`interaction ${input.interactionId} does not exist`);
  }
  if (interaction.status !== "open" || interaction.subjectRevision !== input.subjectRevision) {
    throw new Error("interaction response is stale");
  }
  if (interaction.request.kind !== "question" || !("callId" in interaction.subject)) {
    return { decision };
  }

  const call = view.calls[interaction.subject.callId];
  if (call === undefined) throw new Error(`question Interaction ${input.interactionId} has no Call`);
  if (call.executionOwner !== "client" || call.capability.name !== "ask_user") {
    throw new Error("a question Interaction can settle only the shared ask_user Call");
  }
  if (Object.values(view.attempts).some((attempt) => attempt.callId === call.callId)) {
    throw new Error("ask_user must not create a client ExecutionAttempt");
  }
  if (Object.values(view.effects).some((effect) => effect.callId === call.callId)) {
    throw new Error("ask_user must not claim a client Effect");
  }

  const request = askUserInputSchema.safeParse(call.input);
  const response = askUserResponseSchema.safeParse(input.value?.data);
  if (!request.success || !response.success) throw new Error("ask_user response is invalid");
  const questionIds = new Set(request.data.questions.map(({ id }) => id));
  const answerIds = Object.keys(response.data.answers);
  if (answerIds.length !== questionIds.size || answerIds.some((id) => !questionIds.has(id))) {
    throw new Error("ask_user response must answer every requested question exactly once");
  }
  if (Object.values(response.data.answers).some(({ answers }) => answers.length !== 1)) {
    throw new Error("ask_user response must provide exactly one answer per question");
  }

  const data = structuredClone(response.data);
  return {
    decision,
    callSettlement: transition([
      callSettled({
        callId: call.callId,
        cause: { responseId: input.responseId },
        modelOutput: { type: "text", value: JSON.stringify(data) },
        outcome: "completed",
        output: { ok: true, status: "completed", data },
      }),
    ]),
  };
}
