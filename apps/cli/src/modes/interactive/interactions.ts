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
  if (workdir !== undefined) lines.push("  工作目录  " + workdir);
  if (sandbox_permissions !== undefined)
    lines.push("  权限  " + (sandbox_permissions === "require_escalated" ? "沙箱外执行" : sandbox_permissions));
  if (justification && justification !== prompt) lines.push("  原因  " + justification);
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
        title: "选择回答",
        prompt,
        items: [...question.options.map((o) => ({ label: o.label, detail: o.description })), { label: "自己填写" }],
        selected: 0,
        choose(index) {
          const answer = question.options[index];
          if (answer) next(answer.label);
          else ui.ask("输入回答", next, prompt);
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
    title: request.title ?? "需要授权",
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
