import type { Usage } from "#protocol/session-events/envelope.js";
import type { FactOf } from "#protocol/session-events/facts.js";
import { openWork } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { errorInfo, fact, modelRunRequested, modelRunSettledFacts, modelRunStarted } from "../facts.js";
import type { Commit } from "../types.js";
import { commitOf } from "./commit.js";

export function startChange(data: FactOf<"context.started">["data"]): Commit {
  return commitOf([fact("context.started", data)]);
}

export function startContextModelRun(input: {
  readonly changeId: string;
  readonly modelRunId: string;
  readonly modelId: string;
  readonly settingsRevision: number;
}): Commit {
  return commitOf([
    modelRunRequested({ changeId: input.changeId }, input.modelRunId, input.settingsRevision),
    modelRunStarted({ attempt: 0, modelId: input.modelId, modelRunId: input.modelRunId }),
  ]);
}

export function settleContextModelRun(input: {
  readonly modelRunId: string;
  readonly usage?: Usage;
  readonly finishReason?: "tool-calls" | "stop";
}): Commit {
  return commitOf(
    modelRunSettledFacts({
      finishReason: input.finishReason ?? "stop",
      outcome: "completed",
      modelRunId: input.modelRunId,
      usage: input.usage,
    }),
  );
}

export function failChange(
  view: SessionView,
  input: {
    readonly changeId: string;
    readonly error: unknown;
  },
): Commit {
  if (view.contextChanges[input.changeId]?.status !== "running") return commitOf([]);
  const error = errorInfo(input.error, "CONTEXT_CHANGE_FAILED");
  const modelRuns = openWork(view, { changeId: input.changeId }).modelRuns;
  return commitOf([
    ...modelRuns.flatMap(({ modelRunId }) =>
      modelRunSettledFacts({
        error,
        outcome: "failed",
        modelRunId,
      }),
    ),
    {
      data: {
        changeId: input.changeId,
        error,
        kind: view.contextChanges[input.changeId]?.kind ?? "compaction",
        outcome: "failed",
      },
      type: "context.settled",
    },
  ]);
}
