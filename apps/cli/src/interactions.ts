import type { LocalInteractionBinding, LocalInteractionResponseCommand } from "@repo/local-agent-runtime/bridge";
import { z } from "zod";

import type { Terminal } from "./terminal";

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

export function questions(input: unknown) {
  return questionsSchema.safeParse(input).data?.questions;
}

export function answerQuestions(binding: LocalInteractionBinding, input: unknown, values: string[]) {
  const items = questions(input);
  if (!items || values.length !== items.length || values.some((value) => !value.trim()))
    throw new Error("请完整回答每一道题");
  const answers = Object.fromEntries(items.map(({ id }, i) => [id, { answers: [values[i]!.trim()] }]));
  return answerCommand(binding, { data: { answers } });
}

export function presentInteraction(
  ui: Terminal,
  binding: LocalInteractionBinding,
  input: unknown,
  submit: (command: LocalInteractionResponseCommand) => void,
) {
  const { request } = binding;
  if (request.kind === "question") {
    const items = questions(input);
    if (!items) return false;
    const values: string[] = [];
    const next = (value?: string) => {
      if (value !== undefined) values.push(value);
      const question = items[values.length];
      if (!question) {
        submit(answerQuestions(binding, input, values));
        return;
      }
      const title = values.length + 1 + "/" + items.length + "  " + question.header + " · " + question.question;
      ui.write("\n" + title + "\n");
      ui.select({
        title,
        items: [...question.options.map((o) => ({ label: o.label, detail: o.description })), { label: "自己填写" }],
        selected: 0,
        choose(index) {
          const answer = question.options[index];
          if (answer) next(answer.label);
          else ui.ask("输入回答，Enter 确认，Esc 暂缓", next);
        },
      });
    };
    next();
    return true;
  }
  if (
    !["approval", "network-approval", "permission-grant", "budget"].includes(request.kind) ||
    !request.options?.length
  )
    return false;
  const options = request.options;
  ui.write("\n" + request.prompt + "\n" + (input !== undefined ? JSON.stringify(input, null, 2) + "\n" : ""));
  ui.select({
    title: request.title ?? "需要授权",
    items: options.map((o) => ({ label: o.label, detail: o.description })),
    selected: -1,
    choose(index) {
      submit(answerCommand(binding, { optionId: options[index]!.id }));
    },
  });
  return true;
}
