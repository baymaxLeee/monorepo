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

// A permission grant scopes an acceptance. Ordinary approvals use a distinct option ID.
export function interactionChoices({ request, approvalOptions }: LocalInteractionBinding) {
  return (request.options ?? []).map(({ id, label, description: detail }) => {
    const value: LocalInteractionResponseCommand["value"] = { optionId: id };
    if (approvalOptions) {
      const grant = request.kind === "permission-grant";
      if (grant && id === "approve-for-session") {
        label = "允许本会话";
        value.optionId = approvalOptions.acceptOptionId;
        value.data = { scope: "session" };
      } else if (id === approvalOptions.acceptOptionId && label === "Allow") label = grant ? "允许本轮" : "允许一次";
      else if (id === approvalOptions.declineOptionId && label === "Deny") label = "拒绝";
      else if (id === approvalOptions.sessionOptionId && label === "Allow for session") label = "本会话允许";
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
    throw new Error("请完整回答每一道题");
  const answers = Object.fromEntries(items.map(({ id }, i) => [id, { answers: [values[i]!.trim()] }]));
  return answerCommand(binding, { data: { answers } });
}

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
