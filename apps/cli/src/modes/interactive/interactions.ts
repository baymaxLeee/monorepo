import type { LocalInteractionBinding, LocalInteractionResponseCommand } from "@repo/runtime-local/bridge";
import { z } from "zod";

import { answerCommand, answerQuestions, interactionChoices, questions } from "../../core/interactions.ts";
import type { InteractiveMode } from "./interactive-mode.ts";

const commandInput = z.looseObject({
  command: z.string(),
  workdir: z.string().optional(),
  sandbox_permissions: z.string().optional(),
  justification: z.string().optional(),
});

// Keep the complete command and all additional parameters visible before approval.
export function approvalDetail(input: unknown, prompt: string) {
  if (input === undefined) return "";
  const parsed = commandInput.safeParse(input);
  if (!parsed.success) return JSON.stringify(input, null, 2);
  const { command, workdir, sandbox_permissions, justification, ...rest } = parsed.data;
  const lines = ["  $ " + command.replaceAll("\n", "\n    ")];
  if (workdir !== undefined) lines.push("  Working directory  " + workdir);
  if (sandbox_permissions !== undefined)
    lines.push(
      "  Permissions  " +
        (sandbox_permissions === "require_escalated" ? "Run outside the sandbox" : sandbox_permissions),
    );
  if (justification && justification !== prompt) lines.push("  Reason  " + justification);
  if (Object.keys(rest).length) lines.push(JSON.stringify(rest, null, 2));
  return lines.join("\n");
}

export function presentInteraction(
  ui: InteractiveMode,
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
      const progress = items.length > 1 ? values.length + 1 + "/" + items.length + "  " : "";
      const prompt = progress + (question.header ? question.header + " · " : "") + question.question;
      ui.select({
        title: "Choose an answer",
        prompt,
        items: [
          ...question.options.map((o) => ({ label: o.label, detail: o.description })),
          { label: "Write your own answer" },
        ],
        selected: 0,
        choose(index) {
          const answer = question.options[index];
          if (answer) next(answer.label);
          else ui.ask("Enter your answer", next, prompt);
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
  const items = interactionChoices(binding);
  ui.select({
    title: request.title ?? "Approval required",
    prompt: request.prompt,
    detail: approvalDetail(input, request.prompt),
    items,
    selected: -1,
    choose(index) {
      submit(answerCommand(binding, items[index]!.value));
    },
  });
  return true;
}
