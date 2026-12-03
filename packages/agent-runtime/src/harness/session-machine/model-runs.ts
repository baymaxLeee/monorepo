// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import {
  fact,
  modelRunRequested,
  modelRunSettledFacts,
  modelRunStarted,
  modelRunUsageRecorded,
} from "#harness/facts.js";
import type { Commit } from "#harness/types.js";
import type { ErrorInfo, Usage } from "#protocol/session-events/envelope.js";
import type { FactOf } from "#protocol/session-events/facts.js";
import type { ModelOwner } from "#protocol/session-events/families/model.js";

import { commitOf } from "./commit.js";

export function requestRun(owner: ModelOwner, modelRunId: string, settingsRevision: number): Commit {
  return commitOf([modelRunRequested(owner, modelRunId, settingsRevision)]);
}

export function startRun(input: FactOf<"model.started">["data"]): Commit {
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

export function settleRun(
  settlement: FactOf<"model.settled">["data"] & { readonly usage?: Usage },
  result?: FactOf<"content.completed">["data"],
): Commit {
  return commitOf([
    ...(result === undefined ? [] : [fact("content.completed", result)]),
    ...modelRunSettledFacts(settlement),
  ]);
}

export function recordUsage(input: { readonly kind: string; readonly callId?: string; readonly usage: Usage }): Commit {
  return commitOf([
    fact("usage.recorded", {
      kind: input.kind,
      ...(input.callId === undefined ? {} : { owner: { callId: input.callId } }),
      usage: input.usage,
    }),
  ]);
}
