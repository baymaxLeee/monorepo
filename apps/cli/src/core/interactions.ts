import type { LocalInteractionBinding, LocalInteractionResponseCommand } from "@repo/runtime-local/bridge";
import { z } from "zod";

const questionsSchema = z.object({
  questions: z
    .array(
      z.object({
        id: z.string().min(1),
        header: z.string(),
        question: z.string().min(1),
        options: z.array(z.object({ label: z.string(), description: z.string() })).min(1),
      }),
    )
    .min(1)
    .max(3),
});

export function answerCommand(
  binding: LocalInteractionBinding,
  value: LocalInteractionResponseCommand["value"],
): LocalInteractionResponseCommand {
  const { sourceSessionId, interactionId, subjectRevision, idempotencyKey } = binding;
  return { sourceSessionId, interactionId, subjectRevision, idempotencyKey, value };
}

// A permission grant scopes an acceptance. Ordinary approvals use a distinct option ID.
export function interactionChoices({ request, approvalOptions }: LocalInteractionBinding) {
  return (request.options ?? []).map(({ id, label, description: detail }) => {
    const value: LocalInteractionResponseCommand["value"] = { optionId: id };
    if (approvalOptions) {
      const grant = request.kind === "permission-grant";
      if (grant && id === "approve-for-session") {
        value.optionId = approvalOptions.acceptOptionId;
        value.data = { scope: "session" };
      } else if (id === approvalOptions.acceptOptionId && label === "Allow") {
        label = grant ? "Allow for this turn" : "Allow once";
      } else if (id === "approve-execpolicy-amendment") {
        label = "Allow similar commands";
        detail = "All agents in this session can reuse approval for commands with this prefix.";
      }
    }
    return { id, label, detail, value };
  });
}

export function questions(input: unknown) {
  return questionsSchema.safeParse(input).data?.questions;
}

export function answerQuestions(binding: LocalInteractionBinding, input: unknown, values: string[]) {
  const items = questions(input);
  if (!items || values.length !== items.length || values.some((value) => !value.trim()))
    throw new Error("Answer every question before submitting.");
  const answers = Object.fromEntries(items.map(({ id }, i) => [id, { answers: [values[i]!.trim()] }]));
  return answerCommand(binding, { data: { answers } });
}
