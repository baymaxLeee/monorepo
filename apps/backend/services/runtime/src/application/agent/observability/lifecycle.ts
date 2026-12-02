import { createHash } from "node:crypto";

import {
  isToolOutcome,
  type PersistedTurnRecoverySnapshot,
  type StoredResponseContinuationObservation,
} from "@repo/agent-runtime";

import { finalizeSessionContext, type ContextEstimate } from "../context/context-snapshot.js";
import {
  finishAgentRun,
  finishAgentStep,
  recordAgentStepContextSnapshot,
  recordToolCallFinish,
  recordToolCallStart,
  startAgentStep,
} from "../runs/repository.js";

function stepId(runId: string, attemptEpoch: bigint, stepNumber: number): string {
  const compact = createHash("sha256").update(`${runId}:${attemptEpoch}`).digest("hex").slice(0, 30);
  return `${compact}${stepNumber.toString(16).padStart(2, "0").slice(-2)}`;
}

export async function startModelStep(input: {
  runId: string;
  attemptEpoch: bigint;
  settingsRevision: bigint;
  stepNumber: number;
  recoveryExecution: Pick<
    PersistedTurnRecoverySnapshot["execution"],
    "reasoningEffort" | "authorizationMode" | "instructions" | "providerBinding"
  >;
}): Promise<void> {
  await startAgentStep({
    stepId: stepId(input.runId, input.attemptEpoch, input.stepNumber),
    runId: input.runId,
    attemptEpoch: input.attemptEpoch,
    settingsRevision: input.settingsRevision,
    stepIndex: input.stepNumber,
    kind: "model",
    summary: "model step started",
    recoveryExecution: input.recoveryExecution,
  });
}

export interface UsageTokens {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
}

export const EMPTY_USAGE: UsageTokens = {
  inputTokens: null,
  outputTokens: null,
  cachedInputTokens: null,
  reasoningTokens: null,
  totalTokens: null,
};

export async function captureModelStepContext(input: {
  runId: string;
  attemptEpoch: bigint;
  stepNumber: number;
  contextEstimate: ContextEstimate;
}): Promise<void> {
  const snapshot = finalizeSessionContext(input.contextEstimate, EMPTY_USAGE);
  if (!snapshot) {
    return;
  }
  await recordAgentStepContextSnapshot(input, stepId(input.runId, input.attemptEpoch, input.stepNumber), snapshot);
}

function addToken(left: number | null, right: number | null): number | null {
  if (left == null && right == null) {
    return null;
  }
  return (left ?? 0) + (right ?? 0);
}

export function addUsage(left: UsageTokens, right: UsageTokens): UsageTokens {
  return {
    inputTokens: addToken(left.inputTokens, right.inputTokens),
    outputTokens: addToken(left.outputTokens, right.outputTokens),
    cachedInputTokens: addToken(left.cachedInputTokens, right.cachedInputTokens),
    reasoningTokens: addToken(left.reasoningTokens, right.reasoningTokens),
    totalTokens: addToken(left.totalTokens, right.totalTokens),
  };
}

/** Flatten AI SDK `LanguageModelUsage` (step `event.usage` or run `result.totalUsage`,
 *  same shape) into the billable columns we persist. Cache-hit input and reasoning
 *  output live in the nested `*Details` objects; everything else is top-level. */
export function extractUsageTokens(usage: unknown): UsageTokens {
  const source = usage && typeof usage === "object" ? (usage as Record<string, unknown>) : {};
  const inputDetails = source.inputTokenDetails as { cacheReadTokens?: unknown } | undefined;
  const outputDetails = source.outputTokenDetails as { reasoningTokens?: unknown } | undefined;
  const token = (value: unknown) => (typeof value === "number" ? value : null);
  return {
    inputTokens: token(source.inputTokens),
    outputTokens: token(source.outputTokens),
    cachedInputTokens: token(inputDetails?.cacheReadTokens),
    reasoningTokens: token(outputDetails?.reasoningTokens),
    totalTokens: token(source.totalTokens),
  };
}

export async function finishModelStep(input: {
  runId: string;
  attemptEpoch: bigint;
  stepNumber: number;
  finishReason: string;
  usage: unknown;
  toolCallCount: number;
  performance?: unknown;
  response?: unknown;
  providerMetadata?: unknown;
  responseId?: string | null;
  parentResponseId?: string | null;
  responseBinding?: string | null;
  continuation?: StoredResponseContinuationObservation;
  contextEstimate?: ContextEstimate;
}): Promise<void> {
  const tokens = extractUsageTokens(input.usage);
  const contextSnapshot = finalizeSessionContext(input.contextEstimate, tokens);
  // Cache/reasoning breakdown is not promoted to step columns: the full usage
  // (incl. inputTokenDetails/outputTokenDetails) is kept in metadata.usage, and
  // billing aggregates at the run level, not per step.
  await finishAgentStep({
    runId: input.runId,
    attemptEpoch: input.attemptEpoch,
    stepId: stepId(input.runId, input.attemptEpoch, input.stepNumber),
    status: "completed",
    summary: `finish reason: ${input.finishReason}`,
    metadata: {
      usage: input.usage,
      tool_call_count: input.toolCallCount,
      performance: input.performance,
      response: input.response,
      provider_metadata: input.providerMetadata,
      response_id: input.responseId,
      parent_response_id: input.parentResponseId,
      response_binding: input.responseBinding,
      continuation_mode: input.continuation?.mode,
      continuation_reset_reason: input.continuation?.resetReason,
      ...(contextSnapshot ? { context_snapshot: contextSnapshot } : {}),
    },
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    totalTokens: tokens.totalTokens,
  });
}

export function sanitizeToolInput(toolName: string, input: unknown): unknown {
  const truncate = (value: string) =>
    value.length <= 400 ? value : `${value.slice(0, 400).trimEnd()}\n...[truncated ${value.length} chars]`;
  if (typeof input === "string") {
    return truncate(input);
  }
  if (typeof input !== "object" || input == null) {
    return input;
  }
  const source = input as Record<string, unknown>;
  return input;
}

export async function recordToolEnd(input: {
  runId: string;
  attemptEpoch: bigint;
  toolCallId: string;
  toolName: string;
  success: boolean;
  output?: unknown;
  error?: unknown;
  durationMs: number;
}): Promise<void> {
  const outcome = isToolOutcome(input.output) ? input.output : null;
  const semanticFailure = input.success && outcome?.ok === false;
  const success = input.success && !semanticFailure;
  await recordToolCallFinish({
    runId: input.runId,
    attemptEpoch: input.attemptEpoch,
    toolCallId: input.toolCallId,
    status: success ? "completed" : "failed",
    output: input.success ? input.output : undefined,
    error: success
      ? undefined
      : (input.error ?? (outcome && outcome.ok === false ? outcome.error.message : input.output)),
    durationMs: Math.max(0, Math.round(input.durationMs)),
  });
}

export async function recordRejectedToolCall(input: {
  runId: string;
  attemptEpoch: bigint;
  toolCallId: string;
  stepNumber: number;
  toolName: string;
  toolInput: unknown;
  code: "INVALID_TOOL_INPUT" | "NO_SUCH_TOOL";
  error: unknown;
}): Promise<void> {
  await recordToolCallStart({
    runId: input.runId,
    attemptEpoch: input.attemptEpoch,
    toolCallId: input.toolCallId,
    stepIndex: input.stepNumber,
    toolName: input.toolName,
    toolInput: input.toolInput,
    observedToolInput: sanitizeToolInput(input.toolName, input.toolInput),
  });
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  await recordToolCallFinish({
    runId: input.runId,
    attemptEpoch: input.attemptEpoch,
    toolCallId: input.toolCallId,
    status: "failed",
    error: `${input.code}: ${message}`.slice(0, 2_000),
    durationMs: 0,
  });
}

export async function failAgentRun(input: {
  durationMs?: number;
  runId: string;
  attemptEpoch: bigint;
  error: unknown;
  usage?: UsageTokens;
}): Promise<void> {
  await finishAgentRun({
    durationMs: input.durationMs,
    runId: input.runId,
    attemptEpoch: input.attemptEpoch,
    status: "failed",
    error: input.error,
    inputTokens: input.usage?.inputTokens,
    outputTokens: input.usage?.outputTokens,
    cachedInputTokens: input.usage?.cachedInputTokens,
    reasoningTokens: input.usage?.reasoningTokens,
    totalTokens: input.usage?.totalTokens,
  });
}
