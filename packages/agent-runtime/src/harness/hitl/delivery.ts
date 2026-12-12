import { z } from "zod";

import type { SessionView } from "../../protocol/session-projection/tables.js";
import { askUserInputSchema, askUserResponseSchema } from "../../tools/interaction/ask-user.js";
import { uiAgentClientToolSchemas } from "../../tools/interaction/ui-agent.js";
import { callSettled, toJsonValue } from "../call-facts.js";
import { settleExecutionAttempt } from "../session-machine/attempts.js";
import { commitTransitions, transition, type Transition } from "../session-machine/commit.js";
import { settleEffect } from "../session-machine/effects.js";
import {
  interactionResponseDecision,
  type InteractionResponseCommand,
  type InteractionResponseIdentity,
} from "./responses.js";

const clientResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ ok: z.literal(true), status: z.literal("completed"), data: z.unknown() }),
  z.strictObject({
    ok: z.literal(false),
    status: z.literal("failed"),
    error: z.strictObject({ message: z.string(), code: z.string().optional() }),
  }),
]);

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
  if (interaction.request.kind === "client-result") {
    if (!("callId" in interaction.subject)) throw new Error("client result must identify a Call");
    const call = view.calls[interaction.subject.callId];
    if (!call || call.executionOwner !== "client" || call.status !== "running" || call.capability.name === "ask_user")
      throw new Error("client result requires a running client Call");
    const attempts = Object.values(view.attempts).filter(
      (attempt) => attempt.callId === call.callId && attempt.status === "running",
    );
    const attempt = attempts[0];
    const effects = Object.values(view.effects).filter(
      (effect) =>
        effect.callId === call.callId && effect.attemptId === attempt?.attemptId && effect.status === "dispatched",
    );
    const effect = effects[0];
    if (
      attempts.length !== 1 ||
      !attempt ||
      attempt.ordinal !== interaction.subjectRevision ||
      effects.length !== 1 ||
      !effect ||
      effect.dispatchedPosition === undefined ||
      effect.dispatchedPosition < effect.introducedAt
    )
      throw new Error("client result does not own the claimed execution");
    const schema = Object.hasOwn(uiAgentClientToolSchemas, call.capability.name)
      ? uiAgentClientToolSchemas[call.capability.name as keyof typeof uiAgentClientToolSchemas]
      : undefined;
    const result = clientResultSchema.parse(input.value?.data);
    if (
      !schema ||
      !schema.input.safeParse(call.input).success ||
      (result.ok && !schema.output.safeParse(result.data).success)
    )
      throw new Error(`${call.capability.name} 客户端工具响应无效`);
    const output = toJsonValue(result);
    const error = result.ok
      ? undefined
      : { code: result.error.code ?? "CLIENT_TOOL_FAILED", message: result.error.message };
    const outcome = result.ok ? "completed" : "failed";
    return {
      decision,
      callSettlement: transition(
        commitTransitions([
          settleEffect(view, effect.effectId, outcome, { result: output, error }),
          settleExecutionAttempt(view, attempt.attemptId, {
            outcome,
            output,
            error,
            modelOutput: result.ok
              ? { type: "json", value: toJsonValue(result.data) }
              : { type: "error-text", value: result.error.message },
          }),
        ]),
      ),
    };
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
