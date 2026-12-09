import type { StepResult, ToolSet } from "ai";

import { canonicalDigest } from "../../protocol/canonical.js";
import type { Usage } from "../../protocol/session-events/envelope.js";
import { taskToolKind } from "../../protocol/task-tools.js";
import {
  modelRunOutcome,
  type RuntimeRecordedCall,
  type RuntimeRecordedContent,
  type RuntimeModelRunResult,
} from "../../session/execution.js";
import { toolPolicyFromMetadata } from "../../tools/core/manifest.js";
import { freezeProviderOptions, providerToolSettlements } from "../ai-sdk-values.js";
import type { ModelRunPreview } from "../session-ui-messages.js";

export type ModelStepEvent = Pick<StepResult<ToolSet>, "content" | "finishReason" | "response" | "usage">;

function runtimeUsage(usage: unknown): Usage {
  const source = usage && typeof usage === "object" ? (usage as Record<string, unknown>) : {};
  const input = source.inputTokenDetails as Record<string, unknown> | undefined;
  const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  return {
    inputTokens: number(source.inputTokens),
    outputTokens: number(source.outputTokens),
    cacheReadTokens: number(input?.cacheReadTokens),
    cacheWriteTokens: number(input?.cacheWriteTokens),
  };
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
  const parts: NonNullable<RuntimeModelRunResult["parts"]>[number][] = [];
  let fileOrdinal = 0;
  const reasoning = preview.reasoningIds();
  const settlements = providerToolSettlements(event.content);
  for (const [ordinal, part] of event.content.entries()) {
    if (part.type === "tool-call") {
      const toolMetadata = part.toolMetadata ?? tools[part.toolName]?.metadata;
      const policy = toolPolicyFromMetadata(toolMetadata);
      const inputError = rootOnlyToolNames.includes(part.toolName)
        ? {
            code: "ROOT_CAPABILITY_RESTRICTED",
            message: `${part.toolName} can only be used by the root agent`,
          }
        : part.dynamic === true && part.invalid === true
          ? {
              code: "INVALID_TOOL_INPUT",
              message: part.error instanceof Error ? part.error.message : String(part.error),
            }
          : undefined;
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
        providerSettlement: settlements.get(call.callId),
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
          : part.type === "source"
            ? {
                kind: "source",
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
    finishReason: event.finishReason,
    generationId: event.response.id,
    outcome: modelRunOutcome(event.finishReason),
    parts,
    usage: runtimeUsage(event.usage),
  };
}
