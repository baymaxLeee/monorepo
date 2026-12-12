import type { ErrorInfo, Usage } from "#protocol/session-events/envelope.js";
import type { Fact, FactOf } from "#protocol/session-events/facts.js";
import { callTurn } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { fact, modelRunStarted, modelRunSettledFacts, modelRunUsageRecorded } from "../facts.js";
import type { Commit } from "../types.js";
import {
  requestCall,
  settleProviderCall,
  missingProviderResult,
  type ModelCall,
  type ProviderResult,
} from "./calls.js";
import { commitOf, transition } from "./commit.js";
import { completeModelPart, type RuntimeRecordedContent } from "./content.js";

/** AI SDK termination is interpreted once for both hosts. */
export function modelRunOutcome(finishReason: string): RuntimeModelRunResult["outcome"] {
  switch (finishReason) {
    case "stop":
    case "tool-calls":
    case "length":
      return "completed";
    case "interrupted":
      return "interrupted";
    default:
      return "failed";
  }
}

export interface RuntimeModelRunResult {
  readonly stepNumber: number;
  readonly finishReason?: string;
  readonly generationId?: string;
  readonly outcome: "completed" | "failed" | "interrupted" | "abandoned";
  readonly error?: ErrorInfo;
  readonly usage?: Usage;
  readonly parts?: readonly (
    | ModelCall
    | ProviderResult
    | { readonly type: "content"; readonly content: RuntimeRecordedContent }
  )[];
}

export function requestRun(input: FactOf<"model.requested">["data"]): Commit {
  return commitOf([fact("model.requested", input)]);
}

export function startRun(input: Parameters<typeof modelRunStarted>[0]): Commit {
  return commitOf([modelRunStarted(input)]);
}

export function retryRun(input: {
  readonly attempt: number;
  readonly error: ErrorInfo;
  readonly modelRunId: string;
  readonly usage?: Usage;
}): Commit {
  const { usage, ...retried } = input;
  return commitOf([
    fact("model.retried", retried),
    ...(usage === undefined ? [] : [modelRunUsageRecorded(input.modelRunId, usage)]),
  ]);
}

export function recordRunUsage(modelRunId: string, usage: Usage): Commit {
  return commitOf([modelRunUsageRecorded(modelRunId, usage)]);
}

export function settleRun(
  settlement: Parameters<typeof modelRunSettledFacts>[0],
  result?: FactOf<"content.completed">["data"],
): Commit {
  return commitOf([
    ...(result === undefined ? [] : [fact("content.completed", result)]),
    ...modelRunSettledFacts(settlement),
  ]);
}

/** Seal one ModelRun, native SDK parts and usage in one journal line. */
export function recordRun(
  view: SessionView,
  modelRunId: string,
  catalogRevision: string,
  input: RuntimeModelRunResult,
) {
  const run = view.modelRuns[modelRunId];
  if (run?.status !== "running" || !("turnId" in run.owner))
    throw new Error("ModelRun is not running in its owning turn");
  const { turnId } = run.owner;
  const issued = new Map<string, ModelCall>();
  const results = new Set<string>();
  const events: Fact[] = [];
  for (const part of input.parts ?? []) {
    switch (part.type) {
      case "content":
        events.push(...completeModelPart(modelRunId, part.content));
        break;
      case "call": {
        const { callId } = part.call;
        if (issued.has(callId) || view.calls[callId]) throw new Error("Duplicate call " + callId);
        issued.set(callId, part);
        events.push(...requestCall(modelRunId, catalogRevision, part));
        break;
      }
      case "tool-result": {
        const { toolCallId } = part.result;
        if (results.has(toolCallId)) throw new Error("Duplicate provider result " + toolCallId);
        results.add(toolCallId);
        events.push(...settleProviderCall(view, turnId, modelRunId, part, issued));
        break;
      }
    }
  }
  for (const [id, part] of issued) {
    if (part.call.executionOwner === "provider" && !results.has(id) && !part.supportsDeferredResults)
      events.push(missingProviderResult(id));
  }
  // A deferred call may span further rounds of local tools. A response
  // without a dependent call or its receipt closes the outstanding request.
  if (![...issued.values()].some((part) => part.call.executionOwner !== "provider" && !part.call.inputError)) {
    for (const call of Object.values(view.calls)) {
      if (
        call.executionOwner === "provider" &&
        call.status === "requested" &&
        !results.has(call.callId) &&
        callTurn(view, call) === turnId
      )
        events.push(missingProviderResult(call.callId));
    }
  }
  return transition([
    ...events,
    ...settleRun({
      modelRunId,
      outcome: input.outcome,
      usage: input.usage,
      error: input.error,
      finishReason: input.finishReason,
      generationId: input.generationId,
    }),
  ]);
}
