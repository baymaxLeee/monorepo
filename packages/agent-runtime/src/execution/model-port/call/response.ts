import type { ModelMessage, StepResult, ToolSet, ToolResultPart } from "ai";

import { normalizeAssistantStepFinishReason } from "../../../harness/finish-reason.js";
import type { RuntimeRecordedCall } from "../../../harness/session-machine/calls.js";
import type { RuntimeRecordedContent } from "../../../harness/session-machine/content.js";
import { modelRunOutcome, type RuntimeModelRunResult } from "../../../harness/session-machine/runs.js";
import { canonicalDigest } from "../../../protocol/canonical.js";
import { taskToolKind } from "../../../protocol/task-tools.js";
import { toolPolicyFromMetadata } from "../../../tools/core/manifest.js";
import { freezeProviderOptions } from "../../ai-sdk-values.js";
import type { ModelRunPreview } from "../stream/emission.js";
import { runUsageOf } from "./usage.js";

export type ModelStepEvent = Pick<StepResult<ToolSet>, "content" | "finishReason" | "response" | "usage">;

// Partial arguments can pass schema validation. Only the provider
// may have executed a truncated call already.
function callInputError(
  part: Extract<ModelStepEvent["content"][number], { type: "tool-call" }>,
  finishReason: ModelStepEvent["finishReason"],
  rootOnlyToolNames: readonly string[],
) {
  if (!part.providerExecuted && finishReason === "length") {
    return {
      code: "TRUNCATED_TOOL_INPUT",
      message: `Tool call "${part.toolName}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
    };
  }
  if (rootOnlyToolNames.includes(part.toolName)) {
    return { code: "ROOT_CAPABILITY_RESTRICTED", message: `${part.toolName} can only be used by the root agent` };
  }
  if (part.dynamic === true && part.invalid === true) {
    return {
      code: "INVALID_TOOL_INPUT",
      message: part.error instanceof Error ? part.error.message : String(part.error),
    };
  }
  return undefined;
}

export function recordModelResult(
  sessionId: string,
  turnId: string,
  stepNumber: number,
  event: ModelStepEvent,
  preview: ModelRunPreview,
  tools: ToolSet,
  rootOnlyToolNames: readonly string[],
): RuntimeModelRunResult {
  const finishReason = normalizeAssistantStepFinishReason(event.finishReason);
  const parts: NonNullable<RuntimeModelRunResult["parts"]>[number][] = [];
  let fileOrdinal = 0;
  const reasoning = preview.reasoningIds();

  for (const [ordinal, part] of event.content.entries()) {
    if (part.type === "tool-call") {
      const definition = Object.hasOwn(tools, part.toolName) ? tools[part.toolName] : undefined;
      const toolMetadata = definition?.metadata;
      const policy = toolPolicyFromMetadata(toolMetadata);
      const inputError = callInputError(part, finishReason, rootOnlyToolNames);
      const call: RuntimeRecordedCall = {
        callId: part.toolCallId,
        executionOwner: part.providerExecuted ? "provider" : policy?.execution === "client" ? "client" : "runtime",
        input: part.input,
        inputError,
        kind: taskToolKind(part.toolName),
        label: part.title,
        name: part.toolName,
        ordinal,
        providerOptions: freezeProviderOptions(part.providerMetadata),
        toolMetadata,
      };
      parts.push({
        type: "call",
        call,
        supportsDeferredResults:
          part.providerExecuted === true &&
          definition?.type === "provider" &&
          definition.supportsDeferredResults === true,
        ...(call.executionOwner === "client" && !call.inputError && call.name === "ask_user"
          ? {
              interaction: {
                interactionId: `interaction_${canonicalDigest({
                  sessionId,
                  turnId,
                  callId: call.callId,
                })}`,
                call,
                subjectRevision: 1,
                request: {
                  kind: "question" as const,
                  prompt: "Answer the requested questions.",
                },
              },
            }
          : {}),
      });
      continue;
    }
    // stream-language-model-call emits tool-error immediately after a
    // malformed local tool-call. It is the same parser failure, not an effect.
    if (
      part.type === "tool-error" &&
      !part.providerExecuted &&
      parts.some(
        (item) =>
          item.type === "call" &&
          item.call.callId === part.toolCallId &&
          item.call.name === part.toolName &&
          item.call.inputError,
      )
    )
      continue;
    if (part.type === "tool-result" || part.type === "tool-error") {
      if (!part.providerExecuted) throw new Error("A local tool cannot execute during an SDK model step");
      if (part.type === "tool-result" && part.preliminary) continue;
      // The SDK has already applied toModelOutput to the provider result.
      // Keep that native part and its metadata alongside the UI-facing value.
      const result = event.response.messages
        .flatMap((message) => (message.role === "assistant" && Array.isArray(message.content) ? message.content : []))
        .find((value): value is ToolResultPart => value.type === "tool-result" && value.toolCallId === part.toolCallId);
      if (!result || result.toolName !== part.toolName)
        throw new Error("Provider result is missing its SDK tool-call output");
      parts.push({
        type: "tool-result",
        result,
        ordinal,
        ...(part.type === "tool-result"
          ? { output: part.output }
          : {
              error: {
                code: "PROVIDER_TOOL_FAILED",
                message: part.error instanceof Error ? part.error.message : String(part.error),
              },
            }),
      });
      continue;
    }
    const content: RuntimeRecordedContent | undefined =
      part.type === "text" || part.type === "reasoning"
        ? {
            kind: part.type,
            ordinal,
            partId: part.type === "reasoning" ? reasoning.shift()! : `${turnId}:model:${stepNumber}:content:${ordinal}`,
            phase: "reply",
            providerOptions: freezeProviderOptions(part.providerMetadata),
            value: part.text,
          }
        : part.type === "file" || part.type === "reasoning-file"
          ? {
              kind: part.type,
              mediaType: part.file.mediaType,
              ordinal,
              partId: `${turnId}:model:${stepNumber}:content:${ordinal}`,
              phase: "reply",
              providerOptions: freezeProviderOptions(part.providerMetadata),
              value: preview.file(fileOrdinal++),
            }
          : part.type === "source" || part.type === "custom"
            ? {
                kind: part.type,
                ordinal,
                partId: `${turnId}:model:${stepNumber}:content:${ordinal}`,
                phase: "reply",
                providerOptions: freezeProviderOptions(part.providerMetadata),
                value: part,
              }
            : undefined;
    if (content !== undefined) parts.push({ type: "content", content });
  }
  return {
    stepNumber,
    finishReason,
    generationId: event.response.id,
    outcome: modelRunOutcome(finishReason),
    parts,
    usage: runUsageOf(event.usage),
  };
}

export function extractToolResultCallIds(messages: readonly ModelMessage[]): ReadonlySet<string> {
  const callIds = new Set<string>();

  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      continue;
    }

    for (const part of message.content) {
      if (typeof part === "object" && part !== null && part.type === "tool-result") {
        callIds.add(part.toolCallId);
      }
    }
  }

  return callIds;
}
