// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import type { SessionView } from "#protocol/session-projection/tables.js";

export interface SuspendedRun {
  readonly modelRunId: string;
  readonly callIds: readonly string[];
  readonly interactionIds: readonly string[];
}

export function suspendedRuns(view: SessionView): readonly SuspendedRun[] {
  return Object.values(view.modelRuns)
    .filter((run) => run.status === "settled" && run.outcome === "completed")
    .flatMap((run) => {
      const calls = Object.values(view.calls)
        .filter((call) => "modelRunId" in call.owner && call.owner.modelRunId === run.modelRunId)
        .sort((left, right) => left.ordinal - right.ordinal);
      const pending = calls.filter((call) => call.status !== "settled");
      if (pending.length === 0) return [];
      const callIds = pending.map((call) => call.callId);
      const owned = new Set(callIds);
      const interactionIds = Object.values(view.interactions)
        .filter(
          (interaction) =>
            interaction.status === "open" && "callId" in interaction.subject && owned.has(interaction.subject.callId),
        )
        .map((interaction) => interaction.interactionId);
      return [{ callIds, interactionIds, modelRunId: run.modelRunId }];
    });
}

export function runReadyToContinue(view: SessionView, modelRunId: string): boolean {
  const calls = Object.values(view.calls).filter(
    (call) => "modelRunId" in call.owner && call.owner.modelRunId === modelRunId,
  );
  return calls.length > 0 && calls.every((call) => call.status === "settled");
}
