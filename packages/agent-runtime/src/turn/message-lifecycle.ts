import { isDeepStrictEqual } from "node:util";

import { getToolName, isToolUIPart, type UIMessage, type UIMessagePart } from "ai";
import type { ZodType } from "zod";

import { isToolOutcome, toolOutcomeSchema } from "../tools/core/outcome.js";
import { askUserInputSchema, askUserResponseSchema } from "../tools/interaction/ask-user.js";
import { uiAgentClientToolSchemas } from "../tools/interaction/ui-agent.js";

type AnyUIMessage = UIMessage<unknown, any, any>;
type AnyPart = AnyUIMessage["parts"][number];
const NON_TERMINAL_OUTPUT_STATUSES = new Set(["generating", "pending", "queued", "running", "submitted"]);

function approvalId(part: AnyPart): string | undefined {
  if (!isToolUIPart(part) || part.state !== "approval-requested") return undefined;
  return part.approval.id;
}

/**
 * Project the server-owned identity of an SDK approval request.
 * `approved` and `reason` are supplied by the user's decision; every other
 * present field remains frozen across the continuation boundary.
 */
export function approvalRequestIdentity(approval: object | undefined): Record<string, unknown> | undefined {
  if (!approval) return undefined;
  return Object.fromEntries(Object.entries(approval).filter(([key]) => key !== "approved" && key !== "reason"));
}

function asToolPart(part: AnyPart): Extract<UIMessagePart<any, any>, { toolCallId: string }> {
  if (!isToolUIPart(part)) throw new Error("client continuation contains an invalid tool part");
  return part;
}

function immutableToolIdentity(part: ReturnType<typeof asToolPart>) {
  return Object.fromEntries(
    Object.entries(part).filter(
      ([key, value]) =>
        value !== undefined && !["state", "output", "errorText", "preliminary", "approval"].includes(key),
    ),
  );
}

function isClientExecuted(part: ReturnType<typeof asToolPart>): boolean {
  const agent = part.toolMetadata?.agent;
  return (
    !!agent &&
    typeof agent === "object" &&
    !Array.isArray(agent) &&
    (agent as Record<string, unknown>).execution === "client"
  );
}

function validateClientResponse(
  persisted: ReturnType<typeof asToolPart>,
  client: ReturnType<typeof asToolPart>,
  allowUiAgentTools: boolean,
): void {
  if (!isDeepStrictEqual(immutableToolIdentity(persisted), immutableToolIdentity(client))) {
    throw new Error(`client continuation cannot overwrite tool identity ${persisted.toolCallId}`);
  }

  if (persisted.state === "approval-requested") {
    if (persisted.approval.isAutomatic) throw new Error("automatic approval decisions are server-owned");
    if (client.state !== "approval-responded") {
      throw new Error(`toolCallId ${persisted.toolCallId} has an invalid approval transition`);
    }
    if (!isDeepStrictEqual(approvalRequestIdentity(persisted.approval), approvalRequestIdentity(client.approval))) {
      throw new Error(`approval identity mismatch for toolCallId ${persisted.toolCallId}`);
    }
    return;
  }

  if (persisted.state !== "input-available") {
    throw new Error(`toolCallId ${persisted.toolCallId} is not awaiting client response`);
  }
  if (!isClientExecuted(persisted) || persisted.providerExecuted) {
    throw new Error(`toolCallId ${persisted.toolCallId} is not a client-executed tool`);
  }
  if (client.state !== "output-available" && client.state !== "output-error") {
    throw new Error(`toolCallId ${persisted.toolCallId} has an invalid client output transition`);
  }
  if (client.state === "output-available" && client.preliminary) {
    throw new Error("preliminary client output cannot complete a tool call");
  }
  if ("approval" in client && client.approval !== undefined) {
    throw new Error("client output cannot introduce an approval");
  }

  const toolName = getToolName(persisted);
  const schema = Object.hasOwn(uiAgentClientToolSchemas, toolName)
    ? uiAgentClientToolSchemas[toolName as keyof typeof uiAgentClientToolSchemas]
    : undefined;
  if (toolName !== "ask_user" && (!schema || !allowUiAgentTools)) {
    throw new Error("client tool has no registered result validator");
  }
  if (client.state === "output-error") return;

  const output = client.output;
  if (toolName === "ask_user") {
    const parsed = toolOutcomeSchema(askUserResponseSchema).safeParse(output);
    if (!parsed.success || parsed.data.status !== "completed") {
      throw new Error("ask_user continuation has an invalid answer");
    }
    const input = askUserInputSchema.safeParse(persisted.input);
    if (!input.success) throw new Error("persisted client question is invalid");
    const answers = parsed.data.data.answers;
    const ids = new Set(input.data.questions.map((question) => question.id));
    if (Object.keys(answers).length !== ids.size || Object.keys(answers).some((id) => !ids.has(id))) {
      throw new Error("answer must include exactly the requested question IDs");
    }
    if (Object.values(answers).some((answer) => answer.answers.length !== 1)) {
      throw new Error("each question accepts one selected or free-form answer");
    }
    return;
  }

  if (!schema) throw new Error("client tool has no registered result validator");
  if (!schema.input.safeParse(persisted.input).success) {
    throw new Error(`${toolName} continuation has invalid input`);
  }
  const parsed = toolOutcomeSchema(schema.output as ZodType<unknown>).safeParse(output);
  if (!parsed.success || parsed.data.status !== "completed") {
    throw new Error(`${toolName} continuation has invalid output`);
  }
}

/**
 * Merge only responses for tools that the committed assistant item is waiting on.
 * The host journal remains authoritative for every other part: a stale live-stream
 * snapshot is ignored and can neither overwrite history nor block an unrelated response.
 */
export function mergeClientContinuation(
  persisted: AnyUIMessage,
  client: AnyUIMessage,
  options: { allowUiAgentTools?: boolean } = {},
): AnyUIMessage {
  if (client.role !== "assistant" || persisted.role !== "assistant") {
    throw new Error("client continuation must target an assistant message");
  }
  if (client.id !== persisted.id) throw new Error("client continuation message id mismatch");
  if (!isDeepStrictEqual(client.metadata, persisted.metadata)) {
    throw new Error("client continuation cannot overwrite message metadata");
  }
  const clientToolIds = new Set<string>();
  for (const part of client.parts) {
    if (!isToolUIPart(part)) continue;
    if (clientToolIds.has(part.toolCallId)) {
      throw new Error(`duplicate toolCallId ${part.toolCallId} in client continuation`);
    }
    clientToolIds.add(part.toolCallId);
  }
  if (client.parts.length !== persisted.parts.length) {
    throw new Error("client continuation cannot add or remove message parts");
  }

  const responses = new Map<string, ReturnType<typeof asToolPart>>();
  const persistedIds = new Set<string>();
  for (let index = 0; index < persisted.parts.length; index += 1) {
    const original = persisted.parts[index]!;
    const submitted = client.parts[index]!;
    if (!isToolUIPart(original)) {
      if (!isDeepStrictEqual(original, submitted)) {
        throw new Error("client continuation cannot overwrite assistant content");
      }
      continue;
    }
    if (persistedIds.has(original.toolCallId)) {
      throw new Error(`duplicate toolCallId ${original.toolCallId} in persisted message`);
    }
    persistedIds.add(original.toolCallId);
    if (!isToolUIPart(submitted) || submitted.toolCallId !== original.toolCallId) {
      throw new Error("client continuation cannot reorder tool calls");
    }
    if (isDeepStrictEqual(original, submitted)) continue;
    if (original.state !== "input-available" && original.state !== "approval-requested") {
      continue;
    }
    validateClientResponse(asToolPart(original), asToolPart(submitted), options.allowUiAgentTools === true);
    responses.set(original.toolCallId, asToolPart(submitted));
  }
  if (responses.size === 0) throw new Error("client tool continuation must include exactly one tool response");
  if (responses.size !== 1) throw new Error("client tool continuation cannot resolve multiple tool calls");

  return {
    ...persisted,
    parts: persisted.parts.map((part) =>
      isToolUIPart(part) ? (responses.get(part.toolCallId) ?? part) : part,
    ) as AnyUIMessage["parts"],
  };
}

/** Apply one SDK-native approval response. Approval ids are one-shot and unique within a thread journal. */
export function applyToolApprovalResponse(
  messages: AnyUIMessage[],
  response: { approvalId: string; approved: boolean; reason?: string },
): AnyUIMessage[] {
  let matches = 0;
  const updated = messages.map((message) => ({
    ...message,
    parts: message.parts.map((part) => {
      if (!isToolUIPart(part) || part.state !== "approval-requested" || part.approval.id !== response.approvalId) {
        return part;
      }
      matches += 1;
      return {
        ...part,
        state: "approval-responded" as const,
        approval: {
          ...part.approval,
          approved: response.approved,
          ...(Object.hasOwn(response, "reason") ? { reason: response.reason } : {}),
        },
      } as AnyPart;
    }),
  })) as AnyUIMessage[];
  if (matches === 0) throw new Error("审批不存在或已处理");
  if (matches !== 1) throw new Error("审批标识重复，运行记录已损坏");
  return updated;
}

export function hasPendingToolApprovals(messages: AnyUIMessage[]): boolean {
  return messages.some((message) => message.parts.some((part) => approvalId(part) !== undefined));
}

export function hasNonTerminalOutput(output: unknown): boolean {
  if (isToolOutcome(output)) return output.status === "running";
  if (!output || typeof output !== "object") return false;
  const status = (output as { status?: unknown }).status;
  return typeof status === "string" && NON_TERMINAL_OUTPUT_STATUSES.has(status);
}

/**
 * Convert every unfinished SDK tool part into a terminal error without replaying it.
 * Hosts may pre-transform domain outputs, but interruption semantics stay shared.
 */
export function finalizeInterruptedParts(parts: AnyPart[], reason: string): AnyPart[] {
  return parts.map((part) => {
    if (!isToolUIPart(part) || part.state === "output-error" || part.state === "output-denied") {
      return part;
    }
    if (part.state === "output-available" && part.preliminary !== true && !hasNonTerminalOutput(part.output))
      return part;
    const value = part as unknown as Record<string, unknown>;
    const { output: _output, preliminary: _preliminary, approval, ...terminal } = value;
    const granted =
      approval && typeof approval === "object" && "approved" in approval && approval.approved === true
        ? approval
        : undefined;
    return {
      ...terminal,
      ...(granted ? { approval: granted } : {}),
      state: "output-error",
      errorText: reason,
    } as AnyPart;
  });
}

export function finalizeInterruptedMessages(messages: AnyUIMessage[], reason: string): AnyUIMessage[] {
  return messages.map((message) => ({ ...message, parts: finalizeInterruptedParts(message.parts, reason) }));
}
